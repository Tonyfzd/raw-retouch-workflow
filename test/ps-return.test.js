import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import sharp from 'sharp';
import { compose16 } from '../src/prepare.js';
import { handoffPhotoshop, photoshopFinishArgs, findMacPhotoshop } from '../studio/photoshop.js';

async function tempDir(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ps-return-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}

async function createSource16(file, width = 120, height = 80) {
  const raw = new Uint16Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const base = x >= width / 2 ? 36000 : 18000;
      raw[i] = base;
      raw[i + 1] = Math.min(65535, base + 2400);
      raw[i + 2] = Math.min(65535, base + 4800);
    }
  }
  await sharp(raw, { raw: { width, height, channels: 3 } })
    .pipelineColourspace('rgb16')
    .toColourspace('rgb16')
    .withIccProfile('srgb')
    .tiff({ compression: 'lzw' })
    .toFile(file);
  return file;
}

async function writeBaseOutputs(dir) {
  await writeFile(join(dir, 'natural.psd'), Buffer.from('8BPS-mock-psd'));
  await writeFile(join(dir, 'natural.jpg'), Buffer.from('mock-jpeg-bytes'));
}

test('Photoshop scripts and Studio args enable -ReturnTiff, guard overwrites and keep 16-bit TIFF separate from 8-bit JPEG', async () => {
  const studioArgs = photoshopFinishArgs('C:\\job', { mix: 0, edges: 29, lift: false });
  assert.ok(studioArgs.includes('-ReturnTiff'));
  assert.ok(!studioArgs.includes('-Lift'));
  const epIdx = studioArgs.indexOf('-ExecutionPolicy');
  const fileIdx = studioArgs.indexOf('-File');
  assert.ok(epIdx >= 0 && studioArgs[epIdx + 1] === 'Bypass' && epIdx < fileIdx, '-ExecutionPolicy Bypass must precede -File');

  const macosJs = await readFile(join(import.meta.dirname, '..', 'photoshop', 'finish.macos.js'), 'utf8');
  assert.match(macosJs, /argv\.length\s*<\s*8/);
  assert.match(macosJs, /\.replace\('__OPTIONS__',\s*function\s*\(\)\s*\{\s*return\s+options;\s*\}\)/);

  const liftArgs = photoshopFinishArgs('C:\\job', { mix: 58, edges: 29, lift: true, returnTiff: true });
  assert.ok(liftArgs.includes('-Lift'));
  assert.ok(liftArgs.includes('-ReturnTiff'));

  const cliArgs = photoshopFinishArgs('C:\\job', { mix: 58, edges: 29, lift: false, returnTiff: false });
  assert.ok(!cliArgs.includes('-ReturnTiff'));

  const ps1 = await readFile(join(import.meta.dirname, '..', 'photoshop', 'finish.ps1'), 'utf8');
  assert.match(ps1, /\[switch\]\$ReturnTiff/);
  assert.match(ps1, /returnTiff=\$ReturnTiff\.IsPresent/);
  assert.match(ps1, /'natural\.tif'/);
  assert.match(ps1, /Output exists:/);
  assert.doesNotMatch(ps1, /Remove-Item/);

  const jsx = await readFile(join(import.meta.dirname, '..', 'photoshop', 'finish.jsx'), 'utf8');
  new Script(jsx.replace('__OPTIONS__', '{}'));
  assert.match(jsx, /natural\.tif/);
  assert.match(jsx, /tif\.exists/);
  assert.match(jsx, /new TiffSaveOptions\(\)/);
  assert.match(jsx, /TIFFEncoding\.TIFFLZW/);
  assert.match(jsx, /tiff\.layers\s*=\s*false/);
  assert.match(jsx, /tiff\.alphaChannels\s*=\s*false/);
  assert.match(jsx, /tiff\.transparency\s*=\s*false/);
  assert.match(jsx, /tiff\.embedColorProfile\s*=\s*true/);
  assert.match(jsx, /tiff\.saveImagePyramid\s*=\s*false/);
  assert.match(jsx, /app\.displayDialogs\s*=\s*dialogs/);
  assert.match(jsx, /app\.activeDocument\s*=\s*previous/);

  const tiffSaveAt = jsx.indexOf('proof.saveAs(tif');
  const eightBitAt = jsx.indexOf('proof.bitsPerChannel = BitsPerChannelType.EIGHT');
  assert.ok(tiffSaveAt > 0 && eightBitAt > tiffSaveAt, '16-bit TIFF must be saved before converting proof to 8-bit JPEG');
});

test('handoffPhotoshop validates synthetic 16-bit flat sRGB return TIFF and returns absolute tiff path', async (t) => {
  const root = await tempDir(t);
  const src = await createSource16(join(root, 'master.tif'), 120, 80);
  const jobDir = join(root, 'ps-ok');
  let received = null;

  const result = await handoffPhotoshop(
    src,
    jobDir,
    { isDenoised: true, edges: 35, lift: true },
    async (dir, opts) => {
      received = opts;
      await writeBaseOutputs(dir);
      await compose16(dir, join(dir, 'natural.tif'), { mix: opts.mix, edges: opts.edges });
    }
  );

  assert.equal(received.mix, 0);
  assert.equal(received.edges, 35);
  assert.equal(received.lift, true);
  assert.equal(received.returnTiff, true);

  assert.equal(result.dir, jobDir);
  assert.equal(result.psd, join(jobDir, 'natural.psd'));
  assert.equal(result.jpeg, join(jobDir, 'natural.jpg'));
  assert.equal(result.mix, 0);
  assert.equal(result.edges, 35);
  assert.equal(result.tiff, resolve(jobDir, 'natural.tif'));
  assert.ok(isAbsolute(result.tiff));

  const meta = await sharp(result.tiff).metadata();
  assert.deepEqual([meta.format, meta.depth, meta.channels, meta.space, meta.width, meta.height], ['tiff', 'ushort', 3, 'rgb16', 120, 80]);
  assert.match(meta.icc?.toString('latin1').replaceAll('\0', '') ?? '', /sRGB/i);
});

