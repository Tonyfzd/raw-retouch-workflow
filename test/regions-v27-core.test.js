import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DETAIL_MODES,
  OVERLAP_POLICIES,
  DETAIL_PRESETS,
  normalizeRegionDetail,
  hasActiveDetailEdits,
  detectRegionOverlaps,
  measureRegionDetailQa,
  applyRegionDetailEdits
} from '../studio/ui/region-detail.js';
import {
  normalizeRegionList,
  exportRegionNotes,
  parseRegionNotes,
  hasActiveRegionEdits,
  REGION_SCHEMA
} from '../studio/ui/regions.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

// Deterministic hash-based pseudo-noise in [-1, 1] for reproducible synthetic scenes.
function noise(x, y, seed = 1) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return (((n ^ (n >>> 16)) >>> 0) / 4294967295) * 2 - 1;
}

function clampU16(v) {
  return Math.max(0, Math.min(65535, Math.round(v)));
}

function clampU8(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function boxBlurRgb16(src, w, h, rx, ry = rx) {
  const tmp = new Float32Array(w * h * 3);
  const out = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, c = 0;
      const x0 = Math.max(0, x - rx), x1 = Math.min(w - 1, x + rx);
      for (let xx = x0; xx <= x1; xx++) {
        const i = (y * w + xx) * 3;
        r += src[i]; g += src[i + 1]; b += src[i + 2]; c++;
      }
      const o = (y * w + x) * 3;
      tmp[o] = r / c; tmp[o + 1] = g / c; tmp[o + 2] = b / c;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, c = 0;
      const y0 = Math.max(0, y - ry), y1 = Math.min(h - 1, y + ry);
      for (let yy = y0; yy <= y1; yy++) {
        const i = (yy * w + x) * 3;
        r += tmp[i]; g += tmp[i + 1]; b += tmp[i + 2]; c++;
      }
      const o = (y * w + x) * 3;
      out[o] = clampU16(r / c); out[o + 1] = clampU16(g / c); out[o + 2] = clampU16(b / c);
    }
  }
  return out;
}

function toRgba8FromRgb16(src16, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    out[p * 4] = clampU8(src16[p * 3] / 257);
    out[p * 4 + 1] = clampU8(src16[p * 3 + 1] / 257);
    out[p * 4 + 2] = clampU8(src16[p * 3 + 2] / 257);
    out[p * 4 + 3] = 255;
  }
  return out;
}

function maxDiffInBox(a, b, w, h, stride, u0, v0, u1, v1) {
  let maxD = 0, checked = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    if (v <= v0 || v >= v1) continue;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      if (u <= u0 || u >= u1) continue;
      const i = (y * w + x) * stride;
      checked++;
      for (let c = 0; c < 3; c++) {
        maxD = Math.max(maxD, Math.abs(a[i + c] - b[i + c]));
      }
    }
  }
  assert.ok(checked > 0, 'Expected pixels inside checked box');
  return maxD;
}

function maxDiffAll(a, b, stride) {
  let maxD = 0;
  const total = a.length / stride;
  for (let p = 0; p < total; p++) {
    const i = p * stride;
    for (let c = 0; c < 3; c++) {
      maxD = Math.max(maxD, Math.abs(a[i + c] - b[i + c]));
    }
  }
  return maxD;
}

