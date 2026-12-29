import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  REGION_TEMPLATE_SCHEMA,
  REGION_BURST_BATCH_SCHEMA,
  createRegionTemplate,
  normalizeRegionTemplate,
  pickRepresentativeFrames,
  canApplyFrameAuto,
  computeBurstSummary,
  buildBurstFrameRegions
} from '../studio/ui/region-burst.js';
import {
  BURST_MODEL_ID,
  extractAnchorFeatures,
  localizeFrameAgainstTemplate,
  planBurstReuse
} from '../studio/region-burst.js';

const W = 240;
const H = 160;

function rectPoly(x0, y0, x1, y1) {
  return [
    [Number((x0 / W).toFixed(6)), Number((y0 / H).toFixed(6))],
    [Number((x1 / W).toFixed(6)), Number((y0 / H).toFixed(6))],
    [Number((x1 / W).toFixed(6)), Number((y1 / H).toFixed(6))],
    [Number((x0 / W).toFixed(6)), Number((y1 / H).toFixed(6))]
  ];
}

function polyStats(poly) {
  let sx = 0, sy = 0, x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const [u, v] of poly) {
    sx += u; sy += v;
    if (u < x0) x0 = u;
    if (u > x1) x1 = u;
    if (v < y0) y0 = v;
    if (v > y1) y1 = v;
  }
  return { cx: sx / poly.length, cy: sy / poly.length, bw: x1 - x0, bh: y1 - y0, area: (x1 - x0) * (y1 - y0) };
}

function fillRect(buf, ch, x0, y0, x1, y1, rgb) {
  const ix0 = Math.max(0, Math.round(x0));
  const iy0 = Math.max(0, Math.round(y0));
  const ix1 = Math.min(W, Math.round(x1));
  const iy1 = Math.min(H, Math.round(y1));
  for (let y = iy0; y < iy1; y++) {
    for (let x = ix0; x < ix1; x++) {
      const p = (y * W + x) * ch;
      buf[p] = rgb[0];
      buf[p + 1] = rgb[1];
      buf[p + 2] = rgb[2];
    }
  }
}

// Render synthetic overcast grey airshow frame with optional aircraft(s), stencil lock, and occluder bar.
async function writeAirshowFrame(filePath, {
  aircrafts = [], // [{ cx, cy, scale, withLock = true }]
  bar = null,     // { x0, y0, x1, y1, rgb }
  sky = [184, 190, 198],
  planeRgb = [54, 62, 74],
  lockRgb = [244, 246, 250],
  is16Bit = false
} = {}) {
  const ch = 3;
  const maxVal = is16Bit ? 65535 : 255;
  const mul = is16Bit ? 257 : 1;
  const buf = is16Bit ? new Uint16Array(W * H * ch) : new Uint8Array(W * H * ch);

  // Mild vertical sky gradient so normal overcast frames have realistic variance.
  for (let y = 0; y < H; y++) {
    const t = (y / H) - 0.5;
    const sr = Math.max(0, Math.min(maxVal, Math.round((sky[0] + t * 20) * mul)));
    const sg = Math.max(0, Math.min(maxVal, Math.round((sky[1] + t * 18) * mul)));
    const sb = Math.max(0, Math.min(maxVal, Math.round((sky[2] + t * 14) * mul)));
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * ch;
      buf[p] = sr; buf[p + 1] = sg; buf[p + 2] = sb;
    }
  }

  const pColor = planeRgb.map(v => v * mul);
  const lColor = lockRgb.map(v => v * mul);
  for (const ac of aircrafts) {
    const s = ac.scale ?? 1;
    const hw = 40 * s;
    const hh = 15 * s;
    fillRect(buf, ch, ac.cx - hw, ac.cy - hh, ac.cx + hw, ac.cy + hh, pColor);
    // Tail fin gives realistic asymmetric fuselage
    fillRect(buf, ch, ac.cx - hw * 0.9, ac.cy - hh * 1.9, ac.cx - hw * 0.45, ac.cy - hh + 1, pColor);
    if (ac.withLock !== false) {
      fillRect(buf, ch, ac.cx - 8 * s, ac.cy - 5 * s, ac.cx + 12 * s, ac.cy + 5 * s, lColor);
    }
  }

  if (bar) {
    fillRect(buf, ch, bar.x0, bar.y0, bar.x1, bar.y1, bar.rgb.map(v => v * mul));
  }

  let pipeline = sharp(buf, { raw: { width: W, height: H, channels: ch } });
  if (is16Bit) pipeline = pipeline.toColourspace('rgb16');
  await pipeline.png().toFile(filePath);
}

