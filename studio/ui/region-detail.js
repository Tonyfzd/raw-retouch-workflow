// Pure ESM module shared by browser preview (RGBA8) and full-resolution worker (RGB16).
// Zero Node-only imports. Reuses detailWeight (adaptive.js), edgeLift (edge-lift.js),
// and mask/lock helpers (regions.js).
import { detailWeight } from '../adaptive.js';
import { edgeLift } from '../edge-lift.js';
import {
  DETAIL_MODES,
  OVERLAP_POLICIES,
  DETAIL_PRESETS,
  normalizeRegionDetail,
  normalizeRegionList,
  rasterizeRegionMask,
  buildLockMask,
  isLockedObject,
  hasCheckNote,
  hasPreserveNote,
  hasAdjustNote
} from './regions.js';

export { DETAIL_MODES, OVERLAP_POLICIES, DETAIL_PRESETS, normalizeRegionDetail };

const VALID_GENRES = new Set([
  'general', 'airshow', 'portrait', 'overcast', 'landscape',
  'night', 'astro', 'architecture', 'wildlife', 'macro'
]);

const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now()
  : Date.now());

const readRssMb = () => {
  if (typeof process !== 'undefined' && typeof process.memoryUsage === 'function') {
    return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  }
  return null;
};

const round1 = v => Math.round(v * 10) / 10;
const round2 = v => Math.round(v * 100) / 100;

function isDetailActiveObject(obj) {
  if (!obj || obj.enabled === false || isLockedObject(obj)) return false;
  if (hasCheckNote(obj) && !hasAdjustNote(obj) && !hasPreserveNote(obj)) return false;
  const d = obj.detail;
  return Boolean(d && d.mode !== 'off' && (d.denoiseMix > 0 || d.edgeLift > 0));
}

// Fast zero-dependency 8-bit RGBA edge-aware chroma+gentle-luma denoiser for live canvas previews.
// Keeps alpha untouched and runs purely in memory in both browser and Node.
export function fastPreviewDenoise8(rgba, width, height) {
  const out = new Uint8ClampedArray(rgba.length);
  const rad = 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const ci = (y * width + x) * 4;
      const cr0 = rgba[ci], cg0 = rgba[ci + 1], cb0 = rgba[ci + 2];
      const y0 = 0.2126 * cr0 + 0.7152 * cg0 + 0.0722 * cb0;
      let sumY = 0, sumCb = 0, sumCr = 0, sumWY = 0, sumWC = 0;
      for (let dy = -rad; dy <= rad; dy++) {
        const ny = Math.max(0, Math.min(height - 1, y + dy));
        for (let dx = -rad; dx <= rad; dx++) {
          const nx = Math.max(0, Math.min(width - 1, x + dx));
          const ni = (ny * width + nx) * 4;
          const r = rgba[ni], g = rgba[ni + 1], b = rgba[ni + 2];
          const yy = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const diff = Math.abs(yy - y0);
          const wy = diff < 12 ? 1 : diff < 28 ? 0.35 : 0;
          const wc = diff < 20 ? 1 : diff < 45 ? 0.25 : 0;
          if (wy) { sumY += yy * wy; sumWY += wy; }
          if (wc) { sumCb += (b - yy) * wc; sumCr += (r - yy) * wc; sumWC += wc; }
        }
      }
      const yOut = sumWY ? sumY / sumWY : y0;
      const cbOut = sumWC ? sumCb / sumWC : (cb0 - y0);
      const crOut = sumWC ? sumCr / sumWC : (cr0 - y0);
      const rOut = yOut + crOut;
      const bOut = yOut + cbOut;
      const gOut = (yOut - 0.2126 * rOut - 0.0722 * bOut) / 0.7152;
      out[ci] = Math.max(0, Math.min(255, Math.round(rOut)));
      out[ci + 1] = Math.max(0, Math.min(255, Math.round(gOut)));
      out[ci + 2] = Math.max(0, Math.min(255, Math.round(bOut)));
      out[ci + 3] = rgba[ci + 3];
    }
  }
  return out;
}

export function hasActiveDetailEdits(objects) {
  return Array.isArray(objects) && objects.some(isDetailActiveObject);
}

