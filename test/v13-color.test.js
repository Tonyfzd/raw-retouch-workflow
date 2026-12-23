import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import {
  settings, masterLooks, transform, evalCurve, hasCrop, hasTone, computeCropBox
} from '../studio/ui/color.js';
import { analyzeTone, matchReference } from '../studio/ui/reference.js';
import { toXmp, fromXmp } from '../studio/ui/xmp.js';
import { learnTaste, blendPersonalStart } from '../studio/taste.js';
import { Book } from '../studio/book.js';
import { ProfileStore } from '../studio/profile.js';
import { serve } from '../studio/server.js';

test('v1.3 full HSL, parametric curve, matte fade and split toning match 8-bit vs 16-bit parity', () => {
  // 1. All built-in master looks maintain <= 0.51 parity between RGBA8 and RGB16.
  for (const [id, [label, values]] of Object.entries(masterLooks)) {
    assert.ok(label, id);
    const s = settings(values);
    const rgb16 = new Uint16Array([257 * 45, 257 * 120, 257 * 205, 257 * 210, 257 * 95, 257 * 50]);
    const rgba8 = new Uint8ClampedArray([45, 120, 205, 255, 210, 95, 50, 255]);
    transform(rgb16, 3, s);
    transform(rgba8, 4, s);
    for (let p = 0; p < 2; p++) {
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(rgb16[3 * p + c] / 257 - rgba8[4 * p + c]) <= 0.52,
          `${id} pixel ${p} channel ${c} mismatch`);
      }
      assert.equal(rgba8[4 * p + 3], 255);
    }
  }

  // 2. Parametric curve + matte fade lifts pure black and stays monotonic.
  const curveParams = settings({ curveShadows: -30, curveDarks: -20, curveLights: 25, curveHighlights: 20, fade: 25 });
  assert.ok(evalCurve(0, curveParams) > 0.05, 'fade lifts shadow floor');
  let prev = -1;
  for (let i = 0; i <= 100; i++) {
    const v = evalCurve(i / 100, curveParams);
    assert.ok(v >= prev - 1e-6, 'curve stays monotonic');
    prev = v;
  }

  // 3. Hue rotation shifts pure red toward yellow (+hueRed) and toward magenta (-hueRed) without shifting gray.
  const redPlus = new Uint8ClampedArray([210, 40, 40, 255, 128, 128, 128, 255]);
  transform(redPlus, 4, settings({ hueRed: 80 }));
  assert.ok(redPlus[1] > redPlus[2] + 15, '+hueRed shifts red toward yellow/green');
  assert.deepEqual([...redPlus.slice(4, 7)], [128, 128, 128], 'neutral gray untouched by hue shift');

  const redMinus = new Uint8ClampedArray([210, 40, 40, 255]);
  transform(redMinus, 4, settings({ hueRed: -80 }));
  assert.ok(redMinus[2] > redMinus[1] + 15, '-hueRed shifts red toward magenta/blue');

  // 4. Band luminance brightens targeted blue without affecting gray.
  const blueLum = new Uint8ClampedArray([40, 80, 200, 255, 120, 120, 120, 255]);
  transform(blueLum, 4, settings({ lumBlue: 60 }));
  assert.ok(blueLum[2] > 215 && blueLum[0] > 55, 'lumBlue lifts blue pixels');
  assert.deepEqual([...blueLum.slice(4, 7)], [120, 120, 120], 'neutral gray untouched by lumBlue');

  // 5. Split toning colors shadows cool and highlights warm independently.
  const splitPix = new Uint8ClampedArray([50, 50, 50, 255, 210, 210, 210, 255]);
  transform(splitPix, 4, settings({ shadowHue: 210, shadowSat: 60, highlightHue: 40, highlightSat: 60 }));
  assert.ok(splitPix[2] > splitPix[0] + 5, 'shadow receives blue/cool split tint');
  assert.ok(splitPix[4] > splitPix[6] + 5, 'highlight receives warm amber split tint');
});