async function writeForeignWarmFrame(filePath) {
  const ch = 3;
  const buf = new Uint8Array(W * H * ch);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * ch;
      buf[p] = 235;
      buf[p + 1] = 148 + Math.round((y / H) * 30);
      buf[p + 2] = 68;
    }
  }
  fillRect(buf, ch, 70, 30, 170, 145, [195, 92, 42]);
  await sharp(buf, { raw: { width: W, height: H, channels: ch } }).png().toFile(filePath);
}

async function writeEmptyUniformSky(filePath) {
  const buf = new Uint8Array(W * H * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = 186; buf[i + 1] = 192; buf[i + 2] = 198;
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toFile(filePath);
}

function makeAnchorRegions() {
  return [
    {
      id: 1,
      name: '飞机主体',
      polygons: [rectPoly(40, 50, 120, 80)],
      notes: [{ type: 'adjust', text: '客户张三的机号不要动 C:\\Users\\tony\\raw\\IMG_001.NEF' }],
      params: { shadows: 24, exposure: 10 },
      detail: {
        mode: 'light',
        denoiseMix: 35,
        textureProtect: 75,
        edgeLift: 1,
        overlapPolicy: 'priority',
        overlapOrder: 2,
        flatSample: [0.2, 0.2],
        detailSample: [0.3, 0.4]
      },
      feather: 8,
      enabled: true
    },
    {
      id: 2,
      name: '机身编号',
      polygons: [rectPoly(72, 60, 92, 70)],
      notes: [{ type: 'lock', text: '保留编号 61032' }],
      params: {},
      feather: 0,
      enabled: true
    },
    {
      id: 3,
      name: '阴天天空',
      polygons: [rectPoly(0, 0, 240, 40)],
      notes: [{ type: 'adjust', text: '微压高光' }],
      params: { highlights: -18 },
      feather: 10,
      enabled: true
    }
  ];
}

test('template privacy, strict allowlist validation, and forbidden key rejection', () => {
  const regions = makeAnchorRegions();
  const tpl = createRegionTemplate({
    id: 'airshow-overcast-v1',
    name: '航展阴天',
    genre: 'airshow',
    objects: regions
  });

  assert.equal(tpl.schema, REGION_TEMPLATE_SCHEMA);
  assert.equal(tpl.templateVersion, 1);
  assert.equal(tpl.objects.length, 3);

  const json = JSON.stringify(tpl);
  for (const forbidden of [
    'polygons', 'clickMask', 'strokes', 'flatSample', 'detailSample',
    'binding', 'baseSha256', 'sourcePath', 'photographer', 'projectId',
    'frameId', 'draftRev', 'previous', 'generativeFill', 'IMG_001.NEF', '61032', '张三'
  ]) {
    assert.ok(!json.includes(forbidden), `template leaked forbidden token: ${forbidden}`);
  }

  const plane = tpl.objects.find(o => o.id === 1);
  const lock = tpl.objects.find(o => o.id === 2);
  const sky = tpl.objects.find(o => o.id === 3);
  assert.equal(plane.role, 'subject');
  assert.deepEqual(plane.allowedParams, { exposure: 10, shadows: 24 });
  assert.deepEqual(plane.detailTemplate, {
    mode: 'light', denoiseMix: 35, textureProtect: 75, edgeLift: 1, overlapPolicy: 'priority', overlapOrder: 2
  });
  assert.equal(lock.role, 'lock');
  assert.equal(lock.locked, true);
  assert.deepEqual(lock.allowedParams, {});
  assert.equal(lock.detailTemplate, null);
  assert.equal(sky.role, 'sky');

  // Opt-in includeNoteText keeps bounded text but still strips filesystem paths & 64-hex hashes
  const withText = createRegionTemplate({
    id: 'tpl-with-text',
    name: '含备注',
    objects: [{
      ...regions[0],
      notes: [{ type: 'adjust', text: '提亮机腹 C:\\secret\\a.NEF ' + 'a'.repeat(64) }]
    }],
    includeNoteText: true
  });
  assert.ok(withText.objects[0].notes[0].text.includes('提亮机腹'));
  assert.ok(!withText.objects[0].notes[0].text.includes('secret'));
  assert.ok(!withText.objects[0].notes[0].text.includes('a'.repeat(64)));

  // Reject wrong schema, forbidden keys, generative fill, locked params/detail
  assert.throws(() => normalizeRegionTemplate({ ...tpl, schema: 'bad/1' }));
  assert.throws(() => normalizeRegionTemplate({ ...tpl, baseSha256: 'a'.repeat(64) }));
  assert.throws(() => normalizeRegionTemplate({ ...tpl, sourcePath: '/tmp/a.raw' }));
  assert.throws(() => normalizeRegionTemplate({
    ...tpl,
    objects: [{ ...plane, polygons: [[[0, 0], [1, 0], [1, 1]]] }]
  }));
  assert.throws(() => normalizeRegionTemplate({
    ...tpl,
    objects: [{ ...plane, detailTemplate: { ...plane.detailTemplate, flatSample: [0.1, 0.2] } }]
  }));
  assert.throws(() => normalizeRegionTemplate({
    ...tpl,
    objects: [{ ...plane, detailTemplate: { ...plane.detailTemplate, generativeFill: true } }]
  }));
  assert.throws(() => normalizeRegionTemplate({
    ...tpl,
    objects: [{ ...lock, allowedParams: { shadows: 10 } }]
  }));
  assert.throws(() => normalizeRegionTemplate({
    ...tpl,
    objects: [{ ...lock, detailTemplate: { mode: 'light', denoiseMix: 30, textureProtect: 70, edgeLift: 0 } }]
  }));
  assert.throws(() => normalizeRegionTemplate({ ...tpl, objects: [] }));

  // buildBurstFrameRegions enforces lock presence and resets flat/detail samples to null
  const missingLock = buildBurstFrameRegions(tpl, [{ id: 1, polygons: [rectPoly(10, 10, 80, 40)] }]);
  assert.equal(missingLock.ok, false);
  assert.equal(missingLock.lockLost, true);
  assert.deepEqual(missingLock.missingIds, [2]);

  const builtOk = buildBurstFrameRegions(tpl, [
    { id: 1, polygons: [rectPoly(100, 80, 180, 110)] },
    { id: 2, polygons: [rectPoly(132, 90, 152, 100)] },
    { id: 3, polygons: [rectPoly(0, 0, 240, 60)] }
  ]);
  assert.equal(builtOk.ok, true);
  assert.equal(builtOk.lockLost, false);
  const builtPlane = builtOk.regions.find(r => r.id === 1);
  const builtLock = builtOk.regions.find(r => r.id === 2);
  assert.equal(builtPlane.detail.flatSample, null);
  assert.equal(builtPlane.detail.detailSample, null);
  assert.deepEqual(builtLock.params, {});
  assert.equal(builtLock.detail.mode, 'off');
});

test('motion, scale, mismatch, empty, lock-lost, occlusion, and honest burst summary', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shibaraw-v28-burst-'));
  try {
    const fAnchor = path.join(dir, 'anchor.png');
    const fShift = path.join(dir, 'shift.png');
    const fSmall = path.join(dir, 'small-065.png');
    const fLarge = path.join(dir, 'large-135.png');
    const fTwin = path.join(dir, 'twin.png');
    const fForeign = path.join(dir, 'foreign.png');
    const fEmpty = path.join(dir, 'empty.png');
    const fNoLock = path.join(dir, 'nolock.png');
    const fOccluded = path.join(dir, 'occluded.png');

    await writeAirshowFrame(fAnchor, { aircrafts: [{ cx: 80, cy: 65, scale: 1 }], is16Bit: true });
    await writeAirshowFrame(fShift, { aircrafts: [{ cx: 155, cy: 105, scale: 1 }], is16Bit: true });
    await writeAirshowFrame(fSmall, { aircrafts: [{ cx: 110, cy: 75, scale: 0.65 }] });
    await writeAirshowFrame(fLarge, { aircrafts: [{ cx: 120, cy: 85, scale: 1.35 }] });
    await writeAirshowFrame(fTwin, {
      aircrafts: [
        { cx: 65, cy: 60, scale: 1 },
        { cx: 175, cy: 100, scale: 1 }
      ]
    });
    await writeForeignWarmFrame(fForeign);
    await writeEmptyUniformSky(fEmpty);
    await writeAirshowFrame(fNoLock, { aircrafts: [{ cx: 130, cy: 85, scale: 1, withLock: false }] });
    await writeAirshowFrame(fOccluded, {
      aircrafts: [{ cx: 120, cy: 80, scale: 1 }],
      bar: { x0: 68, y0: 0, x1: 110, y1: H, rgb: [16, 18, 22] }
    });

    const regions = makeAnchorRegions();
    const anchorFeatures = await extractAnchorFeatures(fAnchor, regions);
    const tpl = createRegionTemplate({
      id: 'airshow-burst-test',
      name: '航展连拍模板',
      genre: 'airshow',
      objects: regions,
      signatures: anchorFeatures
    });
    assert.ok(tpl.sceneSignature);
    assert.ok(tpl.objects.every(o => o.signature));

    // 1. Translation (移动)
    const rShift = await localizeFrameAgainstTemplate(fShift, tpl, anchorFeatures, { frameId: 'shift' });
    assert.equal(rShift.model, BURST_MODEL_ID);
    assert.equal(rShift.status, 'matched', `shift unexpected: ${JSON.stringify(rShift.reasons)} conf=${rShift.confidence}`);
    assert.equal(canApplyFrameAuto(rShift), true);
    const sPlane = polyStats(rShift.objects.find(o => o.id === 1).polygons[0]);
    const sLock = polyStats(rShift.objects.find(o => o.id === 2).polygons[0]);
    assert.ok(Math.abs(sPlane.cx - 155 / W) < 0.08, `plane cx=${sPlane.cx} expected ~${155 / W}`);
    assert.ok(Math.abs(sPlane.cy - 105 / H) < 0.08, `plane cy=${sPlane.cy} expected ~${105 / H}`);
    assert.ok(Math.abs(sLock.cx - 157 / W) < 0.06, `lock cx=${sLock.cx} expected ~${157 / W}`);
    assert.ok(Math.abs(sLock.cy - 105 / H) < 0.06, `lock cy=${sLock.cy} expected ~${105 / H}`);
    // Sky complement mask excludes shifted aircraft
    const skyObj = rShift.objects.find(o => o.id === 3);
    assert.ok(skyObj.clickMask, 'sky complement should provide clickMask');

    // 2. Scale down 0.65x & up 1.35x (缩放)
    const rSmall = await localizeFrameAgainstTemplate(fSmall, tpl, anchorFeatures, { frameId: 'small' });
    const rLarge = await localizeFrameAgainstTemplate(fLarge, tpl, anchorFeatures, { frameId: 'large' });
    assert.equal(rSmall.status, 'matched', `small unexpected: ${JSON.stringify(rSmall.reasons)} conf=${rSmall.confidence}`);
    assert.equal(rLarge.status, 'matched', `large unexpected: ${JSON.stringify(rLarge.reasons)} conf=${rLarge.confidence}`);
    const smallArea = polyStats(rSmall.objects.find(o => o.id === 1).polygons[0]).area;
    const baseArea = polyStats(rShift.objects.find(o => o.id === 1).polygons[0]).area;
    const largeArea = polyStats(rLarge.objects.find(o => o.id === 1).polygons[0]).area;
    assert.ok(smallArea < baseArea * 0.65, `expected smallArea(${smallArea}) < 0.65*baseArea(${baseArea})`);
    assert.ok(largeArea > baseArea * 1.45, `expected largeArea(${largeArea}) > 1.45*baseArea(${baseArea})`);
    const smallLockArea = polyStats(rSmall.objects.find(o => o.id === 2).polygons[0]).area;
    const largeLockArea = polyStats(rLarge.objects.find(o => o.id === 2).polygons[0]).area;
    assert.ok(largeLockArea > smallLockArea * 2.0, `lock should scale proportionally: ${smallLockArea} -> ${largeLockArea}`);

    // 3. Two similar targets (双相似目标 / 交叉)
    const rTwin = await localizeFrameAgainstTemplate(fTwin, tpl, anchorFeatures, { frameId: 'twin' });
    assert.equal(rTwin.flags.ambiguous, true);
    assert.notEqual(rTwin.status, 'matched');
    assert.equal(canApplyFrameAuto(rTwin), false);

    // 4. Foreign scene (异图混入)
    const rForeign = await localizeFrameAgainstTemplate(fForeign, tpl, anchorFeatures, { frameId: 'foreign' });
    assert.equal(rForeign.flags.sceneMismatch, true);
    assert.equal(rForeign.status, 'unmatched');
    assert.equal(canApplyFrameAuto(rForeign), false);
    assert.equal(rForeign.objects.length, 0);

    // 5. Empty frame (空画面)
    const rEmpty = await localizeFrameAgainstTemplate(fEmpty, tpl, anchorFeatures, { frameId: 'empty' });
    assert.equal(rEmpty.flags.subjectMissing, true);
    assert.equal(rEmpty.status, 'unmatched');
    assert.equal(canApplyFrameAuto(rEmpty), false);
    assert.equal(rEmpty.objects.length, 0);

    // 6. Missing lock region (锁定区丢失)
    const rNoLock = await localizeFrameAgainstTemplate(fNoLock, tpl, anchorFeatures, { frameId: 'nolock' });
    assert.equal(rNoLock.flags.lockLost, true);
    assert.equal(rNoLock.status, 'unmatched');
    assert.equal(canApplyFrameAuto(rNoLock), false);
    assert.equal(rNoLock.objects.length, 0);

    // 7. Occlusion (遮挡)
    const rOcc = await localizeFrameAgainstTemplate(fOccluded, tpl, anchorFeatures, { frameId: 'occluded' });
    assert.equal(rOcc.flags.occluded, true);
    assert.equal(rOcc.flags.lockLost, false);
    assert.equal(rOcc.status, 'review');
    assert.equal(canApplyFrameAuto(rOcc), false);

    // 7b. Crossing / overlapping distinct foreground template objects (交叉)
    const fCross = path.join(dir, 'cross.png');
    await writeAirshowFrame(fCross, {
      aircrafts: [{ cx: 110, cy: 80, scale: 1, withLock: false }]
    });
    const crossRegions = [
      { id: 1, name: '机甲A', polygons: [rectPoly(40, 50, 120, 80)], notes: [{ type: 'adjust', text: '' }], params: { shadows: 10 }, feather: 8, enabled: true },
      { id: 2, name: '机甲B', polygons: [rectPoly(40, 50, 120, 80)], notes: [{ type: 'adjust', text: '' }], params: { contrast: 5 }, feather: 8, enabled: true }
    ];
    const crossAf = await extractAnchorFeatures(fAnchor, crossRegions);
    const crossTpl = createRegionTemplate({ id: 'cross-tpl', name: '交叉模板', objects: crossRegions, signatures: crossAf });
    const rCross = await localizeFrameAgainstTemplate(fCross, crossTpl, crossAf, { frameId: 'cross' });
    assert.equal(rCross.flags.ambiguous, true);
    assert.ok(rCross.reasons.includes('crossing_detected'));
    assert.equal(rCross.status, 'review');
    assert.equal(canApplyFrameAuto(rCross), false);

    // 8. Full planBurstReuse + honest summary + representative frames
    const batch = await planBurstReuse({
      template: tpl,
      anchorFrame: { frameId: 'anchor', file: fAnchor, regions, baseSha256: 'b'.repeat(64) },
      targetFrames: [
        { frameId: 'f1', file: fShift },
        { frameId: 'f2', file: fTwin },
        { frameId: 'f3', file: fSmall },
        { frameId: 'f4', file: fForeign },
        { frameId: 'f5', file: fEmpty },
        { frameId: 'f6', file: fNoLock },
        { frameId: 'f7', file: fOccluded },
        { frameId: 'f8', file: fLarge },
        { frameId: 'f9', file: fShift, userSkipped: true }
      ]
    });
    assert.equal(batch.schema, REGION_BURST_BATCH_SCHEMA);
    assert.equal(batch.pilotConfirmed, false);
    assert.deepEqual(batch.representativeFrameIds, ['f1', 'f3', 'f8']);
    assert.equal(batch.summary.total, 9);
    assert.equal(batch.summary.matched, 3); // f1, f3, f8 (f9 is skipped!)
    assert.equal(batch.summary.skipped, 1);
    assert.equal(batch.summary.unmatched, 3); // f4, f5, f6
    assert.equal(batch.summary.review, 2); // f2, f7
    assert.equal(batch.summary.applied, 0);
    assert.equal(batch.summary.matchRate, 33.3);
    assert.ok(batch.summary.avgFrameMs >= 0);

    // Verify skipped / unmatched / failed are NEVER counted as applied or in matchRate numerator
    const fakeSummary = computeBurstSummary({
      frames: [
        { frameId: 'a', status: 'matched', applied: true, elapsedMs: 12.24 },
        { frameId: 'b', status: 'matched', applied: true, userSkipped: true, elapsedMs: 10 },
        { frameId: 'c', status: 'matched', applied: true, applyError: 'boom', elapsedMs: 20 },
        { frameId: 'd', status: 'unmatched', applied: true, elapsedMs: 8 },
        { frameId: 'e', status: 'review', applied: false, corrected: true, elapsedMs: 14.5 }
      ]
    });
    assert.equal(fakeSummary.total, 5);
    assert.equal(fakeSummary.matched, 1);
    assert.equal(fakeSummary.applied, 1);
    assert.equal(fakeSummary.skipped, 1);
    assert.equal(fakeSummary.failed, 1);
    assert.equal(fakeSummary.unmatched, 1);
    assert.equal(fakeSummary.review, 1);
    assert.equal(fakeSummary.corrected, 1);
    assert.equal(fakeSummary.matchRate, 20);
    assert.equal(fakeSummary.avgFrameMs, 12.9);

    // pickRepresentativeFrames fallback when fewer than 3 matched frames exist
    const repFallback = pickRepresentativeFrames([
      { frameId: 'u1', status: 'unmatched' },
      { frameId: 'm1', status: 'matched' },
      { frameId: 'r1', status: 'review' },
      { frameId: 'r2', status: 'review' }
    ], 3);
    assert.deepEqual(repFallback, ['m1', 'r1', 'r2']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