function effectiveDetailParams(obj) {
  const d = obj.detail;
  if (hasPreserveNote(obj)) {
    return {
      denoiseMix: Math.min(55, d.denoiseMix),
      textureProtect: Math.max(65, d.textureProtect),
      edgeLift: d.edgeLift,
      overlapPolicy: d.overlapPolicy,
      overlapOrder: d.overlapOrder
    };
  }
  return {
    denoiseMix: d.denoiseMix,
    textureProtect: d.textureProtect,
    edgeLift: d.edgeLift,
    overlapPolicy: d.overlapPolicy,
    overlapOrder: d.overlapOrder
  };
}

function validateImageArgs(pixels, width, height, stride, label = 'pixels') {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw Error(`图像尺寸无效 / Invalid image dimensions (${width}x${height})`);
  }
  if (!Number.isInteger(stride) || stride < 3) {
    throw Error(`像素通道步长无效 / Invalid stride (${stride})`);
  }
  if (!pixels || pixels.length !== width * height * stride) {
    throw Error(`像素缓冲长度不匹配 / Invalid ${label} buffer length`);
  }
}

export function detectRegionOverlaps(rawObjects, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw Error(`图像尺寸无效 / Invalid image dimensions (${width}x${height})`);
  }
  const objects = normalizeRegionList(rawObjects || []);
  const enabled = objects.filter(o => o.enabled !== false);
  const masks = enabled.map(obj => {
    const locked = isLockedObject(obj);
    const mask = rasterizeRegionMask(obj, width, height, { lockMode: locked });
    let pixelCount = 0;
    for (let i = 0; i < mask.alpha.length; i++) {
      if (mask.alpha[i] > 0) pixelCount++;
    }
    return {
      obj,
      locked,
      activeDetail: isDetailActiveObject(obj),
      pixelCount,
      ...mask
    };
  });

  const lock = buildLockMask(enabled, width, height);
  const lockPixels = lock?.lockedPixels || 0;

  const pairs = [];
  const pairBoxes = [];
  let minHx = width, minHy = height, maxHx = 0, maxHy = 0;

  for (let i = 0; i < masks.length; i++) {
    const a = masks[i];
    if (!a.w || !a.h || !a.pixelCount) continue;
    for (let j = i + 1; j < masks.length; j++) {
      const b = masks[j];
      if (!b.w || !b.h || !b.pixelCount) continue;
      if (a.locked && b.locked) continue;

      const ix0 = Math.max(a.left, b.left);
      const iy0 = Math.max(a.top, b.top);
      const ix1 = Math.min(a.left + a.w, b.left + b.w);
      const iy1 = Math.min(a.top + a.h, b.top + b.h);
      if (ix1 <= ix0 || iy1 <= iy0) continue;

      let overlapPixels = 0;
      let px0 = ix1, py0 = iy1, px1 = ix0, py1 = iy0;
      for (let y = iy0; y < iy1; y++) {
        const aRow = (y - a.top) * a.w + (ix0 - a.left);
        const bRow = (y - b.top) * b.w + (ix0 - b.left);
        for (let dx = 0; dx < ix1 - ix0; dx++) {
          if (a.alpha[aRow + dx] > 0 && b.alpha[bRow + dx] > 0) {
            overlapPixels++;
            const x = ix0 + dx;
            if (x < px0) px0 = x;
            if (x + 1 > px1) px1 = x + 1;
            if (y < py0) py0 = y;
            if (y + 1 > py1) py1 = y + 1;
          }
        }
      }
      if (!overlapPixels) continue;

      const type = (a.locked || b.locked) ? 'lock_override' : 'adjust_overlap';
      const doubleDenoiseRisk = type === 'adjust_overlap' && a.activeDetail && b.activeDetail;
      pairs.push({
        aId: a.obj.id,
        bId: b.obj.id,
        aName: a.obj.name,
        bName: b.obj.name,
        type,
        overlapPixels,
        overlapPctOfA: round1((overlapPixels * 100) / Math.max(1, a.pixelCount)),
        overlapPctOfB: round1((overlapPixels * 100) / Math.max(1, b.pixelCount)),
        doubleDenoiseRisk
      });
      pairBoxes.push({ a, b, px0, py0, px1, py1 });
      if (px0 < minHx) minHx = px0;
      if (py0 < minHy) minHy = py0;
      if (px1 > maxHx) maxHx = px1;
      if (py1 > maxHy) maxHy = py1;
    }
  }

  let totalOverlapPixels = 0;
  let hotBounds = null;
  if (pairs.length === 1) {
    totalOverlapPixels = pairs[0].overlapPixels;
    hotBounds = { left: minHx, top: minHy, w: maxHx - minHx, h: maxHy - minHy };
  } else if (pairs.length > 1) {
    const hw = maxHx - minHx;
    const hh = maxHy - minHy;
    hotBounds = { left: minHx, top: minHy, w: hw, h: hh };
    const seen = new Uint8Array(hw * hh);
    for (const { a, b, px0, py0, px1, py1 } of pairBoxes) {
      for (let y = py0; y < py1; y++) {
        const aRow = (y - a.top) * a.w + (px0 - a.left);
        const bRow = (y - b.top) * b.w + (px0 - b.left);
        const sRow = (y - minHy) * hw + (px0 - minHx);
        for (let dx = 0; dx < px1 - px0; dx++) {
          if (a.alpha[aRow + dx] > 0 && b.alpha[bRow + dx] > 0 && !seen[sRow + dx]) {
            seen[sRow + dx] = 1;
            totalOverlapPixels++;
          }
        }
      }
    }
  }

  return { pairs, lockPixels, totalOverlapPixels, hotBounds };
}