test('v2.7 exports, normalizeRegionDetail validation, tone-only boundary, and privacy export', () => {
  assert.deepEqual(DETAIL_MODES, ['off', 'light', 'standard', 'custom']);
  assert.deepEqual(OVERLAP_POLICIES, ['priority', 'blend']);
  assert.deepEqual(DETAIL_PRESETS.off, { mode: 'off', denoiseMix: 0, textureProtect: 60, edgeLift: 0 });
  assert.deepEqual(DETAIL_PRESETS.light, { mode: 'light', denoiseMix: 35, textureProtect: 75, edgeLift: 0 });
  assert.deepEqual(DETAIL_PRESETS.standard, { mode: 'standard', denoiseMix: 65, textureProtect: 55, edgeLift: 0 });

  assert.equal(normalizeRegionDetail(null), null);
  assert.equal(normalizeRegionDetail(undefined), null);

  assert.deepEqual(normalizeRegionDetail({ mode: 'light' }), {
    mode: 'light',
    denoiseMix: 35,
    textureProtect: 75,
    edgeLift: 0,
    overlapPolicy: 'priority',
    overlapOrder: 0,
    flatSample: null,
    detailSample: null
  });

  assert.deepEqual(normalizeRegionDetail({ denoiseMix: 42, edgeLift: 1, flatSample: [0.12345678, 0.5] }), {
    mode: 'custom',
    denoiseMix: 42,
    textureProtect: 60,
    edgeLift: 1,
    overlapPolicy: 'priority',
    overlapOrder: 0,
    flatSample: [0.123457, 0.5],
    detailSample: null
  });

  // Invalid inputs rejected cleanly with bilingual errors
  assert.throws(() => normalizeRegionDetail([]), /Invalid region detail/);
  assert.throws(() => normalizeRegionDetail('light'), /Invalid region detail/);
  assert.throws(() => normalizeRegionDetail({ mode: 'ultra' }), /Invalid detail mode/);
  assert.throws(() => normalizeRegionDetail({ denoiseMix: 101 }), /Invalid denoiseMix/);
  assert.throws(() => normalizeRegionDetail({ denoiseMix: -1 }), /Invalid denoiseMix/);
  assert.throws(() => normalizeRegionDetail({ denoiseMix: 12.5 }), /Invalid denoiseMix/);
  assert.throws(() => normalizeRegionDetail({ denoiseMix: '50' }), /Invalid denoiseMix/);
  assert.throws(() => normalizeRegionDetail({ textureProtect: 120 }), /Invalid textureProtect/);
  assert.throws(() => normalizeRegionDetail({ edgeLift: 3 }), /Invalid edgeLift/);
  assert.throws(() => normalizeRegionDetail({ edgeLift: true }), /Invalid edgeLift/);
  assert.throws(() => normalizeRegionDetail({ generativeFill: true }), /Generative fill/);
  assert.throws(() => normalizeRegionDetail({ overlapPolicy: 'stack' }), /Invalid overlapPolicy/);
  assert.throws(() => normalizeRegionDetail({ overlapOrder: 10000 }), /Invalid overlapOrder/);
  assert.throws(() => normalizeRegionDetail({ flatSample: [1.2, 0.5] }), /out of bounds/);
  assert.throws(() => normalizeRegionDetail({ detailSample: [0.3] }), /Invalid/);
  assert.throws(() => normalizeRegionDetail({ detailSample: [NaN, 0.3] }), /out of bounds/);

  // Export whitelist strips extra private keys (paths, hashes)
  const objs = normalizeRegionList([{
    id: 1,
    name: 'Fuselage',
    polygons: [box(0.1, 0.1, 0.6, 0.6)],
    notes: [{ type: 'adjust', text: 'reduce grain' }],
    detail: {
      mode: 'standard',
      overlapPolicy: 'blend',
      overlapOrder: 2,
      flatSample: [0.25, 0.25],
      sourcePath: 'C:/private/photo.nef',
      baseSha256: 'deadbeef'
    }
  }]);
  assert.equal(hasActiveDetailEdits(objs), true);
  assert.equal(hasActiveRegionEdits(objs), false, 'hasActiveRegionEdits must remain tone-only');

  const exported = exportRegionNotes(objs, [160, 120]);
  assert.equal(exported.schema, REGION_SCHEMA);
  const rawJson = JSON.stringify(exported);
  assert.ok(!rawJson.includes('sourcePath') && !rawJson.includes('private') && !rawJson.includes('baseSha256'));
  const reparsed = parseRegionNotes(exported);
  assert.deepEqual(reparsed[0].detail, {
    mode: 'standard',
    denoiseMix: 65,
    textureProtect: 55,
    edgeLift: 0,
    overlapPolicy: 'blend',
    overlapOrder: 2,
    flatSample: [0.25, 0.25],
    detailSample: null
  });

  // Disabled, locked, or check-only objects are NOT active detail edits
  assert.equal(hasActiveDetailEdits([{ ...objs[0], enabled: false }]), false);
  assert.equal(hasActiveDetailEdits([{ ...objs[0], notes: [{ type: 'lock', text: 'keep' }] }]), false);
  assert.equal(hasActiveDetailEdits([{ ...objs[0], notes: [{ type: 'check', text: 'inspect' }] }]), false);
});