test('handoffPhotoshop allows legacy mockRunner to omit TIFF while requireTiff enforces it', async (t) => {
  const root = await tempDir(t);
  const src = await createSource16(join(root, 'master.tif'), 120, 80);
  const legacyRunner = async (dir) => {
    await writeBaseOutputs(dir);
  };

  const legacyDir = join(root, 'ps-legacy');
  const legacyOut = await handoffPhotoshop(src, legacyDir, { isDenoised: false }, legacyRunner);
  assert.deepEqual(legacyOut, {
    dir: legacyDir,
    psd: join(legacyDir, 'natural.psd'),
    jpeg: join(legacyDir, 'natural.jpg'),
    mix: 58,
    edges: 29,
  });
  assert.equal('tiff' in legacyOut, false);

  const strictDir = join(root, 'ps-strict');
  await assert.rejects(
    handoffPhotoshop(src, strictDir, { isDenoised: false, requireTiff: true }, legacyRunner),
    /natural\.tif/
  );
});

test('handoffPhotoshop rejects invalid return TIFF depth, dimensions, ICC, alpha, JPEG disguise and empty file', async (t) => {
  const root = await tempDir(t);
  const src = await createSource16(join(root, 'master.tif'), 120, 80);

  const cases = [
    {
      name: '8-bit-depth',
      pattern: /16-bit/,
      writeTiff: (out) =>
        sharp(Buffer.alloc(120 * 80 * 3, 128), { raw: { width: 120, height: 80, channels: 3 } })
          .toColourspace('srgb')
          .withIccProfile('srgb')
          .tiff({ compression: 'lzw' })
          .toFile(out),
    },
    {
      name: 'wrong-dimensions',
      pattern: /dimensions mismatch/,
      writeTiff: (out) => createSource16(out, 100, 80),
    },
    {
      name: 'missing-icc',
      pattern: /sRGB/,
      writeTiff: (out) =>
        sharp(new Uint16Array(120 * 80 * 3).fill(28000), { raw: { width: 120, height: 80, channels: 3 } })
          .pipelineColourspace('rgb16')
          .toColourspace('rgb16')
          .tiff({ compression: 'lzw' })
          .toFile(out),
    },
    {
      name: 'non-srgb-icc',
      pattern: /sRGB/,
      writeTiff: (out) =>
        sharp(new Uint16Array(120 * 80 * 3).fill(28000), { raw: { width: 120, height: 80, channels: 3 } })
          .pipelineColourspace('rgb16')
          .toColourspace('rgb16')
          .withIccProfile('p3', { attach: true })
          .tiff({ compression: 'lzw' })
          .toFile(out),
    },
    {
      name: 'rgba-alpha',
      pattern: /flat 3-channel/,
      writeTiff: (out) =>
        sharp(new Uint16Array(120 * 80 * 4).fill(32000), { raw: { width: 120, height: 80, channels: 4 } })
          .pipelineColourspace('rgb16')
          .toColourspace('rgb16')
          .withIccProfile('srgb')
          .tiff({ compression: 'lzw' })
          .toFile(out),
    },
    {
      name: 'jpeg-disguised-as-tiff',
      pattern: /lossless TIFF/,
      writeTiff: (out) =>
        sharp(Buffer.alloc(120 * 80 * 3, 128), { raw: { width: 120, height: 80, channels: 3 } })
          .withIccProfile('srgb')
          .jpeg({ quality: 95 })
          .toFile(out),
    },
    {
      name: 'empty-tiff',
      pattern: /empty or invalid/,
      writeTiff: (out) => writeFile(out, ''),
    },
  ];

  for (const item of cases) {
    const jobDir = join(root, 'bad-' + item.name);
    await assert.rejects(
      handoffPhotoshop(src, jobDir, { isDenoised: true }, async (dir) => {
        await writeBaseOutputs(dir);
        await item.writeTiff(join(dir, 'natural.tif'));
      }),
      item.pattern,
      `expected rejection for ${item.name}`
    );
  }
});

test('handoffPhotoshop refuses to overwrite pre-existing output files', async (t) => {
  const root = await tempDir(t);
  const src = await createSource16(join(root, 'master.tif'), 120, 80);
  const jobDir = join(root, 'ps-existing');
  await mkdir(jobDir, { recursive: true });
  const existingTiff = join(jobDir, 'natural.tif');
  await writeFile(existingTiff, 'existing-return-tiff');

  let called = false;
  await assert.rejects(
    handoffPhotoshop(src, jobDir, {}, async () => {
      called = true;
    }),
    /already exists/
  );
  assert.equal(called, false);
  assert.equal(await readFile(existingTiff, 'utf8'), 'existing-return-tiff');
});

test('findMacPhotoshop strips trailing slashes from RETOUCH_PHOTOSHOP_APP', async (t) => {
  const root = await tempDir(t);
  const appDir = join(root, 'Adobe Photoshop 2026.app');
  await mkdir(appDir, { recursive: true });
  assert.equal(findMacPhotoshop(root, { RETOUCH_PHOTOSHOP_APP: appDir + '///' }), appDir);
});
