import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { chromaGuidedDenoise16, runChromaGuided } from '../src/chroma-guided.js';
import { readSrgb16Raw, writeSrgb16Tiff } from '../src/icc16.js';
import { DENOISE_MODELS, isModelInstalled, verifyModelBytes } from '../denoise/models.js';
import { candidateUrls, parseWinProxy } from '../scripts/setup-denoise.js';
import { estimateSigma, planTiles, runOnnxDenoise, runTiled16, tileWeights1D } from '../denoise/onnx.js';
import { capabilities, resolveDefaultWaifu2x, runEngine } from '../studio/engines.js';
import { Book } from '../studio/book.js';
import { serve } from '../studio/server.js';

function makeNoisyColorChart(w, h) {
  const px = new Uint16Array(w * h * 3);
  // Deterministic pseudo-random PRNG (LCG) for reproducible chroma noise + crisp edge
  let seed = 1337;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Left half dark neutral gray with heavy chroma noise; right half vivid red edge
      const isRight = x >= w / 2;
      const baseR = isRight ? 0.72 : 0.24;
      const baseG = isRight ? 0.18 : 0.24;
      const baseB = isRight ? 0.18 : 0.24;
      const chromaNoiseR = isRight ? 0 : rnd() * 0.08;
      const chromaNoiseB = isRight ? 0 : rnd() * 0.08;
      const o = (y * w + x) * 3;
      px[o] = Math.max(0, Math.min(65535, Math.round((baseR + chromaNoiseR) * 65535)));
      px[o + 1] = Math.max(0, Math.min(65535, Math.round(baseG * 65535)));
      px[o + 2] = Math.max(0, Math.min(65535, Math.round((baseB + chromaNoiseB) * 65535)));
    }
  }
  return px;
}

test('YCbCr Guided Chroma-Luma denoiser removes chroma blotches while preserving 16-bit edges and ICC', async t => {
  const w = 160, h = 120;
  const noisy = makeNoisyColorChart(w, h);
  const measureChromaStd = buf => {
    let sum = 0, sum2 = 0, cnt = 0;
    for (let y = 12; y < h - 12; y++) {
      for (let x = 12; x < w / 2 - 12; x++) {
        const o = (y * w + x) * 3;
        const diff = (buf[o] - buf[o + 2]) / 65535;
        sum += diff; sum2 += diff * diff; cnt++;
      }
    }
    const mean = sum / cnt;
    return Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
  };
  const beforeStd = measureChromaStd(noisy);
  const copy = Uint16Array.from(noisy);
  chromaGuidedDenoise16(copy, w, h);
  const afterStd = measureChromaStd(copy);
  assert.ok(afterStd < beforeStd * 0.35, `Expected >65% chroma noise drop: ${beforeStd.toFixed(4)} -> ${afterStd.toFixed(4)}`);

  // Edge boundary (x = w/2 + 2) should remain strongly red with no heavy gray bleed
  const edgeIdx = (Math.floor(h / 2) * w + (w / 2 + 2)) * 3;
  assert.ok(copy[edgeIdx] / 65535 > 0.65 && copy[edgeIdx + 1] / 65535 < 0.25, 'Sharp color edge must stay crisp');

  // Verify full 16-bit TIFF adapter round-trip through runEngine('chroma') without Display-P3 clipping
  const dir = await mkdtemp(join(tmpdir(), 'shiba-chroma-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'in.tif');
  await writeSrgb16Tiff(noisy, w, h, input);
  const res = await runEngine('chroma', input, dir);
  const meta = await sharp(res.file).metadata();
  assert.deepEqual([meta.width, meta.height, meta.depth, meta.channels, !!meta.icc], [w, h, 'ushort', 3, true]);
  const outRaw = await readSrgb16Raw(res.file);
  const rightIdx = (Math.floor(h / 2) * w + Math.floor(w * 0.75)) * 3;
  assert.ok(outRaw.pixels[rightIdx] / 65535 > 0.68 && outRaw.pixels[rightIdx + 1] / 65535 < 0.22,
    '16-bit chroma TIFF round-trip must preserve sRGB saturation without Display-P3 shift');
});

test('ONNX tiled 16-bit stitcher preserves identity with zero tile seams and validates checksums', async () => {
  const tiles = planTiles(600, 256, 32);
  assert.equal(tiles.length, 3);
  assert.equal(tiles[0].start, 0);
  assert.equal(tiles.at(-1).start + tiles.at(-1).size, 600);

  const wEdge = tileWeights1D(64, 16, true, false);
  assert.equal(wEdge[0], 1);
  assert.ok(wEdge[63] < 0.05);

  // Identity tile runner across a multi-tile 16-bit gradient verifies zero seam error
  const w = 150, h = 110;
  const src = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      src[o] = Math.round((x / (w - 1)) * 65535);
      src[o + 1] = Math.round((y / (h - 1)) * 65535);
      src[o + 2] = 32768;
    }
  }
  let seenChannels = 0, seenMult = true;
  const out = await runTiled16(src, w, h, DENOISE_MODELS.drunet, async (input, c, padH, padW) => {
    seenChannels = c;
    if (padH % 8 !== 0 || padW % 8 !== 0) seenMult = false;
    // Return RGB channels unchanged (drop 4th sigma channel)
    return input.subarray(0, 3 * padH * padW);
  }, { tileSize: 64, overlap: 16, sigma: 12 });

  assert.equal(seenChannels, 4);
  assert.equal(seenMult, true);
  let maxErr = 0;
  for (let i = 0; i < src.length; i++) maxErr = Math.max(maxErr, Math.abs(src[i] - out[i]));
  assert.ok(maxErr <= 1, `Tiled Hann stitching should be lossless (maxErr=${maxErr})`);

  // Sigma estimator stays within conservative photographic bounds [6, 22]
  const s = estimateSigma(src, w, h);
  assert.ok(s >= 6 && s <= 22, `Expected sigma in [6,22], got ${s}`);

  // Corrupt weights are rejected by SHA-256 verification
  assert.throws(() => verifyModelBytes('drunet', Buffer.from('corrupt')), /校验失败|Checksum/);
});