test('Scenario 1: 阴天飞机 — noisy flat fuselage drops noise while locked stencil ID stays bit-exact', () => {
  const w = 160, h = 120;
  const clean16 = new Uint16Array(w * h * 3);
  const base16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Overcast sky & mid-gray fuselage with dark crisp stencil bars inside lock box [0.52..0.72, 0.35..0.65]
      const inFuselage = x >= 24 && x < 136 && y >= 24 && y < 96;
      let r = inFuselage ? 26000 : 42000;
      let g = inFuselage ? 27000 : 44000;
      let b = inFuselage ? 28500 : 46500;
      const inStencil = x >= 90 && x < 110 && y >= 46 && y < 74 && (((x - 90) % 6 < 2) || (y >= 58 && y < 61));
      if (inStencil) { r = 4500; g = 4500; b = 4800; }
      clean16[i] = r; clean16[i + 1] = g; clean16[i + 2] = b;
      const grain = inFuselage ? Math.round(noise(x, y, 7) * 1600) : Math.round(noise(x, y, 3) * 600);
      base16[i] = clampU16(r + grain);
      base16[i + 1] = clampU16(g + grain);
      base16[i + 2] = clampU16(b + grain);
    }
  }
  const baseSnap = new Uint16Array(base16);
  const cleanSnap = new Uint16Array(clean16);

  const objects = [
    {
      id: 1, name: '机身',
      polygons: [box(0.15, 0.2, 0.85, 0.8)],
      notes: [{ type: 'adjust', text: '减轻机身暗部颗粒' }],
      detail: { mode: 'standard', flatSample: [0.3, 0.5], detailSample: [0.56, 0.5] },
      feather: 2
    },
    {
      id: 2, name: '机身编号',
      polygons: [box(0.52, 0.35, 0.72, 0.65)],
      notes: [{ type: 'lock', text: '锁定编号字形与像素' }],
      detail: { mode: 'standard' }, // Must be ignored because locked!
      feather: 0
    }
  ];

  const { pixels: out16, summary } = applyRegionDetailEdits(base16, clean16, w, h, 3, objects, { genre: 'airshow' });
  assert.deepEqual(base16, baseSnap, 'basePixels must never be mutated');
  assert.deepEqual(clean16, cleanSnap, 'cleanPixels must never be mutated');
  assert.equal(summary.appliedCount, 1);
  assert.ok(summary.lockedPixels > 500);
  assert.ok(summary.warnings.includes('lock_override'));
  assert.ok(summary.elapsedMs >= 0);

  // Strict 0-bit drift inside locked stencil ID and untouched sky outside fuselage
  assert.equal(maxDiffInBox(out16, base16, w, h, 3, 0.53, 0.36, 0.71, 0.64), 0, 'Locked stencil ID must be bit-for-bit identical');
  assert.equal(maxDiffInBox(out16, base16, w, h, 3, 0.0, 0.0, 0.12, 0.99), 0, 'Untouched outside pixels must be bit-for-bit identical');

  const qa = measureRegionDetailQa(base16, out16, w, h, 3, objects[0], { minSamples: 64, patchRadius: 16 });
  assert.equal(qa.status, 'ok');
  assert.ok(qa.after.flat.lumaNoise < qa.before.flat.lumaNoise * 0.6,
    `Expected fuselage luma noise to drop sharply (${qa.before.flat.lumaNoise} -> ${qa.after.flat.lumaNoise})`);
});