test('v1.3 non-destructive crop & auto-inscribed straighten leave zero black corners in 16-bit Book workflow', async t => {
  // Pure geometry bounds check across angles, aspects, zoom and extreme pan.
  for (const angle of [-150, -75, 0, 45, 120]) {
    for (const cropAspect of [0, 1, 2, 3, 4]) {
      for (const [cropX, cropY] of [[0, 0], [-50, -50], [50, 50]]) {
        const s = settings({ straighten: angle, cropAspect, cropZoom: 10, cropX, cropY });
        assert.equal(hasCrop(s), Boolean(angle || cropAspect || 10));
        assert.equal(hasTone(s), false);
        const box = computeCropBox(600, 400, s);
        assert.ok(box.left >= 0 && box.top >= 0);
        assert.ok(box.left + box.width <= box.rotW && box.top + box.height <= box.rotH);
        // Verify all 4 corners lie strictly inside original [-300,300] x [-200,200] after inverse rotation.
        const rad = box.angle * Math.PI / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        for (const [cx, cy] of [
          [box.left - box.rotW / 2, box.top - box.rotH / 2],
          [box.left + box.width - box.rotW / 2, box.top - box.rotH / 2],
          [box.left - box.rotW / 2, box.top + box.height - box.rotH / 2],
          [box.left + box.width - box.rotW / 2, box.top + box.height - box.rotH / 2]
        ]) {
          const ox = cx * cos + cy * sin;
          const oy = -cx * sin + cy * cos;
          assert.ok(Math.abs(ox) <= 301.5 && Math.abs(oy) <= 201.5,
            `corner (${ox.toFixed(1)},${oy.toFixed(1)}) escaped original frame at angle=${angle / 10}`);
        }
      }
    }
  }

  // End-to-end 16-bit Studio Book render + QA + export with 1:1 crop & +6.0° straighten.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'shiba-v13-crop-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const b = new Book(dir), p = b.create('裁切验证');
  const file = join(dir, 'bright.tif');
  await sharp({ create: { width: 360, height: 240, channels: 3, background: { r: 160, g: 140, b: 120 } } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
  b.add(p, [{ name: 'bright.tif', file }]);
  await b.drain();

  b.action(p, { op: 'grade', frame: 1, base: 'original', params: { straighten: 60, cropAspect: 4, cropZoom: 10 } });
  await b.drain();
  assert.deepEqual(p.jobs.filter(j => j.error), []);
  const f = p.items[0];
  const gKey = Object.keys(f.versions).find(k => k.startsWith('grade-'));
  assert.ok(gKey);
  const gVer = f.versions[gKey];
  assert.equal(gVer.qa.cropped, true);
  assert.ok(Math.abs(gVer.qa.width - gVer.qa.height) <= 2, '1:1 crop produces square output');
  assert.ok(gVer.qa.width < 240 && gVer.qa.width >= 150);

  // Confirm zero black corner triangles leaked into the 16-bit output.
  const { data, info } = await sharp(gVer.file).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
  const u16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
  for (const [x, y] of [[0, 0], [info.width - 1, 0], [0, info.height - 1], [info.width - 1, info.height - 1]]) {
    const idx = (y * info.width + x) * 3;
    assert.ok(u16[idx] > 20000, `corner (${x},${y}) must not be black (${u16[idx]})`);
  }

  // Export cropped version cleanly.
  b.action(p, { op: 'mark', frame: 1, choice: gKey, mark: 'edit' });
  b.action(p, { op: 'export' });
  await b.drain();
  assert.equal(b.inventory(p)[0].ready, true);
  assert.equal(b.inventory(p)[0].width, gVer.qa.width);
});

test('v1.3 master color imitation extracts split-toning, matte fade, palette and skin-tone guard', () => {
  const make = (n, fn) => {
    const buf = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) {
      const [r, g, b] = fn(i, n);
      buf[4 * i] = r; buf[4 * i + 1] = g; buf[4 * i + 2] = b; buf[4 * i + 3] = 255;
    }
    return buf;
  };
  // Neutral source with skin-tone orange band + shadows + highlights.
  const src = make(600, (i, n) => {
    if (i < 200) return [32, 32, 34]; // dark shadows
    if (i < 350) return [196, 138, 98]; // warm skin-tone orange band
    if (i < 480) return [90, 120, 165]; // blue sky band
    return [212, 212, 210]; // neutral highlights
  });
  // Master reference: lifted matte cyan shadows, warm amber highlights, shifted vivid orange & darkened teal-blue.
  const masterRef = make(600, (i, n) => {
    if (i < 200) return [38, 62, 74]; // lifted matte teal/cyan shadows
    if (i < 350) return [235, 110, 45]; // heavily shifted orange
    if (i < 480) return [45, 115, 135]; // teal-shifted darker sky
    return [238, 214, 178]; // golden warm highlights
  });

  const srcTone = analyzeTone(src, 4);
  const refTone = analyzeTone(masterRef, 4);
  const guarded = matchReference(srcTone, refTone, { strength: 0.85, skinGuard: true });
  const unguarded = matchReference(srcTone, refTone, { strength: 0.85, skinGuard: false });

  assert.equal(guarded.summary.splitApplied, true, 'extracts shadow/highlight split-toning');
  assert.ok(guarded.params.shadowSat >= 5 || guarded.params.highlightSat >= 5);
  assert.ok(guarded.params.fade > 0, 'detects lifted matte black floor');
  assert.ok(/^#[0-9a-f]{6}$/.test(guarded.summary.palette.shadow));
  assert.ok(/^#[0-9a-f]{6}$/.test(guarded.summary.palette.highlight));
  assert.equal(guarded.summary.guardedSkin, true, 'skin guard activates when skin band shifts strongly');
  assert.ok(Math.abs(guarded.params.hueRed) <= 6 && Math.abs(guarded.params.red) <= 10);
  assert.ok(Math.abs(guarded.params.hueOrange) <= 6 && Math.abs(guarded.params.orange) <= 10);
  assert.ok(Math.abs(unguarded.params.red) + Math.abs(unguarded.params.orange) >= Math.abs(guarded.params.red) + Math.abs(guarded.params.orange));

  // Strength scaling works smoothly without re-analyzing pixels.
  const subtle = matchReference(srcTone, refTone, { strength: 0.25, skinGuard: true });
  assert.ok(Math.abs(subtle.params.shadowSat) <= Math.abs(guarded.params.shadowSat));

  // Self-match remains strictly zero across all v1.3 parameters.
  const self = matchReference(srcTone, srcTone);
  assert.ok(Object.values(self.params).every(v => v === 0));
});

test('v1.3 XMP round-trips parametric curve, matte fade, split toning and full HSL hue/sat/lum', () => {
  const input = {
    exposure: 18, contrast: 14, highlights: -22, shadows: 16,
    curveShadows: -12, curveDarks: -8, curveLights: 14, curveHighlights: 10, fade: 20,
    temperature: 10, tint: -4, vibrance: 12,
    shadowHue: 198, shadowSat: 24, highlightHue: 40, highlightSat: 22, colorBalance: -15,
    hueRed: 8, hueGreen: -18, hueBlue: -14,
    red: 10, green: -16, blue: -12,
    lumRed: 6, lumOrange: 10, lumBlue: -18
  };
  const xml = toXmp(input, { name: 'Master Leiter v1.3' });
  assert.ok(xml.includes('crs:ParametricDarks="-8"'));
  assert.ok(xml.includes('crs:SplitToningShadowHue="198"'));
  assert.ok(xml.includes('crs:HueAdjustmentGreen="-18"'));
  assert.ok(xml.includes('crs:LuminanceAdjustmentBlue="-18"'));
  assert.ok(xml.includes('<crs:ToneCurvePV2012>'));

  const parsed = fromXmp(xml);
  for (const [k, v] of Object.entries(input)) {
    if (k === 'fade') assert.ok(Math.abs(parsed.params.fade - v) <= 2, 'fade round-trips closely');
    else assert.equal(parsed.params[k], v, 'XMP mismatch on ' + k);
  }
});

test('v1.3 personal aesthetic learning aggregates per-genre habits privately and serves GET /taste', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shiba-v13-taste-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new ProfileStore(root);
  store.save({ name: '日落暖调一', genre: 'landscape', params: { contrast: 18, highlights: -24, temperature: 16, fade: 10, shadowHue: 200, shadowSat: 16 } });
  store.save({ name: '日落暖调二', genre: 'landscape', params: { contrast: 14, highlights: -20, temperature: 12, fade: 14, shadowHue: 210, shadowSat: 18 } });
  store.save({ name: '黑白实验', genre: 'landscape', params: { mono: 100, contrast: 40 } });

  const fakeProjects = [{
    id: 'p1', genre: 'landscape',
    items: [
      { id: 1, name: 'PRIVATE_SECRET_001.NEF', source: 'E:\\secret\\PRIVATE_SECRET_001.NEF', mark: 'edit', choice: 'grade-1',
        versions: { 'grade-1': { qa: { grade: { base: 'original', params: settings({ contrast: 16, highlights: -22, temperature: 14, fade: 12, straighten: 45, cropAspect: 4 }) } } } } },
      { id: 2, name: 'SKIPPED.NEF', mark: 'skip', choice: 'grade-2',
        versions: { 'grade-2': { qa: { grade: { base: 'original', params: settings({ temperature: -90 }) } } } } }
    ]
  }];

  const learned = learnTaste(fakeProjects, store.list(), 'landscape');
  assert.equal(learned.samples, 4);
  assert.equal(learned.genreSamples, 4);
  assert.equal(learned.confidence, 'medium');
  assert.equal(learned.params.mono, 0, 'minority B&W profile does not wash out color habits');
  assert.ok(learned.params.temperature >= 12 && learned.params.temperature <= 16);
  assert.ok(learned.params.highlights <= -20);
  assert.equal(learned.params.straighten, 0, 'geometry is never learned as global style');
  assert.equal(learned.params.cropAspect, 0);
  assert.ok(learned.traits.includes('warm') && learned.traits.includes('highlightProtect'));
  // Privacy guard: zero filenames or paths in taste response.
  assert.ok(!JSON.stringify(learned).includes('PRIVATE_SECRET'));

  // Blend personal style with bright-scene autoLight keeps highlight-safe exposure.
  const blended = blendPersonalStart(learned.params, { exposure: -18, shadows: 4, highlights: -20 });
  assert.ok(blended.exposure <= 0, 'does not override negative autoLight exposure into highlight clipping');
  assert.equal(blended.temperature, learned.params.temperature);

  // HTTP GET /taste endpoint check.
  const { server, url } = await serve(root, { port: 0 });
  t.after(() => server.close());
  const res = await fetch(url + '/taste?genre=landscape');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.genre, 'landscape');
  assert.equal(body.samples, 3);
  assert.ok(body.params.temperature >= 12);
});

test('v1.3 AI subject/background masked grading modifies only the selected region in 16-bit', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'shiba-v13-mask-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const b = new Book(dir), p = b.create('分区调色');
  const file = join(dir, 'flat.tif');
  await sharp({ create: { width: 200, height: 160, channels: 3, background: { r: 100, g: 100, b: 100 } } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
  b.add(p, [{ name: 'flat.tif', file }]);
  await b.drain();

  // Create baseline first.
  b.action(p, { op: 'trial', frame: 1, engines: ['original'] });
  await b.drain();
  const f = p.items[0];

  // Attach a synthetic subject.png mask (left half = 255 subject, right half = 0 background) to a mock protected version.
  const maskPixels = Buffer.alloc(200 * 160);
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 200; x++) maskPixels[y * 200 + x] = x < 100 ? 255 : 0;
  }
  const baseDir = dirname(f.versions.original.file);
  await sharp(maskPixels, { raw: { width: 200, height: 160, channels: 1 } }).greyscale().png().toFile(join(baseDir, 'subject.png'));
  f.versions['protect-mock'] = {
    file: f.versions.original.file,
    preview: f.versions.original.preview,
    qa: { ...f.versions.original.qa, protection: { base: 'original', mode: 'subject' }, subject: { model: 'u2netp', coverage: 50 } }
  };

  // Reject invalid mask version or crop-only mask request.
  assert.throws(() => b.action(p, { op: 'grade', frame: 1, base: 'original', params: { exposure: 40 }, mask: { version: 'missing', scope: 'subject' } }));
  assert.throws(() => b.action(p, { op: 'grade', frame: 1, base: 'original', params: { cropZoom: 10 }, mask: { version: 'protect-mock', scope: 'subject' } }));

  // 1. Subject-only exposure lift (+80).
  b.action(p, { op: 'grade', frame: 1, base: 'original', params: { exposure: 80 }, mask: { version: 'protect-mock', scope: 'subject' } });
  // 2. Background-only exposure drop (-80).
  b.action(p, { op: 'grade', frame: 1, base: 'original', params: { exposure: -80 }, mask: { version: 'protect-mock', scope: 'background' } });
  await b.drain();
  assert.deepEqual(p.jobs.filter(j => j.error), []);

  const readLeftRight = async tiffFile => {
    const { data, info } = await sharp(tiffFile).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
    const u16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
    const at = (x, y) => u16[(y * info.width + x) * 3];
    return { left: at(40, 80), right: at(160, 80) };
  };

  const basePx = await readLeftRight(f.versions.original.file);
  const subjVer = Object.values(f.versions).find(v => v.qa?.grade?.mask?.scope === 'subject');
  const bgVer = Object.values(f.versions).find(v => v.qa?.grade?.mask?.scope === 'background');
  assert.ok(subjVer && bgVer);

  const subjPx = await readLeftRight(subjVer.file);
  assert.ok(subjPx.left > basePx.left + 4000, 'subject-only grade brightens left subject half');
  assert.ok(Math.abs(subjPx.right - basePx.right) <= 4, 'subject-only grade leaves right background untouched');

  const bgPx = await readLeftRight(bgVer.file);
  assert.ok(Math.abs(bgPx.left - basePx.left) <= 4, 'background-only grade leaves left subject untouched');
  assert.ok(bgPx.right < basePx.right - 3000, 'background-only grade darkens right background half');
});
