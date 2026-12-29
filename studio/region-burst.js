// v2.8 Local burst region re-localization engine (zero downloads, cross-platform).
// Uses perceptual opponent space (L, a, b) on a 160x160 working grid with
// 4-connected-component labeling, relative lock-region re-localization,
// optional U2-NetP subject prior, and strict safety gates for mismatches.
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import {
  REGION_BURST_BATCH_SCHEMA,
  MAX_BURST_FRAMES,
  normalizeRegionTemplate,
  pickRepresentativeFrames,
  computeBurstSummary,
  buildBurstFrameRegions
} from './ui/region-burst.js';
import {
  rasterizeRegionMask,
  isLockedObject,
  encodeMaskBytes
} from './ui/regions.js';

export const BURST_MODEL_ID = 'local-cc-v1';
const WORK_MAX_SIDE = 160;
const AUTO_CONFIDENCE_FLOOR = 0.68;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const roundTo = (v, d) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

function rgbToOpp(r, g, b) {
  const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) * 100;
  const a = (r - g) * 100;
  const bl = (0.5 * (r + g) - b) * 100;
  return [l, a, bl];
}

function oppDist(l1, a1, b1, l2, a2, b2) {
  const dl = l1 - l2;
  const da = a1 - a2;
  const db = b1 - b2;
  return Math.sqrt(dl * dl + 1.35 * (da * da + db * db));
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const sorted = Float32Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function inferRole(name, locked) {
  if (locked) return 'lock';
  if (/\bsky\b|天空|云层|蓝天|阴天/i.test(name || '')) return 'sky';
  if (/\b(?:background|bg|backdrop)\b|背景|环境/i.test(name || '')) return 'background';
  return 'subject';
}

async function decodeWorkingGrid(imagePath) {
  const { data, info } = await sharp(imagePath, { ignoreIcc: true })
    .autoOrient()
    .resize(WORK_MAX_SIDE, WORK_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const ch = info.channels;
  const total = w * h;
  const bytesPerSample = data.length / Math.max(1, total * ch);
  const is16 = bytesPerSample === 2;
  const samples = is16
    ? new Uint16Array(data.buffer, data.byteOffset, total * ch)
    : data;
  const invMax = is16 ? 1 / 65535 : 1 / 255;

  const L = new Float32Array(total);
  const A = new Float32Array(total);
  const B = new Float32Array(total);
  for (let i = 0, p = 0; i < total; i++, p += ch) {
    const r = samples[p] * invMax;
    const g = samples[p + 1] * invMax;
    const b = samples[p + 2] * invMax;
    const [l, a, bl] = rgbToOpp(r, g, b);
    L[i] = l;
    A[i] = a;
    B[i] = bl;
  }

  const grad = new Float32Array(total);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const dxL = L[i + 1] - L[i - 1], dyL = L[i + w] - L[i - w];
      const dxA = A[i + 1] - A[i - 1], dyA = A[i + w] - A[i - w];
      const dxB = B[i + 1] - B[i - 1], dyB = B[i + w] - B[i - w];
      grad[i] = 0.5 * Math.sqrt(dxL * dxL + dyL * dyL + 0.6 * (dxA * dxA + dyA * dyA + dxB * dxB + dyB * dyB));
    }
  }

  return { w, h, L, A, B, grad };
}

function computeSceneDescriptor(grid) {
  const { w, h, L, A, B } = grid;
  const total = Math.max(1, w * h);
  let sumL = 0, sumL2 = 0, sumC = 0;
  const bins = new Float64Array(8);
  let hueWeight = 0;

  for (let i = 0; i < total; i++) {
    const l = L[i], a = A[i], b = B[i];
    sumL += l;
    sumL2 += l * l;
    const c = Math.sqrt(a * a + b * b);
    sumC += c;
    if (c > 5) {
      const ang = Math.atan2(b, a);
      const bin = Math.min(7, Math.floor(((ang + Math.PI) / (2 * Math.PI)) * 8));
      bins[bin] += c;
      hueWeight += c;
    }
  }

  const lumaMean = sumL / total;
  const lumaStd = Math.sqrt(Math.max(0, sumL2 / total - lumaMean * lumaMean));
  const chromaMean = sumC / total;
  const hueHist = Array.from(bins, v => (hueWeight > total * 0.4 ? roundTo(v / hueWeight, 4) : 0));

  return {
    lumaMean: roundTo(lumaMean, 2),
    lumaStd: roundTo(lumaStd, 2),
    chromaMean: roundTo(chromaMean, 2),
    hueHist
  };
}

function estimateBorderOpp(grid) {
  const { w, h, L, A, B } = grid;
  const lVals = [];
  const aVals = [];
  const bVals = [];
  const step = Math.max(1, Math.floor(Math.max(w, h) / 48));
  for (let x = 0; x < w; x += step) {
    for (const y of [0, Math.min(h - 1, 1), h - 1]) {
      const i = y * w + x;
      lVals.push(L[i]); aVals.push(A[i]); bVals.push(B[i]);
    }
  }
  for (let y = 0; y < h; y += step) {
    for (const x of [0, Math.min(w - 1, 1), w - 1]) {
      const i = y * w + x;
      lVals.push(L[i]); aVals.push(A[i]); bVals.push(B[i]);
    }
  }
  return [medianOf(lVals), medianOf(aVals), medianOf(bVals)];
}

