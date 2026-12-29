import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  REGION_SCHEMA, REGION_DEMO_SCHEMA, normalizeRegionList, exportRegionNotes,
  parseRegionNotes, applyRegionEdits, effectiveRegionParams, hasActiveRegionEdits
} from '../studio/ui/regions.js';
import { settings } from '../studio/ui/color.js';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';
import { planLightroomSync } from '../studio/sidecar.js';
import { readSrgb16Raw } from '../src/icc16.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

async function makeSyntheticScene(file, w = 240, h = 160) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Sky top half, lake bottom half, warm red boat left-bottom, bright sun top-right
      let r = 80, g = 105, b = 128;
      if (y >= h * 0.55) { r = 42; g = 74; b = 88; }
      if (x >= w * 0.15 && x < w * 0.45 && y >= h * 0.62 && y < h * 0.85) { r = 152; g = 62; b = 48; }
      if (Math.hypot(x - w * 0.78, y - h * 0.25) < 18) { r = 248; g = 236; b = 196; }
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile('srgb').png().toFile(file);
}

test('v2.4 Beta schema validation, demo JSON compatibility, and privacy boundaries', () => {
  // Compatible with offline prototype shibaraw-region-notes-demo/1
  const demoDoc = {
    schema: REGION_DEMO_SCHEMA,
    coordinates: 'upright-image-normalized',
    dimensions: [960, 640],
    objects: [
      {
        id: 1,
        name: '红色小舟',
        polygons: [box(0.2, 0.6, 0.5, 0.85)],
        notes: [
          { type: 'adjust', text: '提亮船身阴影，红色保持自然。' },
          { type: 'preserve', text: '保留船沿纹理。' }
        ]
      },
      {
        id: 2,
        name: '两岸树林',
        polygons: [box(0, 0.4, 0.3, 0.6), box(0.7, 0.4, 1, 0.6)],
        notes: [{ type: 'adjust', text: '轻提暗部层次。' }]
      },
      {
        id: 3,
        name: '太阳',
        polygons: [box(0.65, 0.1, 0.85, 0.35)],
        notes: [{ type: 'lock', text: '锁定高光与轮廓。' }]
      }
    ]
  };
  const parsed = parseRegionNotes(demoDoc);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].polygons.length, 2);
  assert.deepEqual(parsed[0].params, {});

  const exported = exportRegionNotes(parsed, [960, 640]);
  assert.equal(exported.schema, REGION_SCHEMA);
  assert.equal(exported.coordinates, 'upright-image-normalized');
  const rawJson = JSON.stringify(exported);
  assert.ok(!rawJson.includes('source') && !rawJson.includes('file'));

  // Rejects geometry keys in local regions
  assert.throws(() => normalizeRegionList([{
    id: 1, name: 'Bad', polygons: [box(0.1, 0.1, 0.5, 0.5)],
    notes: [{ type: 'adjust', text: 'test' }],
    params: { straighten: 25 }
  }]), /Local regions cannot crop/);

  // Rejects duplicate ids and out-of-bounds coordinates
  assert.throws(() => normalizeRegionList([
    { id: 1, name: 'A', polygons: [box(0, 0, 0.5, 0.5)], notes: [{ type: 'adjust', text: '' }] },
    { id: 1, name: 'B', polygons: [box(0.5, 0.5, 1, 1)], notes: [{ type: 'adjust', text: '' }] }
  ]), /Duplicate region id/);
  assert.throws(() => normalizeRegionList([
    { id: 1, name: 'OOB', polygons: [[[0, 0], [1.2, 0], [0.5, 0.5]]], notes: [{ type: 'adjust', text: '' }] }
  ]), /out of bounds/);

  // Preserve note caps extreme parameters cleanly
  const clamped = effectiveRegionParams({
    id: 1, name: 'Preserve', polygons: [box(0.1, 0.1, 0.4, 0.4)],
    notes: [{ type: 'adjust', text: 'lift' }, { type: 'preserve', text: 'keep detail' }],
    params: { exposure: 160, contrast: 90, saturation: 95 },
    enabled: true
  });
  assert.equal(clamped.exposure, 70);
  assert.equal(clamped.contrast, 40);
  assert.equal(clamped.saturation, 45);
  assert.equal(hasActiveRegionEdits([{
    id: 1, name: 'Check', polygons: [box(0.1, 0.1, 0.4, 0.4)],
    notes: [{ type: 'check', text: 'inspect only' }],
    params: { exposure: 50 }, enabled: true
  }]), false);
});

