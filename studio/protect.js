import sharp from 'sharp';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { detectSubject } from '../subject/model.js';
import { edgeLift } from './edge-lift.js';
import { detailWeight } from './adaptive.js';
import { genres } from './ui/genres.js';
import { checkTiff } from '../src/prepare.js';

export const MAX_REGIONS = 24;

// Capture the recipe in the queued job. Changing project preferences later
// must not silently change a render or reuse a different candidate.
export function normalizeAdaptive({adaptive,mode,center,radius,regions}) {
  if (mode !== undefined && mode !== 'frame' && mode !== 'subject') throw Error('Invalid protection mode');
  if (mode === 'frame' && (adaptive === undefined || center !== undefined || radius !== undefined || regions !== undefined))
    throw Error('Full-frame processing requires adaptive settings and no mask');
  if (adaptive === undefined) return;
  if (!adaptive || typeof adaptive.genre !== 'string' || !Object.hasOwn(genres, adaptive.genre) ||
      !['light','balanced','strong'].includes(adaptive.level))
    throw Error('Invalid adaptive settings');
  return {genre:adaptive.genre,level:adaptive.level};
}

export function validateRegion(center, radius, op = 'add') {
  if (!Array.isArray(center) || center.length !== 2 ||
      ![center[0], center[1]].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
      !Number.isFinite(radius) || radius < 0.05 || radius > 0.5 ||
      (op !== 'add' && op !== 'subtract'))
    throw Error('无效保护范围 / Invalid protection region');
}