function extractHullPolygonFromIndices(indices, w, h, minX, minY, maxX, maxY) {
  // Expand each pixel (x, y) to its full unit cell [x, x+1] x [y, y+1] so diagonal
  // hull edges strictly enclose every detected pixel without clipping outer corners.
  let minSum = Infinity, maxSum = -Infinity, minDiff = Infinity, maxDiff = -Infinity;
  for (let k = 0; k < indices.length; k++) {
    const idx = indices[k];
    const y = Math.floor(idx / w);
    const x = idx - y * w;
    if (x + y < minSum) minSum = x + y;
    if ((x + 1) + (y + 1) > maxSum) maxSum = (x + 1) + (y + 1);
    if (x - (y + 1) < minDiff) minDiff = x - (y + 1);
    if ((x + 1) - y > maxDiff) maxDiff = (x + 1) - y;
  }
  const x0 = minX, x1 = Math.min(w, maxX + 1);
  const y0 = minY, y1 = Math.min(h, maxY + 1);
  const pts = [
    [clamp(minSum - y0, x0, x1), y0],
    [clamp(maxDiff + y0, x0, x1), y0],
    [x1, clamp(x1 - maxDiff, y0, y1)],
    [x1, clamp(maxSum - x1, y0, y1)],
    [clamp(maxSum - y1, x0, x1), y1],
    [clamp(minDiff + y1, x0, x1), y1],
    [x0, clamp(x0 - minDiff, y0, y1)],
    [x0, clamp(minSum - x0, y0, y1)]
  ];
  const dedup = [];
  for (const [px, py] of pts) {
    const u = roundTo(clamp(px / w, 0, 1), 6);
    const v = roundTo(clamp(py / h, 0, 1), 6);
    const prev = dedup.at(-1);
    if (!prev || Math.abs(prev[0] - u) > 1e-5 || Math.abs(prev[1] - v) > 1e-5) {
      dedup.push([u, v]);
    }
  }
  if (dedup.length > 2) {
    const first = dedup[0], last = dedup.at(-1);
    if (Math.abs(first[0] - last[0]) <= 1e-5 && Math.abs(first[1] - last[1]) <= 1e-5) dedup.pop();
  }
  if (dedup.length >= 3) return dedup;
  const u0 = roundTo(clamp(x0 / w, 0, 1), 6);
  const v0 = roundTo(clamp(y0 / h, 0, 1), 6);
  const u1 = roundTo(clamp(Math.max(x0 + 1, x1) / w, 0, 1), 6);
  const v1 = roundTo(clamp(Math.max(y0 + 1, y1) / h, 0, 1), 6);
  return [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
}

function bboxIoU(a, b) {
  const ix0 = Math.max(a.minX, b.minX);
  const iy0 = Math.max(a.minY, b.minY);
  const ix1 = Math.min(a.maxX, b.maxX);
  const iy1 = Math.min(a.maxY, b.maxY);
  if (ix1 < ix0 || iy1 < iy0) return 0;
  const inter = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
  const areaA = (a.maxX - a.minX + 1) * (a.maxY - a.minY + 1);
  const areaB = (b.maxX - b.minX + 1) * (b.maxY - b.minY + 1);
  return inter / Math.max(1, areaA + areaB - inter);
}

// 4-connected-component labeling inside an optional sub-rectangle.
function findComponents4(mask, w, h, rx0 = 0, ry0 = 0, rx1 = w - 1, ry1 = h - 1, minPixels = 4) {
  const visited = new Uint8Array(w * h);
  const comps = [];
  const queue = [];

  for (let y = ry0; y <= ry1; y++) {
    const row = y * w;
    for (let x = rx0; x <= rx1; x++) {
      const start = row + x;
      if (!mask[start] || visited[start]) continue;
      visited[start] = 1;
      queue.length = 0;
      queue.push(start);
      let head = 0;
      const pixels = [];
      let minX = x, maxX = x, minY = y, maxY = y;
      let sumX = 0, sumY = 0;

      while (head < queue.length) {
        const idx = queue[head++];
        pixels.push(idx);
        const py = Math.floor(idx / w);
        const px = idx - py * w;
        sumX += px + 0.5;
        sumY += py + 0.5;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;

        if (px > rx0 && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue.push(idx - 1); }
        if (px < rx1 && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue.push(idx + 1); }
        if (py > ry0 && mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; queue.push(idx - w); }
        if (py < ry1 && mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; queue.push(idx + w); }
      }

      if (pixels.length < minPixels) continue;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      comps.push({
        pixels,
        area: pixels.length,
        areaRatio: pixels.length / (w * h),
        minX, maxX, minY, maxY,
        bw, bh,
        aspect: bw / Math.max(1, bh),
        cx: sumX / (pixels.length * w),
        cy: sumY / (pixels.length * h),
        touchesBorder: minX === 0 || minY === 0 || maxX === w - 1 || maxY === h - 1
      });
    }
  }
  return comps;
}

export async function extractAnchorFeatures(imagePath, regions = []) {
  const grid = await decodeWorkingGrid(imagePath);
  const { w, h, L, A, B, grad } = grid;
  const scene = computeSceneDescriptor(grid);
  const enabled = (regions || []).filter(r => r && r.enabled !== false);

  // Rasterize all lock masks first so parent foreground descriptors can stay pure
  // even when a bright stencil sits inside a dark fuselage.
  const combinedLockMask = new Uint8Array(w * h);
  const rawMasks = new Map();
  for (const obj of enabled) {
    const raster = rasterizeRegionMask(obj, w, h, { lockMode: true });
    rawMasks.set(obj.id, raster);
    if (isLockedObject(obj)) {
      for (let y = 0; y < raster.h; y++) {
        const dstRow = (raster.top + y) * w + raster.left;
        const srcRow = y * raster.w;
        for (let x = 0; x < raster.w; x++) {
          if (raster.alpha[srcRow + x] >= 128) combinedLockMask[dstRow + x] = 1;
        }
      }
    }
  }

  const objects = {};
  const parentCandidates = [];

  for (const obj of enabled) {
    const locked = isLockedObject(obj);
    const role = inferRole(obj.name, locked);
    const isBackground = role === 'sky' || role === 'background';
    const raster = rawMasks.get(obj.id);
    if (!raster || !raster.w || !raster.h) continue;

    let count = 0;
    let sumX = 0, sumY = 0;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    let sumEdge = 0;
    const sampleL = [], sampleA = [], sampleB = [];
    const pureL = [], pureA = [], pureB = [];

    for (let y = 0; y < raster.h; y++) {
      const py = raster.top + y;
      const srcRow = y * raster.w;
      for (let x = 0; x < raster.w; x++) {
        if (raster.alpha[srcRow + x] < 128) continue;
        const px = raster.left + x;
        const idx = py * w + px;
        count++;
        sumX += px + 0.5;
        sumY += py + 0.5;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        sumEdge += grad[idx];
        sampleL.push(L[idx]); sampleA.push(A[idx]); sampleB.push(B[idx]);
        if (!locked && !combinedLockMask[idx]) {
          pureL.push(L[idx]); pureA.push(A[idx]); pureB.push(B[idx]);
        }
      }
    }
    if (!count) continue;

    const usePure = !locked && !isBackground && pureL.length >= 20;
    const useL = usePure ? pureL : sampleL;
    const useA = usePure ? pureA : sampleA;
    const useB = usePure ? pureB : sampleB;

    const mL = medianOf(useL);
    const mA = medianOf(useA);
    const mB = medianOf(useB);
    let dist2Sum = 0;
    let lSum = 0, l2Sum = 0;
    for (let i = 0; i < useL.length; i++) {
      const d = oppDist(useL[i], useA[i], useB[i], mL, mA, mB);
      dist2Sum += d * d;
      lSum += useL[i];
      l2Sum += useL[i] * useL[i];
    }
    const spread = Math.sqrt(dist2Sum / useL.length);
    const meanL = lSum / useL.length;
    const contrast = Math.sqrt(Math.max(0, l2Sum / useL.length - meanL * meanL));
    const areaRatio = count / (w * h);
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const aspect = bw / Math.max(1, bh);
    const cx = sumX / (count * w);
    const cy = sumY / (count * h);

    const feat = {
      id: obj.id,
      role,
      isBackground,
      opp: [roundTo(mL, 2), roundTo(mA, 2), roundTo(mB, 2)],
      spread: roundTo(clamp(spread, 0, 120), 2),
      areaRatio: roundTo(areaRatio, 5),
      aspect: roundTo(clamp(aspect, 0.01, 100), 3),
      cx: roundTo(clamp(cx, 0, 1), 5),
      cy: roundTo(clamp(cy, 0, 1), 5),
      edgeDensity: roundTo(clamp(sumEdge / count, 0, 200), 2),
      contrast: roundTo(clamp(contrast, 0, 100), 2),
      relativeTo: null,
      relDx: 0,
      relDy: 0,
      relScale: 1
    };
    objects[obj.id] = feat;
    if (!locked && !isBackground) {
      parentCandidates.push({
        id: obj.id,
        areaRatio,
        cx, cy,
        nx0: minX / w, ny0: minY / h,
        nx1: (maxX + 1) / w, ny1: (maxY + 1) / h
      });
    }
  }

  // Link lock regions to their enclosing (or closest) non-lock, non-background parent.
  for (const feat of Object.values(objects)) {
    if (feat.role !== 'lock' || !parentCandidates.length) continue;
    const enclosing = parentCandidates.filter(p => {
      const pw = Math.max(0.02, p.nx1 - p.nx0);
      const ph = Math.max(0.02, p.ny1 - p.ny0);
      return feat.cx >= p.nx0 - 0.1 * pw && feat.cx <= p.nx1 + 0.1 * pw &&
             feat.cy >= p.ny0 - 0.1 * ph && feat.cy <= p.ny1 + 0.1 * ph;
    });
    const pool = enclosing.length ? enclosing : parentCandidates;
    pool.sort((a, b) => enclosing.length
      ? a.areaRatio - b.areaRatio
      : Math.hypot(a.cx - feat.cx, a.cy - feat.cy) - Math.hypot(b.cx - feat.cx, b.cy - feat.cy)
    );
    const parent = pool[0];
    feat.relativeTo = parent.id;
    feat.relDx = roundTo(clamp(feat.cx - parent.cx, -1, 1), 5);
    feat.relDy = roundTo(clamp(feat.cy - parent.cy, -1, 1), 5);
    feat.relScale = roundTo(clamp(Math.sqrt(feat.areaRatio / Math.max(parent.areaRatio, 1e-4)), 0, 10), 5);
  }

  return { scene, objects, width: w, height: h };
}

function isSceneMismatch(targetScene, anchorScene) {
  if (!anchorScene) return false;
  const dLuma = Math.abs(targetScene.lumaMean - anchorScene.lumaMean);
  const dStd = Math.abs(targetScene.lumaStd - anchorScene.lumaStd);
  const dChroma = Math.abs(targetScene.chromaMean - anchorScene.chromaMean);
  let hueDist = 0;
  if (targetScene.chromaMean > 6 && anchorScene.chromaMean > 6 &&
      Array.isArray(targetScene.hueHist) && Array.isArray(anchorScene.hueHist)) {
    let l1 = 0;
    for (let i = 0; i < 8; i++) l1 += Math.abs(targetScene.hueHist[i] - anchorScene.hueHist[i]);
    hueDist = 0.5 * l1;
  }
  return (
    dLuma > 28 ||
    dChroma > 18 ||
    hueDist > 0.65 ||
    (dLuma > 18 && dChroma > 11) ||
    (dLuma > 18 && dStd > 18)
  );
}

function computeOccluderAdjacency(comp, matchMask, grid, borderOpp, lockSigOppList) {
  const { w, h, L, A, B } = grid;
  const compSet = new Set(comp.pixels);
  const visitedExt = new Set();
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  let foreignEdges = 0;
  let totalEdges = 0;

  for (let k = 0; k < comp.pixels.length; k++) {
    const idx = comp.pixels[k];
    const y = Math.floor(idx / w);
    const x = idx - y * w;

    for (let d = 0; d < 4; d++) {
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      const ni = ny * w + nx;
      if (compSet.has(ni) || matchMask[ni]) continue;
      if (visitedExt.has(ni)) continue;
      visitedExt.add(ni);

      // Probe 2px and 3px outward along the boundary normal to skip 1px
      // anti-aliasing/resampling halos while still catching real occluders.
      const p2x = x + dx * 2, p2y = y + dy * 2;
      const p3x = x + dx * 3, p3y = y + dy * 3;
      const px = (p3x >= 0 && p3x < w && p3y >= 0 && p3y < h) ? p3x
        : (p2x >= 0 && p2x < w && p2y >= 0 && p2y < h) ? p2x : nx;
      const py = (p3x >= 0 && p3x < w && p3y >= 0 && p3y < h) ? p3y
        : (p2x >= 0 && p2x < w && p2y >= 0 && p2y < h) ? p2y : ny;
      const pi = py * w + px;
      if (compSet.has(pi) || matchMask[pi]) continue;

      totalEdges++;
      const dBg = oppDist(L[pi], A[pi], B[pi], borderOpp[0], borderOpp[1], borderOpp[2]);
      if (dBg < 16) continue;
      const isLockColor = lockSigOppList.some(lo => oppDist(L[pi], A[pi], B[pi], lo[0], lo[1], lo[2]) < 22);
      if (isLockColor) continue;
      foreignEdges++;
    }
  }
  return totalEdges > 0 ? foreignEdges / totalEdges : 0;
}

function scoreForegroundComponent(comp, sig, grid, subjectPrior) {
  const { L, A, B } = grid;
  let distSum = 0;
  let priorHits = 0;
  for (let k = 0; k < comp.pixels.length; k++) {
    const idx = comp.pixels[k];
    distSum += oppDist(L[idx], A[idx], B[idx], sig.opp[0], sig.opp[1], sig.opp[2]);
    if (subjectPrior && subjectPrior[idx] >= 128) priorHits++;
  }
  const meanDist = distSum / comp.pixels.length;
  const tol = Math.max(11, Math.min(28, sig.spread * 2.1 + 9));
  const colorScore = clamp(1 - meanDist / (tol * 1.8), 0, 1);

  const aspectRatio = Math.max(comp.aspect / Math.max(0.01, sig.aspect), sig.aspect / Math.max(0.01, comp.aspect));
  const aspectScore = clamp(1 - (aspectRatio - 1) / 2.2, 0, 1);

  const areaScale = comp.areaRatio / Math.max(1e-4, sig.areaRatio);
  let scaleScore = 0;
  if (areaScale >= 0.20 && areaScale <= 4.5) {
    const logErr = Math.abs(Math.log(areaScale));
    scaleScore = clamp(1 - logErr / Math.log(4.5), 0, 1);
  } else {
    return { score: 0, colorScore, aspectScore, scaleScore: 0, aspectRatio, areaScale };
  }

  let score = 0.50 * colorScore + 0.28 * aspectScore + 0.22 * scaleScore;
  if (subjectPrior) {
    const priorFrac = priorHits / comp.pixels.length;
    score = clamp(score * (0.72 + 0.35 * priorFrac), 0, 1);
  }
  return { score, colorScore, aspectScore, scaleScore, aspectRatio, areaScale };
}

function buildLockEnclosureFlags(parentMask, w, h, rx0, ry0, rx1, ry1) {
  const enclosed = new Uint8Array(w * h);
  for (let y = ry0; y <= ry1; y++) {
    const row = y * w;
    for (let x = rx0; x <= rx1; x++) {
      const idx = row + x;
      if (parentMask[idx]) { enclosed[idx] = 4; continue; }
      let hits = 0;
      for (let lx = x - 1; lx >= rx0; lx--) { if (parentMask[row + lx]) { hits++; break; } }
      for (let rx = x + 1; rx <= rx1; rx++) { if (parentMask[row + rx]) { hits++; break; } }
      for (let uy = y - 1; uy >= ry0; uy--) { if (parentMask[uy * w + x]) { hits++; break; } }
      for (let dy = y + 1; dy <= ry1; dy++) { if (parentMask[dy * w + x]) { hits++; break; } }
      enclosed[idx] = hits;
    }
  }
  return enclosed;
}

function buildBackgroundComplement(bgObj, grid, fgMask, fgUnionBox, borderOpp) {
  const { w, h, L, A, B } = grid;
  const sig = bgObj.sig;
  const refOpp = sig ? sig.opp : borderOpp;
  const tol = sig ? Math.max(18, Math.min(40, sig.spread * 2.5 + 16)) : 32;

  const maskBytes = new Uint8Array(w * h);
  let fgCount = 0;
  let sumX = 0, sumY = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      // Keep strict 1px clearance around matched foreground & lock pixels.
      let nearFg = fgMask[idx] === 1;
      if (!nearFg) {
        if (x > 0 && fgMask[idx - 1]) nearFg = true;
        else if (x < w - 1 && fgMask[idx + 1]) nearFg = true;
        else if (y > 0 && fgMask[idx - w]) nearFg = true;
        else if (y < h - 1 && fgMask[idx + w]) nearFg = true;
      }
      if (nearFg) continue;
      if (oppDist(L[idx], A[idx], B[idx], refOpp[0], refOpp[1], refOpp[2]) <= tol) {
        maskBytes[idx] = 255;
        fgCount++;
        sumX += x + 0.5;
        sumY += y + 0.5;
      }
    }
  }

  // Non-overlapping complement strips around the foreground union box for clean preview & export.
  const polygons = [];
  if (!fgUnionBox) {
    polygons.push([[0, 0], [1, 0], [1, 1], [0, 1]]);
  } else {
    const x0 = clamp(fgUnionBox.minX / w, 0, 1);
    const y0 = clamp(fgUnionBox.minY / h, 0, 1);
    const x1 = clamp((fgUnionBox.maxX + 1) / w, 0, 1);
    const y1 = clamp((fgUnionBox.maxY + 1) / h, 0, 1);
    const pushRect = (u0, v0, u1, v1) => {
      if (u1 - u0 > 0.01 && v1 - v0 > 0.01) {
        const ru0 = roundTo(u0, 6), rv0 = roundTo(v0, 6);
        const ru1 = roundTo(u1, 6), rv1 = roundTo(v1, 6);
        polygons.push([[ru0, rv0], [ru1, rv0], [ru1, rv1], [ru0, rv1]]);
      }
    };
    pushRect(0, 0, 1, y0);
    pushRect(0, y1, 1, 1);
    pushRect(0, y0, x0, y1);
    pushRect(x1, y0, 1, y1);
    if (!polygons.length) pushRect(0, 0, 1, 0.05);
  }

  const minBgPixels = Math.max(16, Math.round(w * h * 0.02));
  if (fgCount < minBgPixels || w < 8 || h < 8) return null;
  const seed = [
    roundTo(clamp(sumX / (fgCount * w), 0, 1), 6),
    roundTo(clamp(sumY / (fgCount * h), 0, 1), 6)
  ];
  return {
    id: bgObj.tObj.id,
    polygons,
    clickMask: {
      width: w,
      height: h,
      bytesB64: encodeMaskBytes(maskBytes),
      seed,
      source: 'click-local',
      confidence: 0.9,
      coverage: roundTo(clamp((fgCount * 100) / (w * h), 0, 100), 1)
    }
  };
}