test('Scenario 2: 羽毛/纹理 — preserve caps denoise, raises textureProtect, and flags veto when oversmoothed', () => {
  const w = 160, h = 120;
  const base16 = new Uint16Array(w * h * 3);
  const clean16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const inFeather = x >= 24 && x < 136 && y >= 20 && y < 100;
      const inPatch = x >= 88 && x < 130 && y >= 32 && y < 88;
      // Rich multi-angle feather barbs + central rachis so detail stays balanced & crisp
      let v = 22000;
      if (inFeather && inPatch) {
        const barb1 = ((x + y) % 4 < 2) ? 16000 : 0;
        const barb2 = (Math.abs(x - 109) < 2) ? 20000 : 0;
        const barb3 = (y % 6 < 2) ? 8000 : 0;
        v = 14000 + Math.max(barb1, barb2, barb3);
      }
      clean16[i] = v; clean16[i + 1] = v + 600; clean16[i + 2] = v + 1200;
      const n = Math.round(noise(x, y, 19) * 1800);
      base16[i] = clampU16(v + n);
      base16[i + 1] = clampU16(v + 600 + n);
      base16[i + 2] = clampU16(v + 1200 + n);
    }
  }

  const featherObj = {
    id: 1, name: '鸟羽',
    polygons: [box(0.15, 0.16, 0.85, 0.84)],
    notes: [
      { type: 'adjust', text: '轻度去噪' },
      { type: 'preserve', text: '保留羽毛细纹' }
    ],
    detail: {
      mode: 'custom',
      denoiseMix: 100, // preserve must cap this to <= 55
      textureProtect: 10, // preserve must lift this to >= 65
      flatSample: [0.35, 0.5],
      detailSample: [0.68, 0.5]
    },
    feather: 0
  };

  // Reference with explicit capped values (55, 65) must match preserve-clamped output bit-for-bit!
  const cappedObj = {
    ...featherObj,
    notes: [{ type: 'adjust', text: '等效上限' }],
    detail: { ...featherObj.detail, denoiseMix: 55, textureProtect: 65 }
  };
  const rPreserve = applyRegionDetailEdits(base16, clean16, w, h, 3, [featherObj], { genre: 'wildlife' });
  const rCapped = applyRegionDetailEdits(base16, clean16, w, h, 3, [cappedObj], { genre: 'wildlife' });
  assert.equal(maxDiffAll(rPreserve.pixels, rCapped.pixels, 3), 0, 'preserve must cap denoiseMix<=55 and textureProtect>=65');

  const qaGood = measureRegionDetailQa(base16, rPreserve.pixels, w, h, 3, featherObj, { minSamples: 64, patchRadius: 16 });
  assert.equal(qaGood.status, 'ok');
  assert.equal(qaGood.vetoSuggested, false);
  assert.ok(qaGood.detailRetainedPct >= 88, `Expected crisp feathers retained >= 88%, got ${qaGood.detailRetainedPct}`);

  // Oversmoothed candidate: heavy blur kills feather detail while dropping flat noise -> vetoSuggested!
  const blurred16 = boxBlurRgb16(base16, w, h, 2, 2);
  const qaVeto = measureRegionDetailQa(base16, blurred16, w, h, 3, featherObj, { minSamples: 64, patchRadius: 16 });
  assert.equal(qaVeto.status, 'ok');
  assert.ok(qaVeto.after.flat.lumaNoise < qaVeto.before.flat.lumaNoise);
  assert.ok(qaVeto.detailRetainedPct < 88);
  assert.equal(qaVeto.vetoSuggested, true);
  assert.ok(qaVeto.vetoReason.length > 0);
});

test('Scenario 3: 逆光树林 — tight padded bbox matches full-image reference bit-for-bit with edgeLift', () => {
  const w = 160, h = 120;
  const base16 = new Uint16Array(w * h * 3);
  const clean16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Bright backlit sky gaps between dark high-contrast foliage clusters
      const isLeaf = ((Math.sin(x * 0.35) + Math.cos(y * 0.31)) > 0.15) || ((x + y) % 9 < 3);
      const r = isLeaf ? 6500 : 54000;
      const g = isLeaf ? 9500 : 55000;
      const b = isLeaf ? 5000 : 58000;
      clean16[i] = r; clean16[i + 1] = g; clean16[i + 2] = b;
      const n = Math.round(noise(x, y, 29) * 1600);
      base16[i] = clampU16(r + n);
      base16[i + 1] = clampU16(g + n);
      base16[i + 2] = clampU16(b + n);
    }
  }

  const objects = [
    {
      id: 1, name: '树叶边缘',
      polygons: [box(0.18, 0.18, 0.62, 0.78)],
      notes: [{ type: 'adjust', text: '去噪并轻提边缘反差' }],
      detail: { mode: 'custom', denoiseMix: 60, textureProtect: 60, edgeLift: 2, overlapPolicy: 'blend', overlapOrder: 1 },
      feather: 3
    },
    {
      id: 2, name: '相邻枝叶',
      polygons: [box(0.45, 0.25, 0.85, 0.82)],
      notes: [{ type: 'adjust', text: '柔和衔接' }],
      detail: { mode: 'custom', denoiseMix: 45, textureProtect: 70, edgeLift: 1, overlapPolicy: 'blend', overlapOrder: 2 },
      feather: 3
    }
  ];

  const padded = applyRegionDetailEdits(base16, clean16, w, h, 3, objects, { genre: 'landscape', fullImageReference: false });
  const fullRef = applyRegionDetailEdits(base16, clean16, w, h, 3, objects, { genre: 'landscape', fullImageReference: true });
  assert.equal(maxDiffAll(padded.pixels, fullRef.pixels, 3), 0,
    'Tight pad=2 bbox computation must match full-image reference bit-for-bit');

  const qa = measureRegionDetailQa(base16, padded.pixels, w, h, 3, objects[0], { minSamples: 64 });
  assert.equal(qa.status, 'ok');
  assert.ok(qa.after.detail.haloScore < 6, `edgeLift must not induce halo overshoot (got ${qa.after.detail.haloScore})`);
  assert.equal(maxDiffInBox(padded.pixels, base16, w, h, 3, 0.0, 0.0, 0.14, 0.99), 0);
});

