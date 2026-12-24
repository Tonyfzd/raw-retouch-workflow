// Non-destructive local decoder bridge helpers for RAW formats whose compression
// (such as Nikon High Efficiency HE / HE*, TicoRAW) is not yet decoded by the
// bundled libraw-wasm binary. Originals and XMP sidecars stay strictly read-only.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, createReadStream, constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, parse, extname } from 'node:path';

export const MAX_RAW_BYTES = 512 * 1024 * 1024;

export const dngConverterBinary = () => (
  process.platform === 'win32'
    ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Adobe', 'Adobe DNG Converter', 'Adobe DNG Converter.exe')
    : process.platform === 'darwin'
      ? '/Applications/Adobe DNG Converter.app/Contents/MacOS/Adobe DNG Converter'
      : null
);

export const canConvertDng = () => {
  const bin = dngConverterBinary();
  return !!bin && existsSync(bin);
};

// Optional native LibRaw 0.22+ / 202611 CLI (dcraw_emu) configured explicitly by the user.
export const nativeLibRawBinary = () => {
  const configured = process.env.RETOUCH_LIBRAW?.trim();
  if (!configured) return null;
  return existsSync(configured) ? configured : null;
};

export const canBridgeRaw = () => Boolean(nativeLibRawBinary() || canConvertDng());

export async function sha256File(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

export async function snapshotSourceAndXmp(file) {
  const st = await lstat(file);
  if (!st.isFile() || st.size > MAX_RAW_BYTES) throw Error('Invalid RAW source');
  const { dir, name } = parse(file);
  const sums = [await sha256File(file)];
  for (const base of [join(dir, name), file]) {
    for (const suffix of ['.xmp', '.XMP']) {
      const side = base + suffix;
      try {
        if (!(await lstat(side)).isFile()) throw Error('Invalid XMP');
        sums.push(await sha256File(side));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        sums.push(null);
      }
    }
  }
  return sums;
}

export async function assertSourceUnchanged(file, sums) {
  if (JSON.stringify(await snapshotSourceAndXmp(file)) !== JSON.stringify(sums)) {
    throw Error('RAW / XMP changed');
  }
}

// Confirm the DNGVersion tag (50706) in TIFF IFD0 before trusting a .dng extension.
export async function checkDngContainer(file) {
  const st = await lstat(file);
  if (!st.isFile() || st.size > MAX_RAW_BYTES || st.size < 14) throw Error('Invalid size');
  const handle = await open(file, 'r');
  try {
    const bytes = async (pos, size) => {
      const buf = Buffer.alloc(size);
      if ((await handle.read(buf, 0, size, pos)).bytesRead !== size) throw Error('Truncated DNG');
      return buf;
    };
    const header = await bytes(0, 8);
    const order = header.toString('latin1', 0, 2);
    if (order !== 'II' && order !== 'MM') throw Error('Invalid container');
    const read = (b, i, n = 2) => (order === 'II' ? b.readUIntLE(i, n) : b.readUIntBE(i, n));
    if (read(header, 2) !== 42) throw Error('Invalid TIFF');
    const pos = read(header, 4, 4);
    const count = read(await bytes(pos, 2), 0);
    const entries = await bytes(pos + 2, 12 * count);
    for (let i = 0; i < entries.length; i += 12) {
      if (read(entries, i) === 50706 && read(entries, i + 2) === 1 && read(entries, i + 4, 4) === 4 && entries[i + 8] === 1) {
        return st;
      }
    }
    throw Error('Missing DNGVersion');
  } finally {
    await handle.close();
  }
}

export function sameFrameMeta(ref, camera, exif, width, height) {
  const normalized = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized(camera) || normalized(camera) !== normalized(ref.camera) ||
    !Number.isFinite(ref.exif?.time) || ref.exif.time <= 0 || ref.exif.time !== exif?.time ||
    ![width, height, ref.width, ref.height].every(n => Number.isFinite(n) && n > 0) ||
    Math.abs(width * ref.height / (height * ref.width) - 1) > 0.02) return false;
  for (const key of ['iso', 'shutter', 'aperture', 'focal']) {
    const a = ref.exif[key], b = exif[key];
    if (a && b && Math.abs(a / b - 1) > 0.015) return false;
  }
  return true;
}

export function sameSensorDims(a, b) {
  const dims = s => [s?.width, s?.height].sort((x, y) => x - y);
  const da = dims(a), db = dims(b);
  return !da.some((n, i) => !Number.isFinite(n) || !Number.isFinite(db[i]) || !n || Math.abs(db[i] / n - 1) > 0.02);
}

// Convert an isolated copy of a RAW file to lossless DNG via Adobe DNG Converter.
export async function convertCopyToDng(sourceFile, workDir, expectedSha) {
  const bin = dngConverterBinary();
  if (!bin || !existsSync(bin)) throw Error('Missing converter');
  const input = join(workDir, 'input' + extname(sourceFile));
  const out = join(workDir, 'converted');
  await mkdir(out, { recursive: true });
  await copyFile(sourceFile, input, constants.COPYFILE_EXCL);
  if (await sha256File(input) !== expectedSha) throw Error('Source changed');
  await promisify(execFile)(bin, ['-c', '-d', out, input], { timeout: 120000, windowsHide: true });
  const files = (await readdir(out)).filter(n => /\.dng$/i.test(n));
  if (files.length !== 1) throw Error('Missing conversion');
  const dngFile = join(out, files[0]);
  await checkDngContainer(dngFile);
  return dngFile;
}

// Decode an isolated copy of a RAW file directly using a user-configured LibRaw dcraw_emu binary.
export async function decodeCopyWithLibRawCli(sourceFile, workDir, expectedSha, noAutoBright = true) {
  const bin = nativeLibRawBinary();
  if (!bin) throw Error('Missing native LibRaw');
  const input = join(workDir, 'input' + extname(sourceFile));
  await mkdir(workDir, { recursive: true });
  await copyFile(sourceFile, input, constants.COPYFILE_EXCL);
  if (await sha256File(input) !== expectedSha) throw Error('Source changed');
  const args = ['-w', '-o', '1', '-g', '2.4', '12.92', '-6', '-T'];
  if (noAutoBright) args.push('-W');
  args.push(input);
  await promisify(execFile)(bin, args, { timeout: 120000, windowsHide: true });
  const tifFile = input + '.tiff';
  if (!existsSync(tifFile)) throw Error('Missing LibRaw CLI output');
  return tifFile;
}

export function describeNikonCompression(code) {
  if (code === 13) return { code: 'nef-he-star', label: 'NEF HE*', highEfficiency: true };
  if (code === 14) return { code: 'nef-he', label: 'NEF HE', highEfficiency: true };
  if (code === 10 || code === 3) return { code: 'nef-lossless', label: 'NEF Lossless', highEfficiency: false };
  if (code === 1 || code === 2) return { code: 'nef-lossy', label: 'NEF Lossy', highEfficiency: false };
  return null;
}