test('v2.4 Beta 8-bit & 16-bit compositing guarantees 0-bit drift in locked regions and outside masks', () => {
  const w = 120, h = 80;
  const base8 = new Uint8ClampedArray(w * h * 4);
  const base16 = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r = 90 + (x % 40), g = 100 + (y % 30), b = 110;
      base8[p * 4] = r; base8[p * 4 + 1] = g; base8[p * 4 + 2] = b; base8[p * 4 + 3] = 255;
      base16[p * 3] = Math.round(r * 257); base16[p * 3 + 1] = Math.round(g * 257); base16[p * 3 + 2] = Math.round(b * 257);
    }
  }

  const objects = [
    {
      id: 1, name: 'Bright Left',
      polygons: [box(0.05, 0.1, 0.65, 0.9)],
      notes: [{ type: 'adjust', text: '提亮左侧' }],
      params: { exposure: 65, shadows: 20 },
      feather: 6
    },
    {
      id: 2, name: 'Locked Core (Overlaps Object 1)',
      polygons: [box(0.25, 0.3, 0.55, 0.7)],
      notes: [{ type: 'lock', text: '锁定核心不改' }],
      params: { exposure: 120 }, // Must be ignored because lock wins!
      feather: 0
    },
    {
      id: 3, name: 'Inspect Corner',
      polygons: [box(0.75, 0.1, 0.95, 0.4)],
      notes: [{ type: 'check', text: '只检查角落亮度' }],
      params: { exposure: 80 }, // Must be ignored for check-only!
      feather: 0
    }
  ];

  const px8 = new Uint8ClampedArray(base8);
  const px16 = new Uint16Array(base16);
  // Apply WITH global exposure +40 as well to verify lock overrides even global edits!
  const globalParams = settings({ exposure: 40 });
  const sum8 = applyRegionEdits(px8, w, h, 4, objects, globalParams);
  const sum16 = applyRegionEdits(px16, w, h, 3, objects, globalParams);

  assert.equal(sum16.lockedCount, 1);
  assert.equal(sum16.adjustedCount, 1);
  assert.equal(sum16.checkCount, 1);
  assert.equal(sum16.checkStats.length, 1);
  assert.ok(sum16.checkStats[0].meanLuma > 0);

  // Verify EVERY pixel strictly inside locked box [0.25..0.55, 0.3..0.7] has EXACT 0 diff!
  let lockMaxDiff8 = 0, lockMaxDiff16 = 0, lockChecked = 0;
  let adjustedMoved = 0;
  let paritySum = 0, parityCount = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const p = y * w + x;
      if (u > 0.27 && u < 0.53 && v > 0.32 && v < 0.68) {
        lockChecked++;
        for (let c = 0; c < 3; c++) {
          lockMaxDiff8 = Math.max(lockMaxDiff8, Math.abs(px8[p * 4 + c] - base8[p * 4 + c]));
          lockMaxDiff16 = Math.max(lockMaxDiff16, Math.abs(px16[p * 3 + c] - base16[p * 3 + c]));
        }
      }
      if (u > 0.08 && u < 0.22 && v > 0.2 && v < 0.8) {
        if (px16[p * 3] > base16[p * 3] + 2000) adjustedMoved++;
      }
      for (let c = 0; c < 3; c++) {
        paritySum += Math.abs(px8[p * 4 + c] - px16[p * 3 + c] / 257);
        parityCount++;
      }
    }
  }
  assert.ok(lockChecked > 500);
  assert.equal(lockMaxDiff8, 0, '8-bit locked region must be bit-for-bit identical');
  assert.equal(lockMaxDiff16, 0, '16-bit locked region must be bit-for-bit identical');
  assert.ok(adjustedMoved > 300, 'Adjusted region outside lock must visibly brighten');
  const mae = paritySum / parityCount;
  assert.ok(mae < 1.0, `8-bit vs 16-bit parity MAE should be < 1.0, got ${mae}`);
});

