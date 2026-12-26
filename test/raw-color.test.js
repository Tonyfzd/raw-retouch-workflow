import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { buildMonotoneLut, fitCameraLook, matchCameraLook } from '../src/raw-color.js';
import { checkDngContainer, describeNikonCompression, sameFrameMeta, sameSensorDims } from '../src/raw-bridge.js';
import { readSrgb16Raw, writeSrgb16Tiff } from '../src/icc16.js';
import { renderJpeg } from '../studio/frame.js';
import { inspectPatch } from '../studio/vision.js';
import { run } from '../cli.js';
import { dng } from './fixtures/dng.js';

function makePatchImage(width, height, transformFn) {
  const buf = new Uint16Array(width * height * 3);
  // 4x3 grid of smooth color & neutral grayscale patches (avoiding pure-black/white clip)
  const patches = [
    [0.10, 0.10, 0.10], [0.28, 0.28, 0.28], [0.52, 0.52, 0.52], [0.78, 0.78, 0.78],
    [0.65, 0.22, 0.20], [0.22, 0.58, 0.28], [0.20, 0.35, 0.72], [0.76, 0.68, 0.22],
    [0.58, 0.28, 0.56], [0.24, 0.62, 0.64], [0.72, 0.48, 0.36], [0.38, 0.46, 0.26]
  ];
  for (let y = 0; y < height; y++) {
    const py = Math.min(2, Math.floor((y / height) * 3));
    for (let x = 0; x < width; x++) {
      const px = Math.min(3, Math.floor((x / width) * 4));
      const base = patches[py * 4 + px];
      const [r, g, b] = transformFn(base[0], base[1], base[2], x, y);
      const o = (y * width + x) * 3;
      buf[o] = Math.max(0, Math.min(65535, Math.round(r * 65535)));
      buf[o + 1] = Math.max(0, Math.min(65535, Math.round(g * 65535)));
      buf[o + 2] = Math.max(0, Math.min(65535, Math.round(b * 65535)));
    }
  }
  return buf;
}

test('buildMonotoneLut produces strictly non-decreasing 16-bit curves', () => {
  const lut = buildMonotoneLut([0.1, 0.3, 0.5, 0.7, 0.9], [0.18, 0.45, 0.65, 0.82, 0.94]);
  assert.equal(lut.length, 65536);
  assert.equal(lut[0], 0);
  assert.equal(lut[65535], 65535);
  for (let i = 1; i < 65536; i++) {
    assert.ok(lut[i] >= lut[i - 1], `LUT reversal at ${i}`);
  }
  assert.ok(lut[32768] > 32768, 'Midtone should be lifted');
});