test('Scenario 4: 夜景点光源 — chroma noise drops while isolated bright stars/lights survive', () => {
  const w = 160, h = 120;
  const base16 = new Uint16Array(w * h * 3);
  const clean16 = new Uint16Array(w * h * 3);
  const stars = [[48, 42], [80, 55], [110, 48], [64, 76], [96, 72]];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      let r = 5200, g = 5600, b = 7200;
      for (const [sx, sy] of stars) {
        const d = Math.hypot(x - sx, y - sy);
        if (d <= 2.2) {
          const boost = d < 0.5 ? 58000 : d < 1.3 ? 34000 : 12000;
          r = Math.max(r, 5200 + boost);
          g = Math.max(g, 5600 + boost * 0.95);
          b = Math.max(b, 7200 + boost * 0.85);
        }
      }
      clean16[i] = clampU16(r); clean16[i + 1] = clampU16(g); clean16[i + 2] = clampU16(b);
      // Strong dark chroma blotches (opposite R/B perturbations)
      const cr = Math.round(noise(x, y, 41) * 3400);
      const cb = Math.round(noise(x, y, 53) * 3400);
      base16[i] = clampU16(r + cr);
      base16[i + 1] = clampU16(g - Math.round((cr + cb) * 0.15));
      base16[i + 2] = clampU16(b + cb);
    }
  }

  const nightObj = {
    id: 1, name: '夜空点光源',
    polygons: [box(0.15, 0.2, 0.85, 0.85)],
    notes: [{ type: 'adjust', text: '减轻暗部彩噪并保护星点' }],
    detail: { mode: 'standard', flatSample: [0.25, 0.72], detailSample: [0.5, 0.46] },
    feather: 0
  };

  const { pixels: out16 } = applyRegionDetailEdits(base16, clean16, w, h, 3, [nightObj], { genre: 'astro' });
  const qa = measureRegionDetailQa(base16, out16, w, h, 3, nightObj, { minSamples: 64, patchRadius: 12 });
  assert.equal(qa.status, 'ok');
  assert.ok(qa.after.flat.chromaNoise < qa.before.flat.chromaNoise * 0.6,
    `Expected chroma noise to drop (${qa.before.flat.chromaNoise} -> ${qa.after.flat.chromaNoise})`);

  for (const [sx, sy] of stars) {
    const idx = (sy * w + sx) * 3;
    assert.ok(out16[idx] > 55000, `Bright point light at (${sx},${sy}) must survive (got ${out16[idx]})`);
    assert.ok(Math.abs(out16[idx] - base16[idx]) < 2500);
  }
});

