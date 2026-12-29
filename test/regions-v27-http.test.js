import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { serve } from '../studio/server.js';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';
import { readSrgb16Raw } from '../src/icc16.js';
import { applyRegionDetailEdits } from '../studio/ui/region-detail.js';
import { normalizeRegionDetail } from '../studio/ui/regions.js';
import { setLang, dict } from '../studio/ui/i18n.js';

if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
}

const { renderDetailBlockHtml, regionToolbarHtml, regionPanelHtml } = await import('../studio/ui/region-editor.js');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const btn = (op, label, cls = '', extra = '') => `<button class="${cls}" data-do="${op}" ${extra}>${label}</button>`;
const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

function makeNoisyAirshowFrame(w = 240, h = 160) {
  const px = new Uint16Array(w * h * 3);
  let seed = 4242;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      const inStencil = x >= 150 && x < 210 && y >= 25 && y < 75;
      const inPlane = x >= 24 && x < 126 && y >= 32 && y < 128;
      if (inStencil) {
        // High-contrast crisp stencil ID letters/stripes (locked!)
        const stripe = ((x >> 2) + (y >> 2)) % 2 === 0;
        const v = stripe ? 58000 : 8000;
        px[idx] = v; px[idx + 1] = v; px[idx + 2] = v;
      } else if (inPlane) {
        // Dark overcast fuselage shadows with chroma blotches
        const base = 16500;
        px[idx] = Math.max(0, Math.min(65535, Math.round(base + rnd() * 2600)));
        px[idx + 1] = Math.max(0, Math.min(65535, Math.round(base + rnd() * 900)));
        px[idx + 2] = Math.max(0, Math.min(65535, Math.round(base + rnd() * 2600)));
      } else {
        // Quiet overcast sky outside masks (must stay 0-diff!)
        px[idx] = 42000; px[idx + 1] = 44000; px[idx + 2] = 47000;
      }
    }
  }
  return px;
}

function chromaStd(pixels, w, x0, y0, x1, y1) {
  let sum = 0, sum2 = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 3;
      const d = (pixels[i] - pixels[i + 2]) / 65535;
      sum += d; sum2 += d * d; n++;
    }
  }
  const m = sum / Math.max(1, n);
  return Math.sqrt(Math.max(0, sum2 / Math.max(1, n) - m * m));
}

