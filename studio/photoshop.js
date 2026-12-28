import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { checkTiff, prepare } from '../src/prepare.js';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT = 300_000;
const OUTPUT_FILES = ['natural.psd', 'natural.jpg', 'natural.tif'];

const sha256File = async file => createHash('sha256').update(await readFile(file)).digest('hex');

export function findMacPhotoshop(appsDir = '/Applications', env = process.env) {
  const custom = typeof env?.RETOUCH_PHOTOSHOP_APP === 'string'
    ? env.RETOUCH_PHOTOSHOP_APP.trim().replace(/\/+$/, '')
    : '';
  if (custom) {
    if (!custom.endsWith('.app') || !existsSync(custom)) return '';
    try {
      return statSync(custom).isDirectory() ? custom : '';
    } catch { return ''; }
  }
  if (!existsSync(appsDir)) return '';
  try {
    const folders = readdirSync(appsDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^Adobe Photoshop/i.test(e.name))
      .map(e => e.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const folder of folders) {
      const sub = join(appsDir, folder);
      if (folder.endsWith('.app')) return sub;
      const apps = readdirSync(sub, { withFileTypes: true })
        .filter(e => e.isDirectory() && /^Adobe Photoshop.*\.app$/i.test(e.name))
        .map(e => e.name)
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      if (apps.length) return join(sub, apps[0]);
    }
  } catch { /* Non-macOS or unreadable Applications directory. */ }
  return '';
}

export function photoshopEnabled(platform = process.platform, env = process.env) {
  if (env?.RETOUCH_PHOTOSHOP !== '1') return false;
  return platform === 'win32' || platform === 'darwin';
}

export function photoshopFinishArgs(
  dir,
  { mix, edges, lift, returnTiff = true, hasMask = false },
  platform = 'win32',
  appPath = ''
) {
  if (platform === 'darwin') {
    const bridge = join(import.meta.dirname, '..', 'photoshop', 'finish.macos.js');
    const jsx = join(import.meta.dirname, '..', 'photoshop', 'finish.jsx');
    const app = appPath || findMacPhotoshop();
    if (!app) throw Error('未检测到本机 Adobe Photoshop.app，可通过 RETOUCH_PHOTOSHOP_APP 指定路径');
    return [
      '-l', 'JavaScript',
      bridge,
      dir,
      String(mix),
      String(edges),
      lift ? '1' : '0',
      returnTiff ? '1' : '0',
      hasMask ? '1' : '0',
      app,
      jsx
    ];
  }
  const script = join(import.meta.dirname, '..', 'photoshop', 'finish.ps1');
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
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
    ...(hasMask ? ['-HasMask'] : []),
  ];
}

export async function runPhotoshopFinish(dir, { mix, edges, lift, returnTiff = true, hasMask = false }) {
  if (process.platform === 'darwin') {
    await execFileAsync(
      '/usr/bin/osascript',
      photoshopFinishArgs(dir, { mix, edges, lift, returnTiff, hasMask }, 'darwin'),
      { timeout: PS_TIMEOUT }
    );
    return;
  }
  if (process.platform !== 'win32') {
    throw Error('Photoshop 自动化仅支持 Windows 与 macOS');
  }
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execFileAsync(
    ps,
    photoshopFinishArgs(dir, { mix, edges, lift, returnTiff, hasMask }, 'win32'),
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

export async function prepareSubjectMaskPng(maskFile, expected, outPath) {
  if (!maskFile || !(await exists(maskFile))) return null;
  const meta = await sharp(maskFile, { failOn: 'error' }).metadata();
  if (meta.width !== expected.width || meta.height !== expected.height) return null;
  const alpha8 = await sharp(maskFile, { failOn: 'error' }).greyscale().raw().toBuffer();
  const n = expected.width * expected.height;
  const matte = new Uint16Array(n * 4);
  for (let i = 0; i < n; i++) {
    matte[4 * i] = 65535;
    matte[4 * i + 1] = 65535;
    matte[4 * i + 2] = 65535;
    matte[4 * i + 3] = alpha8[i] * 257;
  }
  await sharp(matte, { raw: { width: expected.width, height: expected.height, channels: 4 } })
    .toColourspace('rgb16')
    .withIccProfile('srgb')
    .png({ compressionLevel: 4 })
    .toFile(outPath);
  return { file: outPath, sha256: await sha256File(outPath) };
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
  { isDenoised = false, mix, edges = 29, lift = false, requireTiff, maskFile, provenance } = {},
  runner = runPhotoshopFinish
) {
  const finalMix = Number.isInteger(mix) ? Math.min(100, Math.max(0, mix)) : (isDenoised ? 0 : 58);
  const finalEdges = Number.isInteger(edges) ? Math.min(100, Math.max(1, edges)) : 29;
  const mustReturnTiff = runner === runPhotoshopFinish || requireTiff === true;

  await mkdir(dir, { recursive: true });
  for (const name of OUTPUT_FILES) {
    if (await exists(join(dir, name))) throw Error(`Photoshop output already exists: ${name}`);
  }

  const sourceSha256 = provenance?.sourceSha256 || await sha256File(srcFile);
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
  const subjectMask = await prepareSubjectMaskPng(maskFile, expected, join(dir, 'subject-mask.png'));
  const hasMask = Boolean(subjectMask);

  await runner(dir, { mix: finalMix, edges: finalEdges, lift: Boolean(lift), returnTiff: true, hasMask });

  const psd = join(dir, 'natural.psd');
  const jpeg = join(dir, 'natural.jpg');
  for (const out of [psd, jpeg]) {
    const st = await lstat(out);
    if (!st.isFile() || st.size === 0) throw Error('Photoshop did not produce a valid output file');
  }

  const tiff = resolve(dir, 'natural.tif');
  const hasTiff = await exists(tiff);
  let tiffSha256;
  if (hasTiff || mustReturnTiff) {
    await validateReturnTiff(tiff, expected);
    tiffSha256 = await sha256File(tiff);
  }

  const record = {
    schema: 1,
    created: new Date().toISOString(),
    platform: process.platform,
    mix: finalMix,
    edges: finalEdges,
    lift: Boolean(lift),
    width: expected.width,
    height: expected.height,
    sourceSha256,
    hasSubjectMask: hasMask,
    ...(subjectMask && { maskSha256: subjectMask.sha256 }),
    psdSha256: await sha256File(psd),
    jpegSha256: await sha256File(jpeg),
    ...(tiffSha256 && { tiffSha256 }),
    ...(provenance?.version && { version: provenance.version }),
    ...(provenance?.base && { base: provenance.base }),
    ...(provenance?.cropped && { cropped: true }),
    ...(provenance?.grade && { grade: provenance.grade })
  };
  await writeFile(join(dir, 'provenance.json'), JSON.stringify(record, null, 2) + '\n', 'utf8');

  const extras = (hasMask || provenance) ? { hasSubjectMask: hasMask, provenance: record } : {};
  if (tiffSha256) {
    return { dir, psd, jpeg, mix: finalMix, edges: finalEdges, tiff, ...extras };
  }
  return { dir, psd, jpeg, mix: finalMix, edges: finalEdges, ...extras };
}