test('matchCameraLook restores brightness and WB while keeping neutral grays neutral', async () => {
  const w = 360, h = 240;
  // Simulate dark/cool LibRaw output vs brighter warm camera JPEG
  const src16 = makePatchImage(w, h, (r, g, b) => [
    Math.pow(r, 1.35) * 0.65,
    Math.pow(g, 1.35) * 0.70,
    Math.pow(b, 1.35) * 0.78
  ]);
  const ref16 = makePatchImage(w, h, (r, g, b) => [r, g, b]);
  const refJpeg = await sharp(ref16, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').toColourspace('srgb').jpeg({ quality: 96 }).toBuffer();

  const res = await matchCameraLook(src16, w, h, refJpeg);
  assert.equal(res.applied, true);
  assert.equal(res.monochrome, false);
  assert.ok(res.corr > 0.98, `Expected high correlation, got ${res.corr}`);
  for (const d of res.meanDelta) {
    assert.ok(Math.abs(d) < 6, `Expected residual delta < 6, got ${res.meanDelta}`);
  }

  // Check all 4 neutral gray patches in top row remain strictly neutral (max-min <= 5 / 255)
  for (let col = 0; col < 4; col++) {
    const cx = Math.round((col + 0.5) * (w / 4));
    const cy = Math.round(0.5 * (h / 3));
    const o = (cy * w + cx) * 3;
    const rgb8 = [src16[o] / 257, src16[o + 1] / 257, src16[o + 2] / 257];
    const spread = Math.max(...rgb8) - Math.min(...rgb8);
    assert.ok(spread <= 5, `Neutral patch ${col} drifted: ${rgb8.map(v => v.toFixed(1))}`);
  }
});

test('matchCameraLook preserves camera Monochrome Picture Control cleanly', async () => {
  const w = 360, h = 240;
  const src16 = makePatchImage(w, h, (r, g, b) => [r * 0.7, g * 0.7, b * 0.7]);
  const ref16 = makePatchImage(w, h, (r, g, b) => {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return [y, y, y];
  });
  const refJpeg = await sharp(ref16, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').toColourspace('srgb').jpeg({ quality: 96 }).toBuffer();

  const res = await matchCameraLook(src16, w, h, refJpeg);
  assert.equal(res.applied, true);
  assert.equal(res.monochrome, true);
  // Every output pixel should have identical R, G, B channels
  for (let i = 0; i < src16.length; i += 300) {
    assert.ok(Math.abs(src16[i] - src16[i + 1]) <= 2);
    assert.ok(Math.abs(src16[i + 1] - src16[i + 2]) <= 2);
  }
});

test('fitCameraLook safely skips mismatched aspect, unrelated content, and tiny thumbnails', async () => {
  const w = 360, h = 240;
  const src16 = makePatchImage(w, h, (r, g, b) => [r, g, b]);
  const origCopy = Uint16Array.from(src16);

  // 1. Aspect mismatch (16:9 vs 3:2)
  const wideJpeg = await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 120, g: 120, b: 120 } } })
    .jpeg().toBuffer();
  const r1 = await matchCameraLook(src16, w, h, wideJpeg);
  assert.equal(r1.applied, false);
  assert.equal(r1.reason, 'aspect-mismatch');
  assert.deepEqual(src16, origCopy);

  // 2. Inverted / misaligned content (negative correlation)
  const inv16 = makePatchImage(w, h, (r, g, b) => [1 - r, 1 - g, 1 - b]);
  const invJpeg = await sharp(inv16, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').toColourspace('srgb').jpeg().toBuffer();
  const r2 = await fitCameraLook(src16, w, h, invJpeg);
  assert.equal(r2.applied, false);
  assert.equal(r2.reason, 'alignment-mismatch');

  // 3. Tiny thumbnail (< 320px)
  const tinyJpeg = await sharp({ create: { width: 160, height: 107, channels: 3, background: { r: 120, g: 120, b: 120 } } })
    .jpeg().toBuffer();
  const r3 = await fitCameraLook(src16, w, h, tinyJpeg);
  assert.equal(r3.applied, false);
  assert.equal(r3.reason, 'small-preview');
});

test('Nikon NEF compression classifier and DNG bridge validators enforce strict checks', async t => {
  assert.deepEqual(describeNikonCompression(13), { code: 'nef-he-star', label: 'NEF HE*', highEfficiency: true });
  assert.deepEqual(describeNikonCompression(14), { code: 'nef-he', label: 'NEF HE', highEfficiency: true });
  assert.deepEqual(describeNikonCompression(10), { code: 'nef-lossless', label: 'NEF Lossless', highEfficiency: false });
  assert.equal(describeNikonCompression(999), null);

  const ref = { camera: 'Nikon Z f', width: 6048, height: 4032, exif: { time: 1700000000, iso: 400, shutter: 0.002, aperture: 5.6, focal: 50 } };
  assert.equal(sameFrameMeta(ref, 'NIKON Z f', ref.exif, 6064, 4040), true);
  assert.equal(sameFrameMeta(ref, 'Nikon Z 7', ref.exif, 6064, 4040), false);
  assert.equal(sameSensorDims({ width: 3984, height: 2656 }, { width: 4000, height: 2672 }), true);
  assert.equal(sameSensorDims({ width: 6048, height: 4032 }, { width: 3984, height: 2656 }), false);

  const dir = await mkdtemp(join(tmpdir(), 'raw-bridge-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const validDng = join(dir, 'ok.dng');
  const invalidFile = join(dir, 'bad.dng');
  await writeFile(validDng, dng());
  await writeFile(invalidFile, 'not a dng');
  assert.ok((await checkDngContainer(validDng)).isFile());
  await assert.rejects(checkDngContainer(invalidFile));

  // Verify cli develop --neutral & default camera profile write develop.json cleanly
  const outNeutral = await run(['develop', validDng, join(dir, 'dev-neutral'), '--neutral']);
  const metaNeutral = JSON.parse(await readFile(join(outNeutral, 'develop.json'), 'utf8'));
  assert.equal(metaNeutral.colorProfile, 'neutral');
  assert.equal(metaNeutral.cameraMatch.applied, false);
});

test('16-bit sRGB TIFF round-trip, QA vision, framed JPEGs, and small watermarks avoid P3 clipping and crashes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-icc16-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const w = 160, h = 160;
  const red16 = new Uint16Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    red16[i * 3] = 65535;
    red16[i * 3 + 1] = 0;
    red16[i * 3 + 2] = 0;
  }
  const tifPath = join(dir, 'pure-red.tif');
  await writeSrgb16Tiff(red16, w, h, tifPath);

  // 16-bit sRGB read/write must preserve saturated primaries without Display-P3 desaturation.
  const rawBack = await readSrgb16Raw(tifPath);
  assert.deepEqual([...rawBack.pixels.subarray(0, 3)], [65535, 0, 0]);

  // QA patch sampling on internal verified sRGB 16-bit TIFF must keep true sRGB luminance (0.299*255 ≈ 76.2), not P3-shifted (~104).
  const qa = await inspectPatch(tifPath, [0.5, 0.5]);
  assert.ok(qa.current.mean >= 74 && qa.current.mean <= 79, `Expected sRGB red luma ~76, got ${qa.current.mean}`);

  // renderJpeg with border:false and border:true must yield identical saturated sRGB center pixels.
  const plainBuf = await renderJpeg(tifPath, null, {}, { border: false, longEdge: 160 });
  const framedBuf = await renderJpeg(tifPath, null, {}, { border: true, longEdge: 160 });
  const sampleCenter = async buf => {
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
    const o = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    return [data[o], data[o + 1], data[o + 2]];
  };
  const cPlain = await sampleCenter(plainBuf);
  const cFramed = await sampleCenter(framedBuf);
  assert.ok(cPlain[0] >= 250 && cPlain[1] <= 5 && cPlain[2] <= 5, `Plain JPEG shifted: ${cPlain}`);
  assert.ok(cFramed[0] >= 250 && cFramed[1] <= 5 && cFramed[2] <= 5, `Framed JPEG shifted: ${cFramed}`);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(cPlain[c] - cFramed[c]) <= 3, `Plain vs framed mismatch: ${cPlain} vs ${cFramed}`);
  }

  // Valid small images (>= 10px) with a watermark must not crash Sharp composite().
  const tinyPath = join(dir, 'tiny.png');
  await sharp({ create: { width: 12, height: 10, channels: 3, background: { r: 100, g: 120, b: 140 } } })
    .png().toFile(tinyPath);
  const wmPath = join(dir, 'sig.svg');
  await writeFile(wmPath, '<svg width="100" height="40" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="40" fill="#fff"/></svg>');
  for (const border of [false, true]) {
    const out = await renderJpeg(tinyPath, null, {}, { border, watermark: { file: wmPath, scale: 25, opacity: 80 } });
    const meta = await sharp(out).metadata();
    assert.deepEqual([meta.width, meta.height], [12, 10]);
  }
});