test('v2.7 UI renders detail presets, XSS-safe metrics, overlap banner, lock exclusion, and zh/en parity', () => {
  const zhKeys = Object.keys(dict.zh);
  const enKeys = Object.keys(dict.en);
  assert.equal(zhKeys.length, enKeys.length);
  for (const k of zhKeys) assert.ok(Object.hasOwn(dict.en, k), `Missing en key: ${k}`);

  setLang('zh');
  const plane = {
    id: 1, name: 'Plane', polygons: [box(0.1, 0.2, 0.55, 0.8)],
    notes: [{ type: 'adjust', text: 'denoise shadows' }], params: {}, feather: 6, enabled: true,
    detail: { mode: 'standard', denoiseMix: 65, textureProtect: 55, edgeLift: 0, overlapPolicy: 'priority', overlapOrder: 0, flatSample: [0.25, 0.5], detailSample: [0.4, 0.5] }
  };
  const stencil = {
    id: 2, name: 'ID', polygons: [box(0.6, 0.15, 0.85, 0.45)],
    notes: [{ type: 'lock', text: 'lock stencil' }], params: {}, feather: 0, enabled: true
  };
  const d = {
    regionMode: true, regionTool: 'pinFlat', regionShow: true, regionShowOverlap: true, regionZoom: 2,
    activeRegionId: 1, regions: [plane, stencil], regionDetailEngine: 'auto',
    regionDetailResult: {
      width: 240, height: 160, cleanEngine: 'chroma', fallbackFrom: 'scunet_onnx', alreadyDenoised: true,
      overlapReport: { pairs: [{ aId: 1, bId: 2, type: 'lock_override', doubleDenoiseRisk: false }], hotBounds: { left: 10, top: 10, w: 20, h: 20 } },
      objects: [{
        id: 1, name: 'Plane',
        current: {
          status: 'ok', sampleCount: 400, detailRetainedPct: 81.2, blurHint: 'possible_motion_blur',
          vetoSuggested: true, vetoReason: '<script>xss()</script>',
          flat: { count: 400, lumaNoise: 3.1, chromaNoise: 1.2, hotPixels: 0 },
          detail: { count: 400, edgeStrength: 12.4, directionalRatio: 3.2 }
        }
      }]
    }
  };

  const tb = regionToolbarHtml(d, btn);
  assert.match(tb, /data-do="reg-toggleOverlap"/);
  assert.match(tb, /data-do="reg-zoom" data-value="2"/);
  assert.match(tb, /regDetPinHintFlat|平坦暗部/);

  const panel = regionPanelHtml(d, { id: 1 }, { regionAssist: {} }, btn, esc);
  assert.match(panel, /reg-overlap-banner/);
  assert.match(panel, /reg-detail-card is-warn/);
  assert.match(panel, /data-do="reg-vetoDetail"/);
  assert.match(panel, /已包含降噪/);
  assert.match(panel, /chroma/);
  assert.ok(!panel.includes('<script>xss()'), 'vetoReason must be HTML escaped');

  // Locked object must omit local denoise controls completely
  assert.equal(renderDetailBlockHtml(stencil, d, btn, esc), '');

  // Proxy notice renders when proxyAnalysis=true and !fallbackFrom; warning blurHint uses reg-badge-warn
  const dProxy = {
    ...d,
    regionDetailResult: {
      ...d.regionDetailResult,
      fallbackFrom: null,
      proxyAnalysis: true,
      objects: [{
        id: 1, name: 'Plane',
        current: {
          ...d.regionDetailResult.objects[0].current,
          vetoSuggested: false,
          blurHint: 'possible_motion_blur'
        }
      }]
    }
  };
  const proxyHtml = renderDetailBlockHtml(plane, dProxy, btn, esc);
  assert.match(proxyHtml, /本地色度代理/);
  assert.match(proxyHtml, /reg-badge-warn/);
  assert.doesNotMatch(proxyHtml, /reg-badge-ok/);

  // English mode renders cleanly
  setLang('en');
  const enHtml = renderDetailBlockHtml(plane, d, btn, esc);
  assert.match(enHtml, /Local Denoise &amp; Detail|Local Denoise & Detail/);
  assert.match(enHtml, /Veto Suggested/);
  setLang('zh');
});