function luma255(pixels, idx, scale) {
  return (0.2126 * pixels[idx] + 0.7152 * pixels[idx + 1] + 0.0722 * pixels[idx + 2]) * scale;
}

function collectSampleCoords(mask, width, height, sampleUV, patchRadius) {
  const { left, top, w, h, alpha } = mask;
  const xMinBound = Math.max(1, left);
  const yMinBound = Math.max(1, top);
  const xMaxBound = Math.min(width - 2, left + w - 1);
  const yMaxBound = Math.min(height - 2, top + h - 1);
  if (xMaxBound < xMinBound || yMaxBound < yMinBound) return [];

  let x0 = xMinBound, y0 = yMinBound, x1 = xMaxBound, y1 = yMaxBound;
  if (sampleUV) {
    const cx = Math.min(width - 1, Math.max(0, Math.floor(sampleUV[0] * width)));
    const cy = Math.min(height - 1, Math.max(0, Math.floor(sampleUV[1] * height)));
    x0 = Math.max(xMinBound, cx - patchRadius);
    y0 = Math.max(yMinBound, cy - patchRadius);
    x1 = Math.min(xMaxBound, cx + patchRadius);
    y1 = Math.min(yMaxBound, cy + patchRadius);
    if (x1 < x0 || y1 < y0) return [];
  }

  const coords = [];
  for (let y = y0; y <= y1; y++) {
    const mRow = (y - top) * w;
    for (let x = x0; x <= x1; x++) {
      if (alpha[mRow + (x - left)] >= 128) coords.push(y * width + x);
    }
  }

  const MAX_SAMPLE_POINTS = 16384;
  if (!sampleUV && coords.length > MAX_SAMPLE_POINTS) {
    const step = coords.length / MAX_SAMPLE_POINTS;
    const sampled = [];
    for (let i = 0; i < MAX_SAMPLE_POINTS; i++) {
      sampled.push(coords[Math.floor(i * step)]);
    }
    return sampled;
  }
  return coords;
}