test('v2.4 Beta end-to-end 16-bit TIFF render, persistence, withdraw, and XMP sidecar safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v24-'));
  try {
    const photo = join(dir, 'lake.png');
    await makeSyntheticScene(photo, 240, 160);
    const origSha = await hash(photo);

    const studioRoot = join(dir, 'studio');
    const book = new Book(studioRoot);
    const proj = book.create('Regions V24');
    book.add(proj, [{ file: photo, name: 'lake.png' }]);
    await book.drain();

    const frame = proj.items[0];
    book.action(proj, { op: 'mark', frame: frame.id, mark: 'edit' });

    const objects = [
      {
        id: 1, name: '红色小舟',
        polygons: [box(0.15, 0.62, 0.45, 0.85)],
        notes: [
          { type: 'adjust', text: '提亮船身阴影' },
          { type: 'preserve', text: '保留船沿细节' }
        ],
        params: { exposure: 45, shadows: 25 },
        feather: 4
      },
      {
        id: 2, name: '太阳高光',
        polygons: [box(0.7, 0.12, 0.86, 0.38)],
        notes: [{ type: 'lock', text: '锁定太阳不改' }],
        params: {},
        feather: 0
      },
      {
        id: 3, name: '水面检查',
        polygons: [box(0.55, 0.65, 0.85, 0.88)],
        notes: [{ type: 'check', text: '只检查水面亮度' }],
        params: {},
        feather: 0
      }
    ];

    // 1. Save annotations persistently (independent of choice/mark)
    book.action(proj, { op: 'saveRegions', frame: frame.id, objects });
    assert.equal(frame.choice, 'original');
    assert.equal(frame.regions.objects.length, 3);

    // Reload Book from disk to verify persistence
    const reloaded = new Book(studioRoot);
    const rp = reloaded.project(proj.id);
    const rf = rp.items[0];
    assert.equal(rf.regions.objects.length, 3);
    assert.equal(rf.regions.objects[0].name, '红色小舟');

    // 2. Reject regions in gradeBatch (v2.7 boundary)
    assert.throws(() => reloaded.action(rp, {
      op: 'gradeBatch', frame: rf.id, base: 'original', params: settings(), regions: objects
    }), /per-frame only/);

    // 3. Render 16-bit local master with zero global params (local-only edit!)
    reloaded.action(rp, {
      op: 'grade', frame: rf.id, base: 'original', params: settings(), regions: objects
    });
    await reloaded.drain();

    const gradeKey = Object.keys(rf.versions).find(k => k.startsWith('grade-'));
    assert.ok(gradeKey, 'Should generate a local region grade version');
    const gradeVer = rf.versions[gradeKey];
    assert.equal(gradeVer.qa.grade.regionSummary.adjustedCount, 1);
    assert.equal(gradeVer.qa.grade.regionSummary.lockedCount, 1);
    assert.equal(gradeVer.qa.grade.regionSummary.checkCount, 1);

    // Verify 16-bit RGB TIFF metadata & ICC profile
    const meta = await sharp(gradeVer.file).metadata();
    assert.equal(meta.depth, 'ushort');
    assert.equal(meta.channels, 3);
    assert.equal(meta.width, 240);
    assert.equal(meta.height, 160);
    assert.ok(meta.icc?.length > 0, '16-bit local master must retain ICC profile');

    // Compare 16-bit pixels against original 16-bit TIFF
    const origRaw = await readSrgb16Raw(rf.versions.original.file);
    const gradRaw = await readSrgb16Raw(gradeVer.file);
    let boatDelta = 0, boatCnt = 0, lockMaxDiff = 0, lockCnt = 0;
    for (let y = 0; y < 160; y++) {
      const v = (y + 0.5) / 160;
      for (let x = 0; x < 240; x++) {
        const u = (x + 0.5) / 240;
        const idx = (y * 240 + x) * 3;
        if (u > 0.2 && u < 0.4 && v > 0.67 && v < 0.8) {
          boatDelta += (gradRaw.pixels[idx] - origRaw.pixels[idx]);
          boatCnt++;
        }
        if (u > 0.72 && u < 0.84 && v > 0.14 && v < 0.36) {
          lockCnt++;
          for (let c = 0; c < 3; c++) {
            lockMaxDiff = Math.max(lockMaxDiff, Math.abs(gradRaw.pixels[idx + c] - origRaw.pixels[idx + c]));
          }
        }
      }
    }
    assert.ok(boatCnt > 200 && boatDelta / boatCnt > 3500, 'Boat region should brighten in 16-bit output');
    assert.ok(lockCnt > 200 && lockMaxDiff === 0, 'Locked sun region must remain bit-for-bit identical in 16-bit TIFF');

    // 4. Sidecar safety: local regions must NOT be miswritten as global XMP params
    reloaded.action(rp, { op: 'mark', frame: rf.id, mark: 'edit', choice: gradeKey });
    const scPlan = await planLightroomSync(rp, { computeHash: true, mark: 'edit' });
    assert.equal(scPlan.items.length, 1);
    assert.equal(scPlan.items[0].hasGrade, false);
    assert.equal(scPlan.items[0].localGradeScope, 'regions');
    assert.equal(scPlan.items[0].localRegionCount, 3);

    // 5. Withdraw annotations cleanly while keeping previous backup and non-destructive version reversible
    reloaded.action(rp, { op: 'clearRegions', frame: rf.id });
    assert.equal(rf.regions.objects.length, 0);
    assert.equal(rf.regions.previous.objects.length, 3);
    reloaded.action(rp, { op: 'mark', frame: rf.id, choice: 'original' });
    assert.equal(rf.choice, 'original');

    const reloaded2 = new Book(studioRoot);
    assert.equal(reloaded2.project(proj.id).items[0].regions.objects.length, 0);
    assert.equal(reloaded2.project(proj.id).items[0].regions.previous.objects.length, 3);
    assert.equal(await hash(photo), origSha, 'Original photo must never be touched');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
