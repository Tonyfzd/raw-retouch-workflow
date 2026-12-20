import { lstat, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { prepare } from '../src/prepare.js';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT = 300_000;

export function photoshopEnabled() {
  return process.platform === 'win32' && process.env.RETOUCH_PHOTOSHOP === '1';
}

export async function runPhotoshopFinish(dir, { mix, edges, lift }) {
  const script = join(import.meta.dirname, '..', 'photoshop', 'finish.ps1');
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execFileAsync(
    ps,
    ['-NoProfile', '-NonInteractive', '-File', script, '-Job', dir, '-Mix', String(mix), '-Edges', String(edges), ...(lift ? ['-Lift'] : [])],
    { windowsHide: true, timeout: PS_TIMEOUT }
  );
}

export async function handoffPhotoshop(
  srcFile,
  dir,
  { isDenoised = false, mix, edges = 29, lift = false } = {},
  runner = runPhotoshopFinish
) {
  const finalMix = Number.isInteger(mix) ? Math.min(100, Math.max(0, mix)) : (isDenoised ? 0 : 58);
  const finalEdges = Number.isInteger(edges) ? Math.min(100, Math.max(1, edges)) : 29;
  await mkdir(dir, { recursive: true });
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
  await runner(dir, { mix: finalMix, edges: finalEdges, lift: Boolean(lift) });
  const psd = join(dir, 'natural.psd');
  const jpeg = join(dir, 'natural.jpg');
  for (const out of [psd, jpeg]) {
    const st = await lstat(out);
    if (!st.isFile() || st.size === 0) throw Error('Photoshop did not produce a valid output file');
  }
  return { dir, psd, jpeg, mix: finalMix, edges: finalEdges };
}