test('v2.7 end-to-end HTTP /region-detail-analyze + Book 16-bit render guarantee lock=0, outside=0, fallback & static routes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-v27-e2e-'));
  let server;
  try {
    const w = 240, h = 160;
    const raw = makeNoisyAirshowFrame(w, h);
    const photoPath = join(dir, 'airshow.tif');
    await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(photoPath);
    const jpgPath = join(dir, 'airshow_fine.jpg');
    await sharp(photoPath).jpeg({ quality: 96 }).toFile(jpgPath);
    const origSha = await hash(photoPath);
    const jpgSha = await hash(jpgPath);
    const pStat = await stat(photoPath);
    const jStat = await stat(jpgPath);

    const studioRoot = join(dir, 'studio');
    const started = await serve(studioRoot, { port: 0, open: false });
    server = started.server;

    // 1. Static route allowlist serves new pure modules
    for (const route of ['/region-detail.js', '/adaptive.js', '/edge-lift.js']) {
      const r = await fetch(started.url + route);
      assert.equal(r.status, 200, route);
      assert.match(r.headers.get('content-type') || '', /javascript/);
    }

    // 2. Register frame directly in temp Book (16-bit original + FINE JPEG frame)
    const proj = started.book.create('v27-test');
    const baseQa = {
      width: w, height: h, warnings: [],
      shadow: { mean: 64, noise: 2.5, chroma: 2.0, edge: 0.1 },
      detail: { mean: 64, noise: 2.5, chroma: 2.0, edge: 1.5 }
    };
    proj.items.push({
      id: 1, name: 'airshow.tif', source: photoPath, size: pStat.size, time: pStat.mtimeMs,
      mark: 'edit', choice: 'original',
      analysis: { width: w, height: h, focus: 75, score: 75, detail: [0.3, 0.5], shadow: [0.3, 0.5] },
      versions: { original: { file: photoPath, qa: { ...baseQa } } }
    });
    proj.items.push({
      id: 2, name: 'airshow_fine.jpg', source: jpgPath, size: jStat.size, time: jStat.mtimeMs,
      mark: 'hold', choice: 'original',
      analysis: { width: w, height: h, focus: 75, score: 75, detail: [0.3, 0.5], shadow: [0.3, 0.5] },
      versions: {
        original: { file: photoPath, qa: { ...baseQa, denoise: { method: 'local' } } },
        chroma: { file: photoPath, qa: { ...baseQa } }
      }
    });
    started.book.save();

    const regions = [
      {
        id: 1, name: 'Plane', polygons: [box(0.1, 0.2, 0.525, 0.8)],
        notes: [{ type: 'adjust', text: 'reduce dark fuselage chroma noise' }], params: {}, feather: 0, enabled: true,
        detail: { mode: 'standard', denoiseMix: 85, textureProtect: 40, edgeLift: 0, overlapPolicy: 'priority', overlapOrder: 0, flatSample: [0.3, 0.5], detailSample: [0.3, 0.5] }
      },
      {
        id: 2, name: 'Stencil ID', polygons: [box(0.625, 0.15625, 0.875, 0.46875)],
        notes: [{ type: 'lock', text: 'keep stencil bit-for-bit' }], params: {}, feather: 0, enabled: true
      }
    ];

    // 3. Security: reject cross-site & invalid version (no silent fallback)
    const crossSite = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'original', objects: regions })
    });
    assert.equal(crossSite.status, 400);

    const badVer = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'missing_ver', objects: regions })
    });
    assert.equal(badVer.status, 400);

    const badEng = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'original', detailEngine: 'evil_bin', objects: regions })
    });
    assert.equal(badEng.status, 400);

    const badObjs = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'original', detailEngine: 'chroma', objects: 'not-an-array' })
    });
    assert.equal(badObjs.status, 400);

    const badGenre = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'original', detailEngine: 'chroma', genre: 'invalid_genre', objects: regions })
    });
    assert.equal(badGenre.status, 400);

    assert.throws(() => started.book.action(proj, {
      op: 'grade', frame: 1, base: 'original', params: {}, regions, detailEngine: ['chroma']
    }), /Invalid local denoise engine/);

    // Verify mode:'off' always forces denoiseMix=0 and edgeLift=0
    const offNorm = normalizeRegionDetail({ mode: 'off', denoiseMix: 60, edgeLift: 2 });
    assert.equal(offNorm.denoiseMix, 0);
    assert.equal(offNorm.edgeLift, 0);

    // Verify duplicate feathered blend masks NEVER amplify denoise beyond single-layer coverage
    const fb = new Uint16Array(64 * 64 * 3).fill(10000);
    const fc = new Uint16Array(64 * 64 * 3).fill(20000);
    const fObj = { id: 1, name: 'F1', polygons: [box(0.25, 0.25, 0.75, 0.75)], notes: [{ type: 'adjust', text: 'x' }], params: {}, feather: 20, enabled: true, detail: { mode: 'custom', denoiseMix: 100, textureProtect: 0, edgeLift: 0, overlapPolicy: 'blend', overlapOrder: 0, flatSample: null, detailSample: null } };
    const singleBlend = applyRegionDetailEdits(fb, fc, 64, 64, 3, [fObj]);
    const doubleBlend = applyRegionDetailEdits(fb, fc, 64, 64, 3, [fObj, { ...fObj, id: 2, name: 'F2' }]);
    let blendDiff = 0;
    for (let i = 0; i < singleBlend.pixels.length; i++) {
      blendDiff = Math.max(blendDiff, Math.abs(singleBlend.pixels[i] - doubleBlend.pixels[i]));
    }
    assert.equal(blendDiff, 0, 'Duplicate identical feathered blend masks must match single-pass output');

    // 4. Analyze endpoint returns proxy metrics, alreadyDenoised flag (including engine-name fallback without qa.denoise)
    const anaRes = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 2, version: 'original', detailEngine: 'scunet_onnx', genre: 'airshow', objects: regions })
    });
    assert.equal(anaRes.status, 200);
    const ana = await anaRes.json();
    assert.equal(ana.alreadyDenoised, true);
    assert.equal(ana.proxyAnalysis, true);
    assert.equal(ana.cleanEngine, 'chroma');
    assert.equal(ana.binding.baseVersion, 'original');
    assert.equal(ana.objects.length, 2);
    assert.ok(ana.objects[0].presets.off && ana.objects[0].presets.light && ana.objects[0].presets.standard);
    assert.ok(ana.elapsedMs >= 0 && ana.peakRssMb > 0);

    const anaByNameRes = await fetch(started.url + '/region-detail-analyze?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 2, version: 'chroma', detailEngine: 'chroma', genre: 'airshow', objects: regions })
    });
    assert.equal(anaByNameRes.status, 200);
    const anaByName = await anaByNameRes.json();
    assert.equal(anaByName.alreadyDenoised, true, 'Engine-name fallback must flag alreadyDenoised even without qa.denoise');

    // 4b. Frame 2 render on 'chroma' base without qa.denoise must still record alreadyDenoised=true
    proj.items[1].mark = 'edit';
    started.book.action(proj, {
      op: 'grade', frame: 2, base: 'chroma', params: {}, regions,
      detailEngine: 'chroma', detailGenre: 'airshow'
    });
    await started.book.drain();
    const chromaGradeKey = Object.keys(proj.items[1].versions).find(k => k.startsWith('grade-'));
    assert.ok(chromaGradeKey, 'Must render grade version on chroma base');
    assert.equal(proj.items[1].versions[chromaGradeKey].qa.grade.regionDetailSummary.alreadyDenoised, true);

    // 5. Full Book -> worker 16-bit lossless render with local detail edits
    started.book.action(proj, {
      op: 'grade', frame: 1, base: 'original', params: {}, regions,
      detailEngine: 'chroma', detailGenre: 'airshow'
    });
    await started.book.drain();

    const gradeKey = Object.keys(proj.items[0].versions).find(k => k.startsWith('grade-'));
    assert.ok(gradeKey, 'Must render a grade version for detail-only local edits');
    const outVer = proj.items[0].versions[gradeKey];
    assert.equal(outVer.qa.grade.regionDetailSummary.cleanEngine, 'chroma');

    const orig16 = await readSrgb16Raw(photoPath);
    const grad16 = await readSrgb16Raw(outVer.file);
    assert.deepEqual([grad16.width, grad16.height], [w, h]);

    // Check fuselage chroma noise decreased
    const beforeChroma = chromaStd(orig16.pixels, w, 36, 48, 114, 112);
    const afterChroma = chromaStd(grad16.pixels, w, 36, 48, 114, 112);
    assert.ok(afterChroma < beforeChroma * 0.65, `Expected fuselage chroma drop: ${beforeChroma} -> ${afterChroma}`);

    // Check locked stencil pixels AND untouched sky pixels have STRICT maxAbsDiff === 0
    let lockMaxDiff = 0, outsideMaxDiff = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 3;
        const inStencil = x >= 152 && x < 208 && y >= 27 && y < 73;
        const inSky = x < 16 || x > 224 || y < 12 || y > 148;
        if (inStencil) {
          for (let c = 0; c < 3; c++) lockMaxDiff = Math.max(lockMaxDiff, Math.abs(grad16.pixels[idx + c] - orig16.pixels[idx + c]));
        } else if (inSky) {
          for (let c = 0; c < 3; c++) outsideMaxDiff = Math.max(outsideMaxDiff, Math.abs(grad16.pixels[idx + c] - orig16.pixels[idx + c]));
        }
      }
    }
    assert.equal(lockMaxDiff, 0, 'Locked stencil region must stay bit-for-bit identical in 16-bit TIFF');
    assert.equal(outsideMaxDiff, 0, 'Untouched sky region must stay bit-for-bit identical in 16-bit TIFF');

    // Original RAW/TIFF and FINE JPEG untouched
    assert.equal(await hash(photoPath), origSha);
    assert.equal(await hash(jpgPath), jpgSha);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('v2.7 analyzeDetail ignores stale out-of-order responses and mutated region snapshots', async () => {
  const { handleRegionCommand } = await import('../studio/ui/region-editor.js');
  const origFetch = globalThis.fetch;
  const resolvers = [];
  globalThis.fetch = () => new Promise(resolve => {
    resolvers.push(payload => resolve({ ok: true, json: async () => payload }));
  });
  try {
    const toasts = [];
    let renders = 0;
    const d = {
      base: 'original', genre: 'airshow', regionDetailEngine: 'auto',
      regionRevState: { editorEpoch: 1 }, regionBinding: { baseSha256: 'a'.repeat(64) },
      regions: [{ id: 1, name: 'Plane', polygons: [box(0.1, 0.1, 0.5, 0.5)], notes: [{ type: 'adjust', text: 'x' }], params: {}, feather: 0, enabled: true, detail: { mode: 'light', denoiseMix: 40, textureProtect: 60, edgeLift: 0, overlapPolicy: 'priority', overlapOrder: 0, flatSample: null, detailSample: null } }]
    };
    const editor = { key: 'k1', id: 'p1', f: { id: 1 }, state: { genre: 'airshow' }, d, toast: m => toasts.push(m), render: () => { renders++; } };
    const helpers = {
      isCurrent: (k, fi, b, ep) => k === editor.key && fi === editor.f.id && b === d.base && ep === d.regionRevState.editorEpoch,
      commitRegions: () => {},
      repaint: () => {}
    };

    const p1 = handleRegionCommand('analyzeDetail', null, editor, helpers);
    const p2 = handleRegionCommand('analyzeDetail', null, editor, helpers);
    assert.equal(resolvers.length, 2);

    // Request 2 completes first and wins.
    resolvers[1]({ objects: [{ id: 1, marker: 'fresh' }], overlapReport: { pairs: [] } });
    await p2;
    assert.equal(d.regionDetailResult?.objects?.[0]?.marker, 'fresh');
    assert.equal(renders, 1);

    // Request 1 arrives late and must be discarded.
    resolvers[0]({ objects: [{ id: 1, marker: 'stale' }], overlapReport: { pairs: [] } });
    await p1;
    assert.equal(d.regionDetailResult?.objects?.[0]?.marker, 'fresh');
    assert.equal(renders, 1);

    // Request 3 starts, then user mutates region detail param before response arrives -> discarded.
    const p3 = handleRegionCommand('analyzeDetail', null, editor, helpers);
    d.regions[0].detail.denoiseMix = 90;
    resolvers[2]({ objects: [{ id: 1, marker: 'mutated' }], overlapReport: { pairs: [] } });
    await p3;
    assert.equal(d.regionDetailResult?.objects?.[0]?.marker, 'fresh');
    assert.equal(renders, 1);

    // Late HTTP error must NOT throw or overwrite state after target mutated.
    globalThis.fetch = () => new Promise(resolve => {
      resolvers.push(payload => resolve({ ok: false, json: async () => payload }));
    });
    const p4 = handleRegionCommand('analyzeDetail', null, editor, helpers);
    d.regions[0].detail.denoiseMix = 50;
    resolvers[3]({ error: 'stale server failure' });
    await p4;
    assert.equal(d.regionDetailResult?.objects?.[0]?.marker, 'fresh');
  } finally {
    globalThis.fetch = origFetch;
  }
});