export function normalizeRegions({ center, radius, regions } = {}, { auto = false } = {}) {
  const hasSingle = center !== undefined || radius !== undefined;
  const hasList = regions !== undefined;
  if (hasSingle && hasList) throw Error('无效保护范围 / Conflicting region parameters');
  if (hasList) {
    if (!Array.isArray(regions) || !regions.length || regions.length > MAX_REGIONS)
      throw Error('无效保护范围 / Invalid protection regions');
    const list = regions.map(r => {
      if (!r || typeof r !== 'object') throw Error('无效保护范围 / Invalid protection region');
      const op = r.op === undefined ? 'add' : r.op;
      validateRegion(r.center, r.radius, op);
      return { center: [r.center[0], r.center[1]], radius: r.radius, op };
    });
    if (!auto && !list.some(r => r.op === 'add'))
      throw Error('手动模式至少需要一个加选区域 / Manual mode requires at least one add region');
    return list;
  }
  if (hasSingle || !auto) {
    validateRegion(center, radius, 'add');
    return [{ center: [center[0], center[1]], radius, op: 'add' }];
  }
  return [];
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

const AI_SIDE = 320;
function sampleAiMask(aiBytes, u, v) {
  const gx = Math.max(0, Math.min(AI_SIDE - 1, u * AI_SIDE - 0.5));
  const gy = Math.max(0, Math.min(AI_SIDE - 1, v * AI_SIDE - 0.5));
  const x0 = Math.floor(gx), y0 = Math.floor(gy);
  const x1 = Math.min(AI_SIDE - 1, x0 + 1), y1 = Math.min(AI_SIDE - 1, y0 + 1);
  const fx = gx - x0, fy = gy - y0;
  const i00 = y0 * AI_SIDE + x0, i01 = y0 * AI_SIDE + x1;
  const i10 = y1 * AI_SIDE + x0, i11 = y1 * AI_SIDE + x1;
  const top = aiBytes[i00] + (aiBytes[i01] - aiBytes[i00]) * fx;
  const bot = aiBytes[i10] + (aiBytes[i11] - aiBytes[i10]) * fx;
  return (top + (bot - top) * fy) / 255;
}

function compileStrokes(list, width, height) {
  const shortEdge = Math.min(width, height);
  return list.map(({ center, radius, op }) => {
    const r = radius * shortEdge;
    return { cx: center[0] * width, cy: center[1] * height, r, r2: r * r, subtract: op === 'subtract' };
  });
}

function applyStrokes(alpha, px, py, strokes) {
  for (let s = 0; s < strokes.length; s++) {
    const st = strokes[s];
    const dx = px - st.cx;
    const dy = py - st.cy;
    const d2 = dx * dx + dy * dy;
    if (d2 >= st.r2) continue;
    const t = Math.max(0, Math.sqrt(d2) / st.r * 4 - 3);
    const w = 1 - t * t * (3 - 2 * t);
    if (st.subtract) alpha *= (1 - w);
    else if (w > alpha) alpha = w;
  }
  return alpha;
}

function activeBounds(width, height, aiBytes, strokes) {
  let minX = width, minY = height, maxX = 0, maxY = 0;
  if (aiBytes) {
    let gMinX = AI_SIDE, gMinY = AI_SIDE, gMaxX = -1, gMaxY = -1;
    for (let y = 0; y < AI_SIDE; y++) {
      const row = y * AI_SIDE;
      for (let x = 0; x < AI_SIDE; x++) {
        if (aiBytes[row + x] > 0) {
          if (x < gMinX) gMinX = x;
          if (x > gMaxX) gMaxX = x;
          if (y < gMinY) gMinY = y;
          if (y > gMaxY) gMaxY = y;
        }
      }
    }
    if (gMaxX >= gMinX) {
      minX = Math.max(0, Math.floor((gMinX - 1) * width / AI_SIDE));
      minY = Math.max(0, Math.floor((gMinY - 1) * height / AI_SIDE));
      maxX = Math.min(width, Math.ceil((gMaxX + 2) * width / AI_SIDE));
      maxY = Math.min(height, Math.ceil((gMaxY + 2) * height / AI_SIDE));
    }
  }
  for (const st of strokes) {
    if (st.subtract) continue;
    minX = Math.min(minX, Math.max(0, Math.floor(st.cx - st.r)));
    minY = Math.min(minY, Math.max(0, Math.floor(st.cy - st.r)));
    maxX = Math.max(maxX, Math.min(width, Math.ceil(st.cx + st.r)));
    maxY = Math.max(maxY, Math.min(height, Math.ceil(st.cy + st.r)));
  }
  if (maxX <= minX || maxY <= minY) return { left: 0, top: 0, w: 0, h: 0 };
  // Add 1px margin for edgeLift neighbors when sharpening is active
  const left = Math.max(0, minX - 1);
  const top = Math.max(0, minY - 1);
  const right = Math.min(width, maxX + 1);
  const bottom = Math.min(height, maxY + 1);
  return { left, top, w: right - left, h: bottom - top };
}

// Compute tight bounding box for the baseline patch and sample the 320x320 AI
// mask on the fly so 45-100 MP frames avoid allocating a full-res mask buffer.
export async function protectRegion(original, clean, file, options) {
  const {center,radius,regions,mode,strength=0}=options;
  const adaptive=normalizeAdaptive(options);
  const full=mode==='frame';
  const auto = mode === 'subject';
  const normalized = full ? [] : normalizeRegions({ center, radius, regions }, { auto });
  if (![0, 1, 2].includes(strength)) throw Error('Invalid sharpening level');
  const { width, height } = await checkTiff(original);
  const m = await sharp(clean).metadata();
  const { icc } = await sharp(original).metadata();
  if (!icc || !m.icc?.equals(icc)) throw Error('保护区与基准的色彩配置不一致 / ICC profile mismatch');
  if (m.width !== width || m.height !== height || m.depth !== 'ushort' || m.channels !== 3 ||
      (m.orientation ?? 1) !== 1 || (m.pages ?? 1) !== 1) throw Error('Version mismatch');

  let aiBytes = null, subject;
  if (auto) {
    const det = await detectSubject(original);
    aiBytes = det.bytes;
    subject = { model: 'u2netp', coverage: det.coverage };
  }

  const strokes = compileStrokes(normalized, width, height);
  const { left, top, w, h } = full ? {left:0,top:0,w:width,h:height} : activeBounds(width, height, aiBytes, strokes);

  const read = async pipe => {
    const buf = await pipe.toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
    return new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
  };
  const data = await read(sharp(clean, { ignoreIcc: true }));

  if (w > 0 && h > 0) {
    const patch = await read(sharp(original, { ignoreIcc: true }).extract({ left, top, width: w, height: h }));
    const invW = 1 / width, invH = 1 / height;
    for (let y = 0; y < h; y++) {
      const py = top + y + 0.5;
      const v = py * invH;
      for (let x = 0; x < w; x++) {
        const px = left + x + 0.5;
        let alpha = full ? 1 : aiBytes ? sampleAiMask(aiBytes, px * invW, v) : 0;
        if (strokes.length) alpha = applyStrokes(alpha, px, py, strokes);
        if (alpha <= 0) continue;
        if (alpha > 1) alpha = 1;
        const pixel = y * w + x;
        let i = ((top + y) * width + left + x) * 3;
        let j = pixel * 3;
        const interior = x > 0 && x + 1 < w && y > 0 && y + 1 < h;
        if (adaptive) {
          const weight=interior ? detailWeight(patch,j,w*3,adaptive.genre) : 0;
          // Light leaves more grain, strong relies more on the denoised input.
          alpha *= adaptive.level==='light' ? .30+.70*weight :
                   adaptive.level==='strong' ? .85*weight*weight : weight;
        }
        const lift = strength && alpha > 0.5 && interior ?
          edgeLift(patch, j, w * 3, strength) * (2 * alpha - 1) : 0;
        for (let c = 0; c < 3; c++, i++, j++)
          data[i] = Math.round(patch[j] + (1 - alpha) * (data[i] - patch[j]) + alpha * lift);
      }
    }
  }

  if (aiBytes) {
    const scale = Math.min(1, 2000 / Math.max(width, height));
    const pw = Math.max(1, Math.round(width * scale));
    const ph = Math.max(1, Math.round(height * scale));
    const pStrokes = compileStrokes(normalized, pw, ph);
    const previewMask = Buffer.alloc(pw * ph);
    let fg = 0;
    const invPw = 1 / pw, invPh = 1 / ph;
    for (let y = 0; y < ph; y++) {
      const py = y + 0.5, v = py * invPh, row = y * pw;
      for (let x = 0; x < pw; x++) {
        const px = x + 0.5;
        let alpha = sampleAiMask(aiBytes, px * invPw, v);
        if (pStrokes.length) alpha = applyStrokes(alpha, px, py, pStrokes);
        const byte = Math.max(0, Math.min(255, Math.round(255 * alpha)));
        previewMask[row + x] = byte;
        if (byte >= 128) fg++;
      }
    }
    if (normalized.length) {
      subject.coverage = Math.round(1000 * fg / (pw * ph)) / 10;
    }
    await sharp(previewMask, { raw: { width: pw, height: ph, channels: 1 } })
      .greyscale().png().toFile(join(dirname(file), 'subject.png'));
  }

  await sharp(data, { raw: { width, height, channels: 3 } }).toColourspace('rgb16')
    .tiff({ compression: 'lzw' }).toFile(file);
  await tagOutput(file, icc);
  await checkTiff(file);
  return subject;
}
