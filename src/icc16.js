import sharp from 'sharp';
import { open } from 'node:fs/promises';

let cachedSrgbProfile = null;

// Lazily extract and cache Sharp's built-in sRGB ICC profile bytes once per process.
export function srgbProfile() {
  if (!cachedSrgbProfile) {
    cachedSrgbProfile = sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 128, g: 128, b: 128 } }
    })
      .withIccProfile('srgb')
      .png()
      .toBuffer()
      .then(buf => sharp(buf).metadata())
      .then(m => {
        if (!m.icc) throw Error('Unable to load sRGB ICC profile');
        return m.icc;
      });
    cachedSrgbProfile.catch(() => { cachedSrgbProfile = null; });
  }
  return cachedSrgbProfile;
}

// libvips 8.18 treats untagged rgb16 buffers as Display-P3, so withIccProfile('srgb')
// converts raw sRGB 16-bit samples from P3 -> sRGB and clips saturated colors.
// Attach TIFF tag 34675 directly without a second color conversion.
// Only handle our own, newly encoded single-page classic TIFF, never an input file.
export async function tagOutput(file, profile) {
  const icc = profile ?? await srgbProfile();
  const handle = await open(file, 'r+');
  try {
    const read = async (offset, size) => {
      const b = Buffer.alloc(size);
      if ((await handle.read(b, 0, size, offset)).bytesRead !== size) throw Error('Truncated TIFF');
      return b;
    };
    const header = await read(0, 8);
    if (header.readUInt32LE(0) !== 0x002a4949) throw Error('Unsupported TIFF layout');
    const pos = header.readUInt32LE(4);
    const n = (await read(pos, 2)).readUInt16LE();
    if (!n || n > 256) throw Error('Unexpected TIFF directory');
    const entries = await read(pos + 2, 12 * n + 4);
    if (entries.readUInt32LE(n * 12)) throw Error('Unexpected multi-page output');
    let i = 0;
    while (i < n * 12 && entries.readUInt16LE(i) < 34675) i += 12;
    if (i < n * 12 && entries.readUInt16LE(i) === 34675) throw Error('Output already tagged');
    const size = (await handle.stat()).size;
    const offset = size + size % 2;
    const dir = Buffer.alloc(2 + entries.length + 12);
    dir.writeUInt16LE(n + 1);
    entries.copy(dir, 2, 0, i);
    dir.writeUInt16LE(34675, i + 2);
    dir.writeUInt16LE(7, i + 4); // UNDEFINED
    dir.writeUInt32LE(icc.length, i + 6);
    dir.writeUInt32LE(offset + dir.length, i + 10);
    entries.copy(dir, i + 14, i);
    const data = Buffer.concat([dir, icc]);
    if ((await handle.write(data, 0, data.length, offset)).bytesWritten !== data.length) throw Error('Incomplete profile');
    header.writeUInt32LE(offset, 4);
    if ((await handle.write(header, 4, 4, 4)).bytesWritten !== 4) throw Error('Incomplete TIFF header');
  } finally {
    await handle.close();
  }
}

// Write a sharp rgb16 pipeline as an LZW-compressed 16-bit TIFF tagged with sRGB ICC
// without triggering libvips Display-P3 -> sRGB conversion.
export async function writeSrgb16Pipeline(pipeline, outPath, profile) {
  await pipeline.toColourspace('rgb16').tiff({ compression: 'lzw' }).toFile(outPath);
  await tagOutput(outPath, profile);
  return outPath;
}

// Write a 3-channel 16-bit sRGB raw pixel buffer (Uint16Array) to a tagged 16-bit TIFF.
export async function writeSrgb16Tiff(rawBuf, width, height, outPath, profile) {
  return writeSrgb16Pipeline(
    sharp(rawBuf, { raw: { width, height, channels: 3 } }),
    outPath,
    profile
  );
}

// Read raw 16-bit samples from an internal verified sRGB 16-bit TIFF without
// triggering libvips sRGB -> Display-P3 conversion on rgb16 decode.
export async function readSrgb16Raw(file) {
  const { data, info } = await sharp(file, { ignoreIcc: true })
    .toColourspace('rgb16')
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  const pixels = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
  return { pixels, width: info.width, height: info.height, channels: info.channels };
}