test('Overlap detection, lock_override, deterministic priority order, and single-pass blend', () => {
  const w = 100, h = 80;
  const base16 = new Uint16Array(w * h * 3);
  const clean16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const g = Math.round(noise(x, y, 71) * 4000);
      clean16[i] = 30000; clean16[i + 1] = 30000; clean16[i + 2] = 30000;
      base16[i] = clampU16(30000 + g);
      base16[i + 1] = clampU16(30000 + g);
      base16[i + 2] = clampU16(30000 + g);
    }
  }

  const objA = {
    id: 1, name: 'A',
    polygons: [box(0.1, 0.2, 0.7, 0.8)],
    notes: [{ type: 'adjust', text: 'A' }],
    detail: { mode: 'custom', denoiseMix: 30, textureProtect: 50, overlapPolicy: 'priority', overlapOrder: 1 },
    feather: 0
  };
  const objB = {
    id: 2, name: 'B',
    polygons: [box(0.3, 0.2, 0.9, 0.8)],
    notes: [{ type: 'adjust', text: 'B' }],
    detail: { mode: 'custom', denoiseMix: 90, textureProtect: 50, overlapPolicy: 'priority', overlapOrder: 2 },
    feather: 0
  };
  const objLock = {
    id: 3, name: 'Lock',
    polygons: [box(0.42, 0.35, 0.58, 0.65)],
    notes: [{ type: 'lock', text: 'Locked core' }],
    feather: 0
  };

  const report = detectRegionOverlaps([objA, objB, objLock], w, h);
  assert.ok(report.lockPixels > 0);
  assert.ok(report.totalOverlapPixels > 0);
  assert.ok(report.hotBounds && report.hotBounds.w > 0 && report.hotBounds.h > 0);
  const abPair = report.pairs.find(p => p.aId === 1 && p.bId === 2);
  assert.equal(abPair.type, 'adjust_overlap');
  assert.equal(abPair.doubleDenoiseRisk, true);
  assert.ok(abPair.overlapPctOfA > 50 && abPair.overlapPctOfB > 50);
  const lockPair = report.pairs.find(p => p.type === 'lock_override');
  assert.ok(lockPair);
  assert.equal(lockPair.doubleDenoiseRisk, false);

  // Priority A (order 1, mix 30) wins over B (order 2, mix 90) in overlap zone [0.3..0.4, 0.2..0.8]
  const resAB = applyRegionDetailEdits(base16, clean16, w, h, 3, [objA, objB, objLock]);
  const resOnlyA = applyRegionDetailEdits(base16, clean16, w, h, 3, [objA, objLock]);
  assert.ok(resAB.summary.doubleDenoisePrevented > 0);
  assert.equal(maxDiffInBox(resAB.pixels, resOnlyA.pixels, w, h, 3, 0.31, 0.22, 0.41, 0.78), 0,
    'Priority winner A must own overlapping pixels exclusively');
  assert.equal(maxDiffInBox(resAB.pixels, base16, w, h, 3, 0.43, 0.36, 0.57, 0.64), 0,
    'Lock region must remain untouched');

  // Reversing overlapOrder flips ownership deterministically to B
  const objA2 = { ...objA, detail: { ...objA.detail, overlapOrder: 5 } };
  const objB2 = { ...objB, detail: { ...objB.detail, overlapOrder: 1 } };
  const resBA = applyRegionDetailEdits(base16, clean16, w, h, 3, [objA2, objB2, objLock]);
  const resOnlyB = applyRegionDetailEdits(base16, clean16, w, h, 3, [objB2, objLock]);
  assert.equal(maxDiffInBox(resBA.pixels, resOnlyB.pixels, w, h, 3, 0.31, 0.22, 0.41, 0.78), 0,
    'Reversing overlapOrder must deterministically flip ownership to B');

  // Single-pass blend: two equal 60% blend objects must produce 60% (NOT stacked 84%!)
  const b1 = { ...objA, detail: { mode: 'custom', denoiseMix: 60, textureProtect: 50, overlapPolicy: 'blend', overlapOrder: 1 } };
  const b2 = { ...objB, detail: { mode: 'custom', denoiseMix: 60, textureProtect: 50, overlapPolicy: 'blend', overlapOrder: 2 } };
  const resBlend = applyRegionDetailEdits(base16, clean16, w, h, 3, [b1, b2]);
  const resSingle = applyRegionDetailEdits(base16, clean16, w, h, 3, [b1]);
  assert.ok(resBlend.summary.doubleDenoisePrevented > 0);
  assert.ok(maxDiffInBox(resBlend.pixels, resSingle.pixels, w, h, 3, 0.31, 0.22, 0.69, 0.78) <= 1,
    'Two 60% blend regions must average to single-pass 60%, never double-stack to 84%');
});