function measureFlatStats(pixels, width, stride, coords, scale) {
  const count = coords.length;
  const rowStep = width * stride;
  let sumY2 = 0, sumC2 = 0, hotPixels = 0, clipHigh = 0, clipLow = 0;

  for (let i = 0; i < count; i++) {
    const p = coords[i];
    const idx = p * stride;
    const r = pixels[idx] * scale;
    const g = pixels[idx + 1] * scale;
    const b = pixels[idx + 2] * scale;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const cr = r - y;
    const cb = b - y;
    const hi = Math.max(r, g, b);
    if (hi >= 253) clipHigh++;
    if (hi <= 6.375) clipLow++;

    const idxN = idx - rowStep, idxS = idx + rowStep, idxW = idx - stride, idxE = idx + stride;
    const yN = luma255(pixels, idxN, scale);
    const yS = luma255(pixels, idxS, scale);
    const yW = luma255(pixels, idxW, scale);
    const yE = luma255(pixels, idxE, scale);
    const resY = y - 0.25 * (yN + yS + yW + yE);
    sumY2 += resY * resY;

    const crN = pixels[idxN] * scale - yN;
    const crS = pixels[idxS] * scale - yS;
    const crW = pixels[idxW] * scale - yW;
    const crE = pixels[idxE] * scale - yE;
    const resCr = cr - 0.25 * (crN + crS + crW + crE);

    const cbN = pixels[idxN + 2] * scale - yN;
    const cbS = pixels[idxS + 2] * scale - yS;
    const cbW = pixels[idxW + 2] * scale - yW;
    const cbE = pixels[idxE + 2] * scale - yE;
    const resCb = cb - 0.25 * (cbN + cbS + cbW + cbE);
    sumC2 += 0.5 * (resCr * resCr + resCb * resCb);

    const yNW = luma255(pixels, idxN - stride, scale);
    const yNE = luma255(pixels, idxN + stride, scale);
    const ySW = luma255(pixels, idxS - stride, scale);
    const ySE = luma255(pixels, idxS + stride, scale);
    const max8 = Math.max(yN, yS, yW, yE, yNW, yNE, ySW, ySE);
    if (y > 180 && y - max8 > 22) hotPixels++;
  }

  return {
    count,
    lumaNoise: round2(Math.sqrt((sumY2 / count) / 1.25)),
    chromaNoise: round2(Math.sqrt((sumC2 / count) / 1.25)),
    hotPixels,
    clipHighPct: round2((clipHigh * 100) / count),
    clipLowPct: round2((clipLow * 100) / count)
  };
}

function measureDetailStats(pixels, width, height, stride, coords, scale) {
  const count = coords.length;
  const rowStep = width * stride;
  let edgeSum = 0, sumGx = 0, sumGy = 0, sumD1 = 0, sumD2 = 0;
  let haloSum = 0, stepCount = 0, clipHigh = 0, clipLow = 0;

  for (let i = 0; i < count; i++) {
    const p = coords[i];
    const x = p % width;
    const yPos = (p - x) / width;
    const idx = p * stride;
    const r = pixels[idx] * scale;
    const g = pixels[idx + 1] * scale;
    const b = pixels[idx + 2] * scale;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const hi = Math.max(r, g, b);
    if (hi >= 253) clipHigh++;
    if (hi <= 6.375) clipLow++;

    const idxN = idx - rowStep, idxS = idx + rowStep, idxW = idx - stride, idxE = idx + stride;
    const yN = luma255(pixels, idxN, scale);
    const yS = luma255(pixels, idxS, scale);
    const yW = luma255(pixels, idxW, scale);
    const yE = luma255(pixels, idxE, scale);
    const yNW = luma255(pixels, idxN - stride, scale);
    const yNE = luma255(pixels, idxN + stride, scale);
    const ySW = luma255(pixels, idxS - stride, scale);
    const ySE = luma255(pixels, idxS + stride, scale);

    const gx = ((yNE + 2 * yE + ySE) - (yNW + 2 * yW + ySW)) * 0.25;
    const gy = ((ySW + 2 * yS + ySE) - (yNW + 2 * yN + yNE)) * 0.25;
    edgeSum += Math.hypot(gx, gy);
    sumGx += Math.abs(gx);
    sumGy += Math.abs(gy);
    sumD1 += Math.abs(ySE - yNW);
    sumD2 += Math.abs(ySW - yNE);

    // Overshoot halo detection across true step edges (requires 2px margin).
    if (x >= 2 && x <= width - 3) {
      const yW2 = luma255(pixels, idx - 2 * stride, scale);
      const yE2 = luma255(pixels, idx + 2 * stride, scale);
      if (Math.abs(yE2 - yW2) >= 20) {
        stepCount++;
        const lo = Math.min(yW2, yE2), hiP = Math.max(yW2, yE2);
        haloSum += Math.max(0, y - hiP, lo - y);
      }
    }
    if (yPos >= 2 && yPos <= height - 3) {
      const yN2 = luma255(pixels, idx - 2 * rowStep, scale);
      const yS2 = luma255(pixels, idx + 2 * rowStep, scale);
      if (Math.abs(yS2 - yN2) >= 20) {
        stepCount++;
        const lo = Math.min(yN2, yS2), hiP = Math.max(yN2, yS2);
        haloSum += Math.max(0, y - hiP, lo - y);
      }
    }
  }

  const axisRatio = Math.max(sumGx, sumGy) / Math.max(1e-6, Math.min(sumGx, sumGy));
  const diagRatio = Math.max(sumD1, sumD2) / Math.max(1e-6, Math.min(sumD1, sumD2));
  const directionalRatio = round2(Math.min(99.9, Math.max(axisRatio, diagRatio)));
  const haloScore = stepCount > 0 ? round2(haloSum / stepCount) : 0;

  return {
    count,
    edgeStrength: round2(edgeSum / count),
    haloScore,
    directionalRatio,
    clipHighPct: round2((clipHigh * 100) / count),
    clipLowPct: round2((clipLow * 100) / count)
  };
}

