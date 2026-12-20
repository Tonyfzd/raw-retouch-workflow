import sharp from 'sharp';
import { open } from 'node:fs/promises';
import { checkTiff } from '../src/prepare.js';

export function validateRegion(center, radius) {
  if (!Array.isArray(center) || center.length !== 2 ||
      ![center[0], center[1]].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
      !Number.isFinite(radius) || radius < 0.05 || radius > 0.5)
    throw Error('无效保护范围 / Invalid protection region');
}

// libvips withIccProfile() transforms raw samples even when they are already
// encoded in sRGB. Attach tag 34675 without a second colour conversion. Only
// handle our own, newly encoded single-page classic TIFF, never an input file.
async function tagOutput(file, profile) {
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
    if (entries.readUInt16LE(i) === 34675) throw Error('Output already tagged');
    const size = (await handle.stat()).size;
    const offset = size + size % 2;
    const dir = Buffer.alloc(2 + entries.length + 12);
    dir.writeUInt16LE(n + 1);
    entries.copy(dir, 2, 0, i);
    dir.writeUInt16LE(34675, i + 2);
    dir.writeUInt16LE(7, i + 4); // UNDEFINED
    dir.writeUInt32LE(profile.length, i + 6);
    dir.writeUInt32LE(offset + dir.length, i + 10);
    entries.copy(dir, i + 14, i);
    const data = Buffer.concat([dir, profile]);
    if ((await handle.write(data, 0, data.length, offset)).bytesWritten !== data.length) throw Error('Incomplete profile');
    header.writeUInt32LE(offset, 4);
    if ((await handle.write(header, 4, 4, 4)).bytesWritten !== 4) throw Error('Incomplete TIFF header');
  } finally {
    await handle.close();
  }
}

// Keep a single full frame in memory. Read only the matching baseline rectangle.
export async function protectRegion(original, clean, file, { center, radius }) {
  validateRegion(center, radius);
  const { width, height } = await checkTiff(original);
  const m = await sharp(clean).metadata();
  const { icc } = await sharp(original).metadata();
  if (!icc || !m.icc?.equals(icc)) throw Error('保护区与基准的色彩配置不一致 / ICC profile mismatch');
  if (m.width !== width || m.height !== height || m.depth !== 'ushort' || m.channels !== 3 ||
      (m.orientation ?? 1) !== 1 || (m.pages ?? 1) !== 1) throw Error('Version mismatch');
  const r = radius * Math.min(width, height);
  const cx = center[0] * width, cy = center[1] * height;
  const left = Math.max(0, Math.floor(cx - r)), top = Math.max(0, Math.floor(cy - r));
  const w = Math.min(width, Math.ceil(cx + r)) - left;
  const h = Math.min(height, Math.ceil(cy + r)) - top;
  const read = async pipe => {
    const buf = await pipe.toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
    return new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
  };
  const data = await read(sharp(clean, { ignoreIcc: true }));
  const patch = await read(sharp(original, { ignoreIcc: true }).extract({ left, top, width: w, height: h }));
  // Preserve the inner 75% of the radius, feather only the outer ring.
  for (let y = 0; y < h; y++) {
    const dy = top + y + 0.5 - cy;
    for (let x = 0; x < w; x++) {
      const dx = left + x + 0.5 - cx;
      const d2 = dx * dx + dy * dy;
      if (d2 >= r * r) continue;
      const t = Math.max(0, Math.sqrt(d2) / r * 4 - 3);
      const mix = t * t * (3 - 2 * t);
      let i = ((top + y) * width + left + x) * 3;
      let j = (y * w + x) * 3;
      for (let c = 0; c < 3; c++, i++, j++) data[i] = Math.round(patch[j] + mix * (data[i] - patch[j]));
    }
  }
  await sharp(data, { raw: { width, height, channels: 3 } }).toColourspace('rgb16')
    .tiff({ compression: 'lzw' }).toFile(file);
  await tagOutput(file, icc);
  await checkTiff(file);
}