test('Real DRUNet ONNX inference runs 16-bit tiled denoise cleanly when installed', { skip: !isModelInstalled('drunet') }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-drunet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const w = 160, h = 120;
  const noisy = makeNoisyColorChart(w, h);
  const input = join(dir, 'in.tif');
  await sharp(noisy, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(input);
  const res = await runOnnxDenoise('drunet', input, join(dir, 'drunet.tif'), { tileSize: 128, sigma: 15 });
  t.diagnostic(res.denoise.method);
  const meta = await sharp(res.file).metadata();
  assert.deepEqual([meta.width, meta.height, meta.depth, meta.channels, !!meta.icc], [w, h, 'ushort', 3, true]);
});

test('Real SCUNet-PSNR ONNX inference runs 16-bit tiled denoise cleanly when installed', { skip: !isModelInstalled('scunet_onnx') }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-scunet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const w = 160, h = 120;
  const noisy = makeNoisyColorChart(w, h);
  const input = join(dir, 'in.tif');
  await sharp(noisy, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(input);
  const res = await runOnnxDenoise('scunet_onnx', input, join(dir, 'scunet.tif'), { tileSize: 128 });
  t.diagnostic(res.denoise.method);
  const meta = await sharp(res.file).metadata();
  assert.deepEqual([meta.width, meta.height, meta.depth, meta.channels, !!meta.icc], [w, h, 'ushort', 3, true]);
  assert.match(res.denoise.method, /^scunet_onnx\(/);
});

test('SCUNet ONNX and waifu2x connection switches persist, gate execution and validate installation via HTTP', async t => {
  const fakeExe = process.platform === 'win32' ? 'C:\\fake\\waifu2x-ncnn-vulkan.exe' : '/fake/waifu2x-ncnn-vulkan';
  const offCaps = capabilities(null, fakeExe, { scunet_onnx: false, waifu2x: false });
  const wfOff = offCaps.find(c => c.id === 'waifu2x');
  assert.deepEqual({ installed: wfOff.installed, enabled: wfOff.enabled, available: wfOff.available },
    { installed: true, enabled: false, available: false });
  const wfOn = capabilities(null, fakeExe, { scunet_onnx: true, waifu2x: true }).find(c => c.id === 'waifu2x');
  assert.equal(wfOn.available, true);

  await assert.rejects(runEngine('scunet_onnx', 'unused', 'unused', { scunet_onnx: false }), /连接开关已关闭/);
  await assert.rejects(runEngine('waifu2x', 'unused', 'unused', { waifu2x: false }), /连接开关已关闭/);

  const root = await mkdtemp(join(tmpdir(), 'shiba-conn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prevModel = process.env.RETOUCH_MODEL;
  t.after(() => {
    if (prevModel === undefined) delete process.env.RETOUCH_MODEL;
    else process.env.RETOUCH_MODEL = prevModel;
  });

  // Persistence in Book + invalid input rejection.
  const b = new Book(root);
  assert.deepEqual(b.engineToggles(), { scunet_onnx: true, waifu2x: true });
  b.setEngineToggle('waifu2x', false);
  assert.equal(new Book(root).engineToggles().waifu2x, false);
  assert.throws(() => b.setEngineToggle('drunet', false));
  assert.throws(() => b.setEngineToggle('waifu2x', 'yes'));

  // HTTP /state, /health and toggleEngine validation.
  process.env.RETOUCH_MODEL = fakeExe;
  const { server, url } = await serve(root, { port: 0 });
  t.after(() => new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
    server.closeAllConnections();
  }));
  const post = async body => {
    const res = await fetch(url + '/action', {
      method: 'POST', headers: { origin: url, 'X-Studio': 'local' }, body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  const s1 = await (await fetch(url + '/state')).json();
  assert.equal(s1.engineState.waifu2x.installed, true);
  assert.equal(s1.engineState.waifu2x.enabled, false);
  assert.equal(s1.waifu, false);

  // Turning waifu2x ON succeeds when RETOUCH_MODEL is configured.
  const resOn = await post({ op: 'toggleEngine', engine: 'waifu2x', enabled: true });
  assert.equal(resOn.status, 200);
  assert.equal(resOn.body.engineState.waifu2x.enabled, true);
  const h = await (await fetch(url + '/health')).json();
  assert.equal(h.engines.find(e => e.id === 'waifu2x').available, true);

  // Turning waifu2x OFF succeeds and hides availability in /state.
  const resOff = await post({ op: 'toggleEngine', engine: 'waifu2x', enabled: false });
  assert.equal(resOff.status, 200);
  assert.equal(resOff.body.engineState.waifu2x.enabled, false);
  const s2 = await (await fetch(url + '/state')).json();
  assert.equal(s2.engines.find(e => e.id === 'waifu2x').available, false);

  // Trying to turn ON an unconfigured waifu2x is rejected with HTTP 400.
  delete process.env.RETOUCH_MODEL;
  const bad = await post({ op: 'toggleEngine', engine: 'waifu2x', enabled: true });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /RETOUCH_MODEL/);

  // Proxy parsing and HTTPS mirror candidates for ONNX model setup.
  assert.equal(parseWinProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(parseWinProxy('http=127.0.0.1:7890;https=127.0.0.1:7891'), 'http://127.0.0.1:7891');
  assert.equal(parseWinProxy('socks=127.0.0.1:1080'), '');
  const urls = candidateUrls(DENOISE_MODELS.scunet_onnx, {});
  assert.equal(urls[0], DENOISE_MODELS.scunet_onnx.url);
  assert.ok(urls.some(u => u.startsWith('https://hf-mirror.com/')));
  assert.equal(candidateUrls(DENOISE_MODELS.scunet_onnx, { HF_ENDPOINT: 'http://insecure.example' })[0], DENOISE_MODELS.scunet_onnx.url);
  assert.equal(
    candidateUrls(DENOISE_MODELS.scunet_onnx, { HF_ENDPOINT: 'https://mirror.example.com/' })[0],
    'https://mirror.example.com/deepghs/image_restoration/resolve/main/SCUNet-PSNR.onnx'
  );
  assert.equal(typeof s1.engineState.scunet_onnx.received, 'number');
  assert.equal(typeof s1.engineState.scunet_onnx.total, 'number');
  assert.equal(typeof s1.engineState.scunet_onnx.error, 'string');

  // Default waifu2x auto-discovery requires both executable and models-upconv_7_photo.
  assert.equal(resolveDefaultWaifu2x(root), '');
});