function splitUnpinnedCoords(pixels, width, stride, coords, scale, minSamples) {
  if (coords.length < minSamples * 2) return { flatCoords: coords, detailCoords: coords };
  const rowStep = width * stride;
  const grads = new Array(coords.length);
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i];
    const idx = p * stride;
    const gx = luma255(pixels, idx + stride, scale) - luma255(pixels, idx - stride, scale);
    const gy = luma255(pixels, idx + rowStep, scale) - luma255(pixels, idx - rowStep, scale);
    grads[i] = { p, g: Math.abs(gx) + Math.abs(gy) };
  }
  grads.sort((a, b) => a.g - b.g);
  const flatEnd = Math.max(minSamples, Math.floor(grads.length * 0.5));
  const detailStart = Math.min(grads.length - minSamples, Math.floor(grads.length * 0.5));
  return {
    flatCoords: grads.slice(0, flatEnd).map(x => x.p),
    detailCoords: grads.slice(detailStart).map(x => x.p)
  };
}

export function measureRegionDetailQa(basePixels, candPixels, width, height, stride, obj, { minSamples = 64, patchRadius = 24 } = {}) {
  validateImageArgs(basePixels, width, height, stride, 'basePixels');
  validateImageArgs(candPixels, width, height, stride, 'candPixels');
  if (basePixels.BYTES_PER_ELEMENT !== candPixels.BYTES_PER_ELEMENT) {
    throw Error('底图与候选图位深不一致 / Base and candidate bit depth mismatch');
  }
  const [normalized] = normalizeRegionList([obj]);
  const scale = basePixels.BYTES_PER_ELEMENT === 2 ? (255 / 65535) : 1;
  const mask = rasterizeRegionMask(normalized, width, height, { lockMode: true });

  const flatPin = normalized.detail?.flatSample || null;
  const detailPin = normalized.detail?.detailSample || null;

  let flatCoords = null;
  let detailCoords = null;

  if (flatPin || detailPin) {
    const interior = (!flatPin || !detailPin) ? collectSampleCoords(mask, width, height, null, patchRadius) : null;
    flatCoords = flatPin ? collectSampleCoords(mask, width, height, flatPin, patchRadius) : interior;
    detailCoords = detailPin ? collectSampleCoords(mask, width, height, detailPin, patchRadius) : interior;
  } else {
    const interior = collectSampleCoords(mask, width, height, null, patchRadius);
    const split = splitUnpinnedCoords(basePixels, width, stride, interior, scale, minSamples);
    flatCoords = split.flatCoords;
    detailCoords = split.detailCoords;
  }

  const flatCount = flatCoords.length;
  const detailCount = detailCoords.length;
  const minCount = Math.min(flatCount, detailCount);

  if (minCount < minSamples) {
    return {
      status: 'insufficient',
      sampleCount: minCount,
      flat: null,
      detail: null,
      before: null,
      after: null,
      detailRetainedPct: null,
      blurHint: 'insufficient',
      vetoSuggested: false,
      vetoReason: ''
    };
  }

  const baseFlat = measureFlatStats(basePixels, width, stride, flatCoords, scale);
  const candFlat = measureFlatStats(candPixels, width, stride, flatCoords, scale);
  const baseDetail = measureDetailStats(basePixels, width, height, stride, detailCoords, scale);
  const candDetail = measureDetailStats(candPixels, width, height, stride, detailCoords, scale);

  const detailRetainedPct = baseDetail.edgeStrength >= 1.0
    ? round1((candDetail.edgeStrength * 100) / baseDetail.edgeStrength)
    : null;

  let blurHint = 'ok';
  if (candDetail.haloScore >= 6 || (candDetail.haloScore - baseDetail.haloScore >= 3 && candDetail.haloScore >= 3)) {
    blurHint = 'possible_oversharpen';
  } else if (candDetail.directionalRatio >= 2.8 && candDetail.edgeStrength >= 1.0) {
    blurHint = 'possible_motion_blur';
  } else if (candDetail.edgeStrength < 4.5 || (detailRetainedPct !== null && detailRetainedPct < 80)) {
    blurHint = 'possible_softness';
  }

  const noiseDropped = candFlat.lumaNoise < baseFlat.lumaNoise;
  const vetoSuggested = Boolean(noiseDropped && detailRetainedPct !== null && detailRetainedPct < 88);
  const vetoReason = vetoSuggested
    ? `噪声从 ${baseFlat.lumaNoise} 降至 ${candFlat.lumaNoise}，但细节保留率仅 ${detailRetainedPct}%（< 88%），建议否决或提高纹理保护 / Noise dropped while detail retention fell below 88%; consider vetoing or raising textureProtect.`
    : '';

  return {
    status: 'ok',
    sampleCount: minCount,
    flat: candFlat,
    detail: candDetail,
    before: { flat: baseFlat, detail: baseDetail },
    after: { flat: candFlat, detail: candDetail },
    detailRetainedPct,
    blurHint,
    vetoSuggested,
    vetoReason
  };
}

