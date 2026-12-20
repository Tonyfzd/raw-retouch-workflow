import { lstat, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { checkTiff, prepare } from '../src/prepare.js';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT = 300_000;
const OUTPUT_FILES = ['natural.psd', 'natural.jpg', 'natural.tif'];

export function photoshopEnabled() {
  return process.platform === 'win32' && process.env.RETOUCH_PHOTOSHOP === '1';
}

export function photoshopFinishArgs(dir, { mix, edges, lift, returnTiff = true }) {
  const script = join(import.meta.dirname, '..', 'photoshop', 'finish.ps1');
  return [
    '-NoProfile',
    '-NonInteractive',
    '-File',
    script,
    '-Job',
    dir,
    '-Mix',
    String(mix),
    '-Edges',
    String(edges),
    ...(lift ? ['-Lift'] : []),
    ...(returnTiff ? ['-ReturnTiff'] : []),
  ];
}

export async function runPhotoshopFinish(dir, { mix, edges, lift, returnTiff = true }) {
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execFileAsync(
    ps,
    photoshopFinishArgs(dir, { mix, edges, lift, returnTiff }),
    { windowsHide: true, timeout: PS_TIMEOUT }
  );
}

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

export async function validateReturnTiff(tiffPath, expected) {
  let st;
  try {
    st = await lstat(tiffPath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw Error('Photoshop did not produce 16-bit return TIFF: natural.tif');
    throw err;
  }
  if (!st.isFile() || st.size === 0) throw Error('Photoshop 16-bit return TIFF is empty or invalid');

  const meta = await sharp(tiffPath, { failOn: 'error' }).metadata();
  if (meta.format !== 'tiff' || (meta.compression && /jpeg/i.test(meta.compression))) {
    throw Error('Photoshop return TIFF must be a lossless TIFF');
  }
  if (meta.depth !== 'ushort' || meta.space !== 'rgb16') {
    throw Error('Photoshop return TIFF must be 16-bit RGB');
  }
  if (meta.channels !== 3 || meta.hasAlpha || (meta.pages ?? 1) !== 1 || (meta.orientation ?? 1) !== 1) {
    throw Error('Photoshop return TIFF must be a flat 3-channel upright image');
  }
  const icc = meta.icc?.toString('latin1').replaceAll('\0', '') ?? '';
  if (!/sRGB/i.test(icc)) {
    throw Error('Photoshop return TIFF must embed an sRGB ICC profile');
  }
  if (expected && (meta.width !== expected.width || meta.height !== expected.height)) {
    throw Error(`Photoshop return TIFF dimensions mismatch: expected ${expected.width}x${expected.height}, got ${meta.width}x${meta.height}`);
  }
  await checkTiff(tiffPath);
  await sharp(tiffPath, { failOn: 'error' }).stats();
  return { width: meta.width, height: meta.height };
}

export async function handoffPhotoshop(
  srcFile,
  dir,
  { isDenoised = false, mix, edges = 29, lift = false, requireTiff } = {},
  runner = runPhotoshopFinish
) {
  const finalMix = Number.isInteger(mix) ? Math.min(100, Math.max(0, mix)) : (isDenoised ? 0 : 58);
  const finalEdges = Number.isInteger(edges) ? Math.min(100, Math.max(1, edges)) : 29;
  const mustReturnTiff = runner === runPhotoshopFinish || requireTiff === true;

  await mkdir(dir, { recursive: true });
  for (const name of OUTPUT_FILES) {
    if (await exists(join(dir, name))) throw Error(`Photoshop output already exists: ${name}`);
  }

  let tiffInput = srcFile;
  if (!/\.tiff?$/i.test(extname(srcFile))) {
    tiffInput = join(dir, 'input-16.tif');
    await sharp(srcFile, { failOn: 'error' })
      .pipelineColourspace('rgb16')
      .toColourspace('rgb16')
      .withIccProfile('srgb')
      .tiff({ compression: 'lzw' })
      .toFile(tiffInput);
  }
  await prepare(tiffInput, dir);
  const expected = await checkTiff(join(dir, 'source.tif'));

  await runner(dir, { mix: finalMix, edges: finalEdges, lift: Boolean(lift), returnTiff: true });

  const psd = join(dir, 'natural.psd');
  const jpeg = join(dir, 'natural.jpg');
  for (const out of [psd, jpeg]) {
    const st = await lstat(out);
    if (!st.isFile() || st.size === 0) throw Error('Photoshop did not produce a valid output file');
  }

  const tiff = resolve(dir, 'natural.tif');
  const hasTiff = await exists(tiff);
  if (hasTiff || mustReturnTiff) {
    await validateReturnTiff(tiff, expected);
    return { dir, psd, jpeg, mix: finalMix, edges: finalEdges, tiff };
  }
  return { dir, psd, jpeg, mix: finalMix, edges: finalEdges };
}