test('fitCameraLook aligns portrait RAW frames against unrotated landscape embedded previews via flip', async () => {
  const pw = 240, ph = 360;
  // Asymmetric portrait patch image so 90° / 270° orientation errors fail correlation.
  const src16 = makePatchImage(pw, ph, (r, g, b, x, y) => {
    const grad = 0.65 + 0.35 * (y / ph);
    return [r * grad * 0.72, g * grad * 0.75, b * grad * 0.80];
  });
  const ref16 = makePatchImage(pw, ph, (r, g, b, x, y) => {
    const grad = 0.65 + 0.35 * (y / ph);
    return [r * grad, g * grad, b * grad];
  });

  // flip=6 means LibRaw rotated 90° CW; embedded landscape preview needs +90° to match portrait src.
  const landForFlip6 = await sharp(ref16, { raw: { width: pw, height: ph, channels: 3 } })
    .toColourspace('rgb16').toColourspace('srgb').rotate(270).jpeg({ quality: 96 }).toBuffer();
  const m6 = await fitCameraLook(src16, pw, ph, landForFlip6, { flip: 6 });
  assert.equal(m6.applied, true);
  assert.ok(m6.corr > 0.98, `Expected high portrait correlation for flip=6, got ${m6.corr}`);

  // flip=5 means LibRaw rotated 270° CW; embedded landscape preview needs +270° to match portrait src.
  const landForFlip5 = await sharp(ref16, { raw: { width: pw, height: ph, channels: 3 } })
    .toColourspace('rgb16').toColourspace('srgb').rotate(90).jpeg({ quality: 96 }).toBuffer();
  const m5 = await fitCameraLook(src16, pw, ph, landForFlip5, { flip: 5 });
  assert.equal(m5.applied, true);
  assert.ok(m5.corr > 0.98, `Expected high portrait correlation for flip=5, got ${m5.corr}`);

  // Without flip metadata, landscape preview vs portrait RAW safely skips as aspect-mismatch.
  const mNone = await fitCameraLook(src16, pw, ph, landForFlip6);
  assert.equal(mNone.applied, false);
  assert.equal(mNone.reason, 'aspect-mismatch');
});