async function loadSubjectPrior(subjectMaskPath, w, h) {
  if (!subjectMaskPath) return null;
  try {
    const { data } = await sharp(subjectMaskPath, { ignoreIcc: true })
      .resize(w, h, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (data.length !== w * h) return null;
    return data;
  } catch {
    return null;
  }
}

export async function localizeFrameAgainstTemplate(framePath, template, anchorFeatures = null, opts = {}) {
  const started = performance.now();
  const tmpl = normalizeRegionTemplate(template);
  const grid = await decodeWorkingGrid(framePath);
  const { w, h, L, A, B } = grid;
  const targetScene = computeSceneDescriptor(grid);
  const anchorScene = anchorFeatures?.scene || tmpl.sceneSignature || null;
  const borderOpp = estimateBorderOpp(grid);

  const subjectPrior = opts.subjectMaskPath ? await loadSubjectPrior(opts.subjectMaskPath, w, h) : null;
  const usedPrior = Boolean(subjectPrior);
  const maskSource = usedPrior ? 'u2netp-prior' : 'perceptual-cc';
  const model = usedPrior ? 'local-cc+u2netp' : BURST_MODEL_ID;

  const flags = {
    lockLost: false,
    ambiguous: false,
    occluded: false,
    subjectMissing: false,
    sceneMismatch: false
  };
  const reasons = [];
  if (opts.subjectMaskPath && !usedPrior) reasons.push('u2netp_prior_unavailable');

  const finish = ({ status, confidence, objects, previewPolygons, missingIds = [] }) => ({
    frameId: opts.frameId ?? null,
    ...(opts.frameName ? { frameName: String(opts.frameName).slice(0, 120) } : {}),
    ...(opts.sourceSha256 ? { sourceSha256: opts.sourceSha256 } : {}),
    ...(Number.isInteger(opts.planDraftRev) ? { planDraftRev: opts.planDraftRev } : {}),
    status,
    confidence: roundTo(clamp(confidence, 0, 1), 3),
    maskSource,
    model,
    elapsedMs: roundTo(Math.max(0, performance.now() - started), 1),
    flags,
    reasons: [...new Set(reasons)],
    objects,
    previewPolygons,
    ...(missingIds.length && { missingIds }),
    ...(opts.userSkipped ? { userSkipped: true } : {})
  });

  // 1. Foreign scene gate (prefer template saved sceneSignature so stale anchor drafts never override it)
  const effectiveAnchorScene = tmpl.sceneSignature || anchorScene;
  if (isSceneMismatch(targetScene, effectiveAnchorScene)) {
    flags.sceneMismatch = true;
    reasons.push('scene_mismatch');
    return finish({ status: 'unmatched', confidence: 0.05, objects: [], previewPolygons: [] });
  }

  // Resolve per-object signatures (prefer template saved signature; fallback to live anchorFeatures only if missing)
  const items = tmpl.objects.map(tObj => {
    const sig = tObj.signature || anchorFeatures?.objects?.[tObj.id] || null;
    const isBg = tObj.role === 'sky' || tObj.role === 'background' || Boolean(sig?.isBackground);
    return { tObj, sig, isBg };
  });
  const fgItems = items.filter(it => !it.tObj.locked && !it.isBg);
  const lockItems = items.filter(it => it.tObj.locked);
  const bgItems = items.filter(it => !it.tObj.locked && it.isBg);
  const lockSigOppList = lockItems.filter(it => it.sig?.opp).map(it => it.sig.opp);

  // 2. Flat empty frame gate
  if (fgItems.length > 0 && targetScene.lumaStd < 2.2) {
    flags.subjectMissing = true;
    reasons.push('empty_scene');
    return finish({ status: 'unmatched', confidence: 0.05, objects: [], previewPolygons: [] });
  }

  // 3. Foreground localization via 4-connected components
  const matchedFg = new Map();
  const fgUnionMask = new Uint8Array(w * h);
  let fgUnionBox = null;
  const scoreList = [];
  const totalPixels = w * h;

  for (const item of fgItems) {
    const { tObj, sig } = item;
    if (!sig) continue;
    const tol = Math.max(11, Math.min(28, sig.spread * 2.1 + 9));
    const oppBgGap = oppDist(sig.opp[0], sig.opp[1], sig.opp[2], borderOpp[0], borderOpp[1], borderOpp[2]);
    const matchMask = new Uint8Array(totalPixels);

    for (let i = 0; i < totalPixels; i++) {
      const dObj = oppDist(L[i], A[i], B[i], sig.opp[0], sig.opp[1], sig.opp[2]);
      if (dObj > tol) continue;
      if (oppBgGap >= 10) {
        const dBg = oppDist(L[i], A[i], B[i], borderOpp[0], borderOpp[1], borderOpp[2]);
        if (dObj >= dBg * 0.92) continue;
      }
      matchMask[i] = 1;
    }

    const minArea = Math.max(6, Math.ceil(Math.max(0.004 * totalPixels, 0.15 * sig.areaRatio * totalPixels)));
    const comps = findComponents4(matchMask, w, h, 0, 0, w - 1, h - 1, minArea);
    if (!comps.length) continue;

    const scored = comps
      .map(comp => ({ comp, ...scoreForegroundComponent(comp, sig, grid, subjectPrior) }))
      .filter(s => s.score >= 0.35)
      .sort((a, b) => b.score - a.score);

    if (!scored.length) continue;
    const best = scored[0];
    const second = scored[1];
    if (second && second.score >= 0.45 && second.score >= best.score * 0.72 && second.comp.area >= best.comp.area * 0.35) {
      flags.ambiguous = true;
      reasons.push('ambiguous_targets');
    }

    // Occlusion checks: aspect distortion, area collapse, border hard-clip, or foreign bar adjacency.
    const nonBgAdj = computeOccluderAdjacency(best.comp, matchMask, grid, borderOpp, lockSigOppList);
    const clipRisk = best.comp.touchesBorder && (best.areaScale < 0.75 || best.aspectRatio > 1.35);
    const areaDrop = best.areaScale < 0.38 || (best.areaScale < 0.42 && best.aspectRatio > 1.25);
    const aspectDrop = best.aspectRatio > 1.65;
    if (clipRisk || areaDrop || aspectDrop || nonBgAdj >= 0.14) {
      flags.occluded = true;
      reasons.push('possible_occlusion');
    }

    const polygon = extractHullPolygonFromIndices(
      best.comp.pixels, w, h, best.comp.minX, best.comp.minY, best.comp.maxX, best.comp.maxY
    );
    const compMask = new Uint8Array(totalPixels);
    for (let k = 0; k < best.comp.pixels.length; k++) {
      const idx = best.comp.pixels[k];
      compMask[idx] = 1;
      fgUnionMask[idx] = 1;
    }
    if (!fgUnionBox) {
      fgUnionBox = { minX: best.comp.minX, minY: best.comp.minY, maxX: best.comp.maxX, maxY: best.comp.maxY };
    } else {
      fgUnionBox.minX = Math.min(fgUnionBox.minX, best.comp.minX);
      fgUnionBox.minY = Math.min(fgUnionBox.minY, best.comp.minY);
      fgUnionBox.maxX = Math.max(fgUnionBox.maxX, best.comp.maxX);
      fgUnionBox.maxY = Math.max(fgUnionBox.maxY, best.comp.maxY);
    }

    matchedFg.set(tObj.id, { tObj, sig, comp: best.comp, compMask, score: best.score, polygon });
    scoreList.push(best.score);
  }

  // Empty frame check when no foreground target matched
  if (fgItems.length > 0 && matchedFg.size === 0) {
    flags.subjectMissing = true;
    reasons.push('empty_scene');
    return finish({ status: 'unmatched', confidence: 0.05, objects: [], previewPolygons: [] });
  }

  // Crossing / overlap detection between distinct foreground template objects
  const fgEntries = [...matchedFg.values()];
  for (let i = 0; i < fgEntries.length; i++) {
    for (let j = i + 1; j < fgEntries.length; j++) {
      if (bboxIoU(fgEntries[i].comp, fgEntries[j].comp) > 0.35) {
        flags.ambiguous = true;
        reasons.push('crossing_detected');
      }
    }
  }

  // 4. Relative lock re-localization
  const localized = [];
  const previewPolygons = [];
  for (const m of fgEntries) {
    localized.push({ id: m.tObj.id, polygons: [m.polygon] });
    previewPolygons.push({ id: m.tObj.id, name: m.tObj.name, locked: false, polygons: [m.polygon] });
  }

  for (const item of lockItems) {
    const { tObj, sig } = item;
    if (!sig) {
      flags.lockLost = true;
      reasons.push('lock_missing');
      continue;
    }

    const parentMatch = sig.relativeTo != null
      ? matchedFg.get(sig.relativeTo)
      : (fgEntries.length === 1 ? fgEntries[0] : null);

    let rx0 = 0, ry0 = 0, rx1 = w - 1, ry1 = h - 1;
    let expectedAreaPx = Math.max(4, sig.areaRatio * totalPixels);
    let expectedCx = null, expectedCy = null;
    let enclosedFlags = null;

    if (sig.relativeTo != null) {
      if (!parentMatch) {
        flags.lockLost = true;
        reasons.push('lock_missing');
        continue;
      }
      const p = parentMatch.comp;
      const padX = Math.max(2, Math.ceil(p.bw * 0.15));
      const padY = Math.max(2, Math.ceil(p.bh * 0.15));
      rx0 = Math.max(0, p.minX - padX);
      ry0 = Math.max(0, p.minY - padY);
      rx1 = Math.min(w - 1, p.maxX + padX);
      ry1 = Math.min(h - 1, p.maxY + padY);
      expectedAreaPx = Math.max(4, p.area * sig.relScale * sig.relScale);
      const linScale = Math.sqrt(p.areaRatio / Math.max(parentMatch.sig.areaRatio, 1e-4));
      expectedCx = p.cx + sig.relDx * linScale;
      expectedCy = p.cy + sig.relDy * linScale;
      enclosedFlags = buildLockEnclosureFlags(parentMatch.compMask, w, h, rx0, ry0, rx1, ry1);
    }

    const lockTol = Math.max(11, Math.min(28, sig.spread * 2.2 + 9));
    const oppParentGap = parentMatch
      ? oppDist(sig.opp[0], sig.opp[1], sig.opp[2], parentMatch.sig.opp[0], parentMatch.sig.opp[1], parentMatch.sig.opp[2])
      : 0;
    const oppBgGap = oppDist(sig.opp[0], sig.opp[1], sig.opp[2], borderOpp[0], borderOpp[1], borderOpp[2]);

    const lockMask = new Uint8Array(totalPixels);
    for (let y = ry0; y <= ry1; y++) {
      const row = y * w;
      for (let x = rx0; x <= rx1; x++) {
        const idx = row + x;
        if (enclosedFlags && enclosedFlags[idx] < 2) continue;
        const dLock = oppDist(L[idx], A[idx], B[idx], sig.opp[0], sig.opp[1], sig.opp[2]);
        if (dLock > lockTol) continue;
        if (parentMatch && oppParentGap >= 12) {
          const dParent = oppDist(L[idx], A[idx], B[idx], parentMatch.sig.opp[0], parentMatch.sig.opp[1], parentMatch.sig.opp[2]);
          if (dLock >= dParent * 0.95) continue;
        }
        // Reject unenclosed sky corners matching a bright stencil color.
        if (enclosedFlags && enclosedFlags[idx] < 3 && oppBgGap < 18) continue;
        lockMask[idx] = 1;
      }
    }

    const minLockPx = Math.max(4, Math.floor(expectedAreaPx * 0.25));
    const lockComps = findComponents4(lockMask, w, h, rx0, ry0, rx1, ry1, minLockPx);
    if (!lockComps.length) {
      flags.lockLost = true;
      reasons.push('lock_missing');
      continue;
    }

    const scoredLock = lockComps.map(comp => {
      let distSum = 0;
      for (let k = 0; k < comp.pixels.length; k++) {
        const idx = comp.pixels[k];
        distSum += oppDist(L[idx], A[idx], B[idx], sig.opp[0], sig.opp[1], sig.opp[2]);
      }
      const colorScore = clamp(1 - (distSum / comp.pixels.length) / (lockTol * 1.7), 0, 1);
      const areaScale = comp.area / Math.max(1, expectedAreaPx);
      const areaScore = (areaScale >= 0.22 && areaScale <= 3.6)
        ? clamp(1 - Math.abs(Math.log(areaScale)) / Math.log(3.6), 0, 1)
        : 0;
      const aspErr = Math.max(comp.aspect / Math.max(0.01, sig.aspect), sig.aspect / Math.max(0.01, comp.aspect));
      const aspScore = clamp(1 - (aspErr - 1) / 2.2, 0, 1);
      let posScore = 1;
      if (expectedCx !== null && parentMatch) {
        const dx = (comp.cx - expectedCx) / Math.max(0.04, parentMatch.comp.bw / w);
        const dy = (comp.cy - expectedCy) / Math.max(0.04, parentMatch.comp.bh / h);
        posScore = clamp(1 - Math.hypot(dx, dy) / 0.9, 0, 1);
      }
      const score = areaScore === 0 ? 0 : (0.40 * colorScore + 0.22 * areaScore + 0.16 * aspScore + 0.22 * posScore);
      return { comp, score };
    }).sort((a, b) => b.score - a.score);

    const bestLock = scoredLock[0];
    if (!bestLock || bestLock.score < 0.48) {
      flags.lockLost = true;
      reasons.push('lock_missing');
      continue;
    }

    for (let k = 0; k < bestLock.comp.pixels.length; k++) {
      fgUnionMask[bestLock.comp.pixels[k]] = 1;
    }
    const lockPoly = extractHullPolygonFromIndices(
      bestLock.comp.pixels, w, h,
      bestLock.comp.minX, bestLock.comp.minY, bestLock.comp.maxX, bestLock.comp.maxY
    );
    localized.push({ id: tObj.id, polygons: [lockPoly] });
    previewPolygons.push({ id: tObj.id, name: tObj.name, locked: true, polygons: [lockPoly] });
    scoreList.push(bestLock.score);
  }

  // 5. Background / sky complement
  let bgMatchedCount = 0;
  for (const item of bgItems) {
    const bgLoc = buildBackgroundComplement(item, grid, fgUnionMask, fgUnionBox, borderOpp);
    if (!bgLoc) continue;
    bgMatchedCount++;
    localized.push(bgLoc);
    previewPolygons.push({ id: item.tObj.id, name: item.tObj.name, locked: false, polygons: bgLoc.polygons });
  }
  if (fgItems.length === 0 && bgItems.length > 0 && bgMatchedCount === 0) {
    flags.subjectMissing = true;
    reasons.push('empty_scene');
  }

  const built = buildBurstFrameRegions(tmpl, localized);
  if (built.lockLost) {
    flags.lockLost = true;
    reasons.push('lock_missing');
  } else if (Array.isArray(built.missingIds) && built.missingIds.length > 0) {
    flags.subjectMissing = true;
    reasons.push('partial_subject_missing');
  }

  let confidence = scoreList.length
    ? scoreList.reduce((acc, s) => acc + s, 0) / scoreList.length
    : (fgItems.length === 0 && bgMatchedCount > 0 ? 0.85 : 0);

  let status = 'matched';
  if (flags.lockLost || flags.subjectMissing || flags.sceneMismatch) {
    status = 'unmatched';
    confidence = Math.min(confidence, 0.35);
  } else if (flags.ambiguous || flags.occluded || confidence < AUTO_CONFIDENCE_FLOOR) {
    status = 'review';
    if (!flags.ambiguous && !flags.occluded && confidence < AUTO_CONFIDENCE_FLOOR) {
      reasons.push('low_confidence');
    }
  }

  return finish({
    status,
    confidence,
    objects: (flags.lockLost || flags.subjectMissing) ? [] : built.regions,
    previewPolygons,
    missingIds: built.missingIds
  });
}

function safeBurstErr(err) {
  const msg = String(err instanceof Error ? err.message : err || 'Frame localization failed');
  return msg
    .replace(/\bfile:\/\/\S+/gi, '[path]')
    .replace(/[A-Za-z]:[\\/][^\s"'<>|*?]+/g, '[path]')
    .replace(/(^|\s)\/(?:Users|home|var|tmp|mnt|media|Volumes|etc|opt|srv|root|private)\/[^\s"'<>]+/gi, '$1[path]')
    .slice(0, 200);
}

export async function planBurstReuse({ template, anchorFrame = null, targetFrames = [], opts = {} } = {}) {
  const tmpl = normalizeRegionTemplate(template);
  if (!Array.isArray(targetFrames)) throw Error('targetFrames 必须为数组 / targetFrames must be an array');
  if (targetFrames.length > MAX_BURST_FRAMES) {
    throw Error(`单批连拍最多支持 ${MAX_BURST_FRAMES} 张 / Max ${MAX_BURST_FRAMES} frames per burst batch`);
  }

  const needsAnchorFeatures = !tmpl.sceneSignature || tmpl.objects.some(o => !o.signature);
  let anchorFeatures = null;
  if (needsAnchorFeatures && anchorFrame?.file && Array.isArray(anchorFrame?.regions) && anchorFrame.regions.length > 0) {
    anchorFeatures = await extractAnchorFeatures(anchorFrame.file, anchorFrame.regions);
  }

  const frames = [];
  for (const tf of targetFrames) {
    const fId = tf?.frameId ?? tf?.id ?? null;
    const fName = typeof tf?.name === 'string' ? tf.name.slice(0, 120) : (typeof tf?.frameName === 'string' ? tf.frameName.slice(0, 120) : '');
    const fSha = typeof tf?.sourceSha256 === 'string' && /^[a-f0-9]{64}$/i.test(tf.sourceSha256) ? tf.sourceSha256 : null;
    const fPath = tf?.file ?? tf?.path ?? null;
    const started = performance.now();
    if (!fPath) {
      frames.push({
        frameId: fId,
        ...(fName ? { frameName: fName } : {}),
        ...(fSha ? { sourceSha256: fSha } : {}),
        status: 'unmatched',
        confidence: 0,
        maskSource: 'perceptual-cc',
        model: BURST_MODEL_ID,
        elapsedMs: 0,
        flags: { lockLost: false, ambiguous: false, occluded: false, subjectMissing: false, sceneMismatch: false },
        reasons: ['frame_error'],
        objects: [],
        previewPolygons: [],
        applied: false,
        failed: true,
        error: 'Missing frame file',
        userSkipped: Boolean(tf?.userSkipped)
      });
      continue;
    }

    try {
      const result = await localizeFrameAgainstTemplate(fPath, tmpl, anchorFeatures, {
        ...opts,
        frameId: fId,
        frameName: fName,
        sourceSha256: fSha,
        planDraftRev: Number.isInteger(tf?.planDraftRev) ? tf.planDraftRev : 0,
        subjectMaskPath: tf?.subjectMaskPath ?? opts.subjectMaskPath,
        userSkipped: Boolean(tf?.userSkipped)
      });
      frames.push({ ...result, applied: false, userSkipped: Boolean(tf?.userSkipped) });
    } catch (err) {
      frames.push({
        frameId: fId,
        ...(fName ? { frameName: fName } : {}),
        ...(fSha ? { sourceSha256: fSha } : {}),
        status: 'unmatched',
        confidence: 0,
        maskSource: 'perceptual-cc',
        model: BURST_MODEL_ID,
        elapsedMs: roundTo(Math.max(0, performance.now() - started), 1),
        flags: { lockLost: false, ambiguous: false, occluded: false, subjectMissing: false, sceneMismatch: false },
        reasons: ['frame_error'],
        objects: [],
        previewPolygons: [],
        applied: false,
        failed: true,
        error: safeBurstErr(err),
        userSkipped: Boolean(tf?.userSkipped)
      });
    }
  }

  const representativeFrameIds = pickRepresentativeFrames(frames, 3);
  const summary = computeBurstSummary({ frames });
  const model = frames.some(f => f.model === 'local-cc+u2netp') ? 'local-cc+u2netp' : BURST_MODEL_ID;

  return {
    schema: REGION_BURST_BATCH_SCHEMA,
    id: opts.batchId || randomUUID(),
    templateId: tmpl.id,
    templateVersion: tmpl.templateVersion,
    templateName: tmpl.name,
    anchorFrameId: anchorFrame?.frameId ?? anchorFrame?.id ?? null,
    anchorBaseSha256: anchorFrame?.baseSha256 ?? null,
    model,
    createdAt: new Date().toISOString(),
    pilotConfirmed: false,
    pilotFrameIds: [],
    representativeFrameIds,
    frames,
    summary
  };
}