test('Insufficient samples, blurHint classification, already_denoised warning, and 8-bit/16-bit consistency', () => {
  const w = 120, h = 90;
  const base16 = new Uint16Array(w * h * 3);
  const clean16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Rich high-contrast checkerboard texture
      const val = ((Math.floor(x / 6) + Math.floor(y / 6)) % 2 === 0) ? 14000 : 48000;
      clean16[i] = val; clean16[i + 1] = val; clean16[i + 2] = val;
      const g = Math.round(noise(x, y, 91) * 1400);
      base16[i] = clampU16(val + g);
      base16[i + 1] = clampU16(val + g);
      base16[i + 2] = clampU16(val + g);
    }
  }

  // Tiny region -> insufficient samples (never fake zeros)
  const tinyObj = {
    id: 1, name: 'Tiny',
    polygons: [box(0.5, 0.5, 0.54, 0.55)],
    notes: [{ type: 'adjust', text: 'check' }],
    feather: 0
  };
  const qaIns = measureRegionDetailQa(base16, clean16, w, h, 3, tinyObj, { minSamples: 64 });
  assert.equal(qaIns.status, 'insufficient');
  assert.equal(qaIns.blurHint, 'insufficient');
  assert.equal(qaIns.flat, null);
  assert.equal(qaIns.detail, null);
  assert.ok(qaIns.sampleCount < 64);

  const mainObj = {
    id: 2, name: 'Texture',
    polygons: [box(0.1, 0.1, 0.9, 0.9)],
    notes: [{ type: 'adjust', text: 'analyze' }],
    detail: { mode: 'standard', flatSample: [0.5, 0.5], detailSample: [0.5, 0.5] },
    feather: 0
  };

  // 0. Normal crisp texture -> ok
  const qaOk = measureRegionDetailQa(clean16, clean16, w, h, 3, mainObj, { minSamples: 64, patchRadius: 24 });
  assert.equal(qaOk.blurHint, 'ok');

  // 1. Directional motion blur (horizontal 9-tap box blur on broadband 2D texture)
  const tex16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const v = clampU16(32000 + Math.round(noise(x, y, 5) * 20000));
      tex16[i] = v; tex16[i + 1] = v; tex16[i + 2] = v;
    }
  }
  const motionBlur = boxBlurRgb16(tex16, w, h, 4, 0);
  const qaMotion = measureRegionDetailQa(tex16, motionBlur, w, h, 3, mainObj, { minSamples: 64, patchRadius: 24 });
  assert.equal(qaMotion.blurHint, 'possible_motion_blur');

  // 2. Oversharpen halo overshoot (strong unsharp mask around checkerboard edges)
  const soft = boxBlurRgb16(clean16, w, h, 1, 1);
  const oversharp = new Uint16Array(w * h * 3);
  for (let i = 0; i < clean16.length; i++) {
    oversharp[i] = clampU16(clean16[i] + 2.5 * (clean16[i] - soft[i]));
  }
  const qaSharp = measureRegionDetailQa(clean16, oversharp, w, h, 3, mainObj, { minSamples: 64, patchRadius: 24 });
  assert.equal(qaSharp.blurHint, 'possible_oversharpen');

  // 3. Broad isotropic softness
  const isoSoft = boxBlurRgb16(base16, w, h, 3, 3);
  const qaSoft = measureRegionDetailQa(base16, isoSoft, w, h, 3, mainObj, { minSamples: 64, patchRadius: 24 });
  assert.equal(qaSoft.blurHint, 'possible_softness');

  // already_denoised warning
  const resWarn = applyRegionDetailEdits(base16, clean16, w, h, 3, [mainObj], { baseMeta: { denoise: true } });
  assert.ok(resWarn.summary.warnings.includes('already_denoised'));

  // 8-bit preview vs 16-bit render consistency + untouched outside pixel maxAbsDiff === 0
  const localObj = {
    id: 3, name: 'Half',
    polygons: [box(0.2, 0.2, 0.65, 0.8)],
    notes: [{ type: 'adjust', text: 'denoise half' }],
    detail: { mode: 'standard' },
    feather: 2
  };
  const base8 = toRgba8FromRgb16(base16, w, h);
  const clean8 = toRgba8FromRgb16(clean16, w, h);
  const res16 = applyRegionDetailEdits(base16, clean16, w, h, 3, [localObj]);
  const res8 = applyRegionDetailEdits(base8, clean8, w, h, 4, [localObj]);
  assert.ok(res8.pixels instanceof Uint8ClampedArray);
  assert.ok(res16.pixels instanceof Uint16Array);
  assert.equal(maxDiffInBox(res8.pixels, base8, w, h, 4, 0.72, 0.0, 0.99, 0.99), 0);
  assert.equal(maxDiffInBox(res16.pixels, base16, w, h, 3, 0.72, 0.0, 0.99, 0.99), 0);

  let diffSum = 0;
  for (let p = 0; p < w * h; p++) {
    for (let c = 0; c < 3; c++) {
      diffSum += Math.abs(res8.pixels[p * 4 + c] - res16.pixels[p * 3 + c] / 257);
    }
  }
  const mae = diffSum / (w * h * 3);
  assert.ok(mae < 1.0, `8-bit vs 16-bit MAE should be < 1.0, got ${mae}`);
});