function tightMaskBounds(mask) {
  const { left, top, w, h, alpha } = mask;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (alpha[row + x] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0) return null;
  return { x0: left + x0, y0: top + y0, x1: left + x1 + 1, y1: top + y1 + 1 };
}

function buildPatch16(pixels, width, stride, bLeft, bTop, bw, bh, is16) {
  const out = new Uint16Array(bw * bh * 3);
  for (let ly = 0; ly < bh; ly++) {
    const imgRow = ((bTop + ly) * width + bLeft) * stride;
    const dstRow = ly * bw * 3;
    for (let lx = 0; lx < bw; lx++) {
      const s = imgRow + lx * stride;
      const d = dstRow + lx * 3;
      if (is16) {
        out[d] = pixels[s];
        out[d + 1] = pixels[s + 1];
        out[d + 2] = pixels[s + 2];
      } else {
        out[d] = Math.round(pixels[s] * 257);
        out[d + 1] = Math.round(pixels[s + 1] * 257);
        out[d + 2] = Math.round(pixels[s + 2] * 257);
      }
    }
  }
  return out;
}

export function applyRegionDetailEdits(
  basePixels,
  cleanPixels,
  width,
  height,
  stride,
  rawObjects,
  { genre = 'general', baseMeta = null, fullImageReference = false } = {}
) {
  const t0 = nowMs();
  validateImageArgs(basePixels, width, height, stride, 'basePixels');
  validateImageArgs(cleanPixels, width, height, stride, 'cleanPixels');
  if (basePixels.BYTES_PER_ELEMENT !== cleanPixels.BYTES_PER_ELEMENT) {
    throw Error('底图与降噪图位深不一致 / Base and clean bit depth mismatch');
  }

  const is16 = basePixels instanceof Uint16Array;
  const out = is16 ? new Uint16Array(basePixels) : new Uint8ClampedArray(basePixels);
  const objects = normalizeRegionList(rawObjects || []);
  const safeGenre = VALID_GENRES.has(genre) ? genre : 'general';
  const overlapReport = detectRegionOverlaps(objects, width, height);
  const warnings = [];
  if (baseMeta?.denoise) warnings.push('already_denoised');

  const lock = buildLockMask(objects, width, height);
  const lockMask = lock?.mask || null;
  const lockedPixels = lock?.lockedPixels || 0;

  const active = objects
    .filter(isDetailActiveObject)
    .map(obj => ({ obj, eff: effectiveDetailParams(obj) }))
    .sort((a, b) => (a.eff.overlapOrder - b.eff.overlapOrder) || (a.obj.id - b.obj.id));

  if (!active.length) {
    return {
      pixels: out,
      summary: {
        appliedCount: 0,
        lockedPixels,
        doubleDenoisePrevented: 0,
        overlapReport,
        warnings,
        elapsedMs: round2(nowMs() - t0),
        peakRssMb: readRssMb()
      }
    };
  }

  // Pre-rasterize active masks and compute union active bounds to avoid full-image tracking buffers.
  const compiled = [];
  let uLeft = width, uTop = height, uRight = 0, uBottom = 0;
  let anyBlend = false;
  for (const item of active) {
    const mask = rasterizeRegionMask(item.obj, width, height, { lockMode: false });
    const bounds = tightMaskBounds(mask);
    if (!bounds) continue;
    if (bounds.x0 < uLeft) uLeft = bounds.x0;
    if (bounds.y0 < uTop) uTop = bounds.y0;
    if (bounds.x1 > uRight) uRight = bounds.x1;
    if (bounds.y1 > uBottom) uBottom = bounds.y1;
    if (item.eff.overlapPolicy === 'blend') anyBlend = true;
    compiled.push({ ...item, mask, bounds });
  }

  if (!compiled.length) {
    return {
      pixels: out,
      summary: {
        appliedCount: 0,
        lockedPixels,
        doubleDenoisePrevented: 0,
        overlapReport,
        warnings,
        elapsedMs: round2(nowMs() - t0),
        peakRssMb: readRssMb()
      }
    };
  }

  const uw = uRight - uLeft;
  const uh = uBottom - uTop;
  // 0 = untouched, 1 = priority-owned, 2 = single-pass blend group
  const policyMap = new Uint8Array(uw * uh);
  const weightSum = anyBlend ? new Float32Array(uw * uh) : null;
  const maxCover = anyBlend ? new Float32Array(uw * uh) : null;
  const accRGB = anyBlend ? new Float32Array(uw * uh * 3) : null;

  let appliedCount = 0;
  let doubleDenoisePrevented = 0;
  const pad = 2;

  const to16Val = v => (is16 ? v : Math.round(v * 257));
  const from16Val = v => (is16
    ? Math.max(0, Math.min(65535, Math.round(v)))
    : Math.max(0, Math.min(255, Math.round(v / 257))));

  for (const { eff, mask, bounds } of compiled) {
    const bLeft = fullImageReference ? 0 : Math.max(0, bounds.x0 - pad);
    const bTop = fullImageReference ? 0 : Math.max(0, bounds.y0 - pad);
    const bRight = fullImageReference ? width : Math.min(width, bounds.x1 + pad);
    const bBottom = fullImageReference ? height : Math.min(height, bounds.y1 + pad);
    const bw = bRight - bLeft;
    const bh = bBottom - bTop;
    const bRowStride = bw * 3;

    const base16 = buildPatch16(basePixels, width, stride, bLeft, bTop, bw, bh, is16);
    const clean16 = buildPatch16(cleanPixels, width, stride, bLeft, bTop, bw, bh, is16);
    const mixed16 = new Uint16Array(base16);

    const baseMix = eff.denoiseMix / 100;
    const protectScale = 0.4 + 1.2 * (eff.textureProtect / 100);

    if (baseMix > 0) {
      for (let ly = 1; ly < bh - 1; ly++) {
        const py = bTop + ly;
        if (py <= 0 || py >= height - 1) continue;
        const rowOffset = ly * bRowStride;
        for (let lx = 1; lx < bw - 1; lx++) {
          const px = bLeft + lx;
          if (px <= 0 || px >= width - 1) continue;
          const idx16 = rowOffset + lx * 3;
          const keep = detailWeight(base16, idx16, bRowStride, safeGenre);
          const keepFactor = Math.min(1, keep * protectScale);
          const w = baseMix * (1 - keepFactor);
          if (w <= 0) continue;
          const inv = 1 - w;
          mixed16[idx16] = Math.round(base16[idx16] * inv + clean16[idx16] * w);
          mixed16[idx16 + 1] = Math.round(base16[idx16 + 1] * inv + clean16[idx16 + 1] * w);
          mixed16[idx16 + 2] = Math.round(base16[idx16 + 2] * inv + clean16[idx16 + 2] * w);
        }
      }
    }

    const isBlend = eff.overlapPolicy === 'blend';
    let touchedPixels = 0;

    for (let py = bounds.y0; py < bounds.y1; py++) {
      const mRow = (py - mask.top) * mask.w;
      const ly = py - bTop;
      const pRow16 = ly * bRowStride;
      const imgRow = py * width;
      const uRow = (py - uTop) * uw;
      const interiorY = py > 0 && py < height - 1;

      for (let px = bounds.x0; px < bounds.x1; px++) {
        const aByte = mask.alpha[mRow + (px - mask.left)];
        if (!aByte) continue;
        const imgP = imgRow + px;
        if (lockMask && lockMask[imgP] === 255) continue;

        const uIdx = uRow + (px - uLeft);
        const ownerState = policyMap[uIdx];
        if (ownerState === 1 || (ownerState === 2 && !isBlend)) {
          doubleDenoisePrevented++;
          continue;
        }

        const lx = px - bLeft;
        const idx16 = pRow16 + lx * 3;
        let cr = mixed16[idx16];
        let cg = mixed16[idx16 + 1];
        let cb = mixed16[idx16 + 2];
        if (eff.edgeLift > 0 && interiorY && px > 0 && px < width - 1) {
          const delta = edgeLift(mixed16, idx16, bRowStride, eff.edgeLift);
          if (delta !== 0) {
            cr = Math.max(0, Math.min(65535, Math.round(cr + delta)));
            cg = Math.max(0, Math.min(65535, Math.round(cg + delta)));
            cb = Math.max(0, Math.min(65535, Math.round(cb + delta)));
          }
        }

        const a = aByte / 255;
        touchedPixels++;

        if (isBlend) {
          if (ownerState === 2) doubleDenoisePrevented++;
          policyMap[uIdx] = 2;
          weightSum[uIdx] += a;
          if (a > maxCover[uIdx]) maxCover[uIdx] = a;
          const aIdx = uIdx * 3;
          accRGB[aIdx] += cr * a;
          accRGB[aIdx + 1] += cg * a;
          accRGB[aIdx + 2] += cb * a;
        } else {
          policyMap[uIdx] = 1;
          const dstIdx = imgP * stride;
          if (aByte === 255) {
            out[dstIdx] = from16Val(cr);
            out[dstIdx + 1] = from16Val(cg);
            out[dstIdx + 2] = from16Val(cb);
          } else {
            const inv = 1 - a;
            out[dstIdx] = from16Val(to16Val(basePixels[dstIdx]) * inv + cr * a);
            out[dstIdx + 1] = from16Val(to16Val(basePixels[dstIdx + 1]) * inv + cg * a);
            out[dstIdx + 2] = from16Val(to16Val(basePixels[dstIdx + 2]) * inv + cb * a);
          }
        }
      }
    }

    if (touchedPixels > 0) appliedCount++;
  }

  // Finalize single-pass blend pixels against untouched basePixels.
  if (anyBlend) {
    for (let uy = 0; uy < uh; uy++) {
      const uRow = uy * uw;
      const imgRow = (uTop + uy) * width + uLeft;
      for (let ux = 0; ux < uw; ux++) {
        const uIdx = uRow + ux;
        if (policyMap[uIdx] !== 2) continue;
        const sumA = weightSum[uIdx];
        if (sumA <= 0) continue;
        // Use maximum single-layer coverage (not additive sum) so overlapping feathered masks never amplify denoise.
        const cover = maxCover[uIdx];
        const inv = 1 - cover;
        const aIdx = uIdx * 3;
        const br = accRGB[aIdx] / sumA;
        const bg = accRGB[aIdx + 1] / sumA;
        const bb = accRGB[aIdx + 2] / sumA;
        const dstIdx = (imgRow + ux) * stride;
        out[dstIdx] = from16Val(to16Val(basePixels[dstIdx]) * inv + br * cover);
        out[dstIdx + 1] = from16Val(to16Val(basePixels[dstIdx + 1]) * inv + bg * cover);
        out[dstIdx + 2] = from16Val(to16Val(basePixels[dstIdx + 2]) * inv + bb * cover);
      }
    }
  }

  // Final hard invariant: every locked pixel matches basePixels bit-for-bit.
  if (lockMask) {
    for (let p = 0, i = 0; p < lockMask.length; p++, i += stride) {
      if (lockMask[p] === 255) {
        out[i] = basePixels[i];
        out[i + 1] = basePixels[i + 1];
        out[i + 2] = basePixels[i + 2];
      }
    }
  }

  if (overlapReport.pairs.some(p => p.type === 'lock_override')) warnings.push('lock_override');
  if (doubleDenoisePrevented > 0) warnings.push('double_denoise_prevented');

  return {
    pixels: out,
    summary: {
      appliedCount,
      lockedPixels,
      doubleDenoisePrevented,
      overlapReport,
      warnings,
      elapsedMs: round2(nowMs() - t0),
      peakRssMb: readRssMb()
    }
  };
}
