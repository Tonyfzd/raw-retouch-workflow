// v2.5 Interactive click-to-select segmentation engine.
// Combines fast edge-aware perceptual region growing with optional local U2-NetP
// foreground saliency prior. Always degrades gracefully when no model is installed
// and enforces an explicit low-confidence gate so uncertain selections never auto-execute.
import sharp from 'sharp';
import { detectSubject, installed, SUBJECT_SETUP_MISSING, SUBJECT_UNCERTAIN } from '../subject/model.js';
import { encodeMaskBytes } from './ui/regions.js';

export const SEGMENT_CONFIDENCE_THRESHOLD = 0.65;
export const SEGMENT_MAX_SIDE = 192;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Approximate perceptual opponent space (L: 0..100, a/b: -100..100) from sRGB bytes.
function rgbToOpp(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const l = (0.2126 * rn + 0.7152 * gn + 0.0722 * bn) * 100;
  const a = (rn - gn) * 100;
  const bl = (0.5 * (rn + gn) - bn) * 100;
  return [l, a, bl];
}

function medianOf(arr) {
  const sorted = [...arr].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)];
}

function computeGradients(L, a, b, w, h) {
  const grad = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const dxL = L[i + 1] - L[i - 1], dyL = L[i + w] - L[i - w];
      const dxa = a[i + 1] - a[i - 1], dya = a[i + w] - a[i - w];
      const dxb = b[i + 1] - b[i - 1], dyb = b[i + w] - b[i - w];
      grad[i] = 0.5 * Math.sqrt(dxL * dxL + dyL * dyL + 0.6 * (dxa * dxa + dya * dya + dxb * dxb + dyb * dyb));
    }
  }
  return grad;
}

// Extract an 8-point octagonal normalized hull around the mask for UI anchor/export fallback.
function extractHullPolygon(mask, w, h) {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  let minSum = Infinity, maxSum = -Infinity, minDiff = Infinity, maxDiff = -Infinity;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const s = x + y, d = x - y;
      if (s < minSum) minSum = s;
      if (s > maxSum) maxSum = s;
      if (d < minDiff) minDiff = d;
      if (d > maxDiff) maxDiff = d;
    }
  }
  if (maxX < minX || maxY < minY) {
    return { bbox: [0, 0, 0, 0], polygon: [] };
  }
  const x0 = minX, x1 = maxX + 1, y0 = minY, y1 = maxY + 1;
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
    const u = Number(clamp(px / w, 0, 1).toFixed(6));
    const v = Number(clamp(py / h, 0, 1).toFixed(6));
    const prev = dedup.at(-1);
    if (!prev || Math.hypot(prev[0] - u, prev[1] - v) > 1e-4) dedup.push([u, v]);
  }
  if (dedup.length > 3 && Math.hypot(dedup[0][0] - dedup.at(-1)[0], dedup[0][1] - dedup.at(-1)[1]) <= 1e-4) {
    dedup.pop();
  }
  const bbox = [
    Number(clamp(x0 / w, 0, 1).toFixed(6)),
    Number(clamp(y0 / h, 0, 1).toFixed(6)),
    Number(clamp(x1 / w, 0, 1).toFixed(6)),
    Number(clamp(y1 / h, 0, 1).toFixed(6))
  ];
  const polygon = dedup.length >= 3 ? dedup : [
    [bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]
  ];
  return { bbox, polygon };
}

export async function segmentClickRegion(imagePath, point, options = {}) {
  if (!Array.isArray(point) || point.length !== 2) throw Error('点选坐标无效 / Invalid click point');
  const u = Number(point[0]), v = Number(point[1]);
  if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) {
    throw Error('点选坐标超出 [0, 1] 范围 / Click point out of bounds');
  }
  const tolerance = clamp(Number(options.tolerance ?? 26) || 26, 8, 70);
  const useModel = options.useModel !== false;
  const isInstalledFn = options.isInstalledFn ?? installed;
  const detectSubjectFn = options.detectSubjectFn ?? detectSubject;
  const subjectMaskPath = options.subjectMaskPath || null;

  const { data: rgb, info } = await sharp(imagePath)
    .autoOrient()
    .resize(SEGMENT_MAX_SIDE, SEGMENT_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width, h = info.height, total = w * h;
  const L = new Float32Array(total);
  const A = new Float32Array(total);
  const B = new Float32Array(total);
  for (let i = 0, p = 0; i < total; i++, p += 3) {
    const [l, a, b] = rgbToOpp(rgb[p], rgb[p + 1], rgb[p + 2]);
    L[i] = l; A[i] = a; B[i] = b;
  }
  const grad = computeGradients(L, A, B, w, h);

  const sx = clamp(Math.floor(u * w), 0, w - 1);
  const sy = clamp(Math.floor(v * h), 0, h - 1);
  const seedIdx = sy * w + sx;

  // Robust 3x3 median seed color to avoid single-pixel noise sensitivity.
  const sLs = [], sAs = [], sBs = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = clamp(sx + dx, 0, w - 1), ny = clamp(sy + dy, 0, h - 1);
      const ni = ny * w + nx;
      sLs.push(L[ni]); sAs.push(A[ni]); sBs.push(B[ni]);
    }
  }
  const seedL = medianOf(sLs), seedA = medianOf(sAs), seedB = medianOf(sBs);

  // Optional local U2-NetP foreground prior (gracefully degrades when missing or uncertain).
  let modelAvailable = Boolean(subjectMaskPath || isInstalledFn());
  let modelUsed = false;
  let modelUncertain = false;
  let saliency = null;
  if (useModel && modelAvailable) {
    try {
      if (subjectMaskPath) {
        saliency = await sharp(subjectMaskPath).resize(w, h, { fit: 'fill' }).greyscale().raw().toBuffer();
        modelUsed = true;
      } else {
        const det = await detectSubjectFn(imagePath);
        if (det?.bytes?.length === 320 * 320) {
          saliency = await sharp(det.bytes, { raw: { width: 320, height: 320, channels: 1 } })
            .resize(w, h, { fit: 'fill' }).raw().toBuffer();
          modelUsed = true;
        }
      }
    } catch (err) {
      if (err?.code === SUBJECT_SETUP_MISSING) modelAvailable = false;
      else if (err?.code === SUBJECT_UNCERTAIN) modelUncertain = true;
    }
  }

  const seedSal = saliency ? saliency[seedIdx] / 255 : null;
  const isFgSeed = seedSal !== null && seedSal >= 0.48;
  const isBgSeed = seedSal !== null && seedSal <= 0.22;

  // Edge-aware perceptual region growing from (sx, sy).
  const visited = new Uint8Array(total);
  const selected = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  visited[seedIdx] = 1;
  selected[seedIdx] = 1;
  queue[tail++] = seedIdx;

  const stepLimit = tolerance * 0.72;
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % w, cy = (cur - cx) / w;
    const cL = L[cur], cA = A[cur], cB = B[cur];
    const neighbors = [
      cx > 0 ? cur - 1 : -1,
      cx + 1 < w ? cur + 1 : -1,
      cy > 0 ? cur - w : -1,
      cy + 1 < h ? cur + w : -1
    ];
    for (let k = 0; k < 4; k++) {
      const ni = neighbors[k];
      if (ni < 0 || visited[ni]) continue;
      visited[ni] = 1;
      const dSeed = Math.hypot((L[ni] - seedL) * 1.15, A[ni] - seedA, B[ni] - seedB);
      const dStep = Math.hypot((L[ni] - cL) * 1.15, A[ni] - cA, B[ni] - cB);
      let salPenalty = 0;
      if (saliency) {
        const nSal = saliency[ni] / 255;
        if (isFgSeed) {
          if (nSal < 0.2) salPenalty = 36;
          else if (nSal >= 0.45) salPenalty = -4;
        } else if (isBgSeed) {
          if (nSal > 0.65) salPenalty = 36;
        }
      }
      const edgePenalty = grad[ni] * 0.42;
      if (dSeed + edgePenalty + salPenalty <= tolerance && dStep <= stepLimit) {
        selected[ni] = 1;
        queue[tail++] = ni;
      }
    }
  }

  // 1-pass pinhole close + isolated spike cleanup.
  const cleaned = new Uint8Array(selected);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const n4 = selected[i - 1] + selected[i + 1] + selected[i - w] + selected[i + w];
      if (!selected[i] && n4 >= 3) cleaned[i] = 1;
      else if (selected[i] && n4 <= 1 && i !== seedIdx) cleaned[i] = 0;
    }
  }

  // Quantitative mask quality & confidence assessment.
  let count = 0, interiorDistSum = 0, boundaryContrastSum = 0, boundaryEdges = 0, salAgree = 0;
  const maskBytes = new Uint8Array(total);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!cleaned[i]) continue;
      maskBytes[i] = 255;
      count++;
      interiorDistSum += Math.hypot((L[i] - seedL) * 1.15, A[i] - seedA, B[i] - seedB);
      if (saliency) {
        const sVal = saliency[i] / 255;
        if ((isFgSeed && sVal >= 0.4) || (isBgSeed && sVal <= 0.35)) salAgree++;
      }
      const adj = [
        x > 0 ? i - 1 : -1,
        x + 1 < w ? i + 1 : -1,
        y > 0 ? i - w : -1,
        y + 1 < h ? i + w : -1
      ];
      for (let k = 0; k < 4; k++) {
        const ni = adj[k];
        if (ni >= 0 && !cleaned[ni]) {
          boundaryContrastSum += Math.hypot((L[i] - L[ni]) * 1.15, A[i] - A[ni], B[i] - B[ni]);
          boundaryEdges++;
        }
      }
    }
  }

  const coverage = Math.round(count * 1000 / Math.max(1, total)) / 10;
  const interiorMeanDist = count ? interiorDistSum / count : tolerance;
  const boundaryContrast = boundaryEdges ? boundaryContrastSum / boundaryEdges : 0;

  const sep = boundaryContrast / Math.max(8, interiorMeanDist + 8);
  let conf = clamp(0.32 + 0.56 * Math.tanh(sep * 0.95), 0.1, 0.93);
  const reasons = [];

  if (coverage < 0.25) {
    conf = Math.min(conf, 0.35);
    reasons.push('选区过小，疑似点中局部噪点或细碎纹理 / Selection too small');
  } else if (coverage > 80) {
    conf = Math.min(conf, 0.38);
    reasons.push('选区覆盖超过 80%，疑似边界溢出 / Selection leaked across most of frame');
  }
  if (boundaryEdges > 0 && boundaryContrast < 11) {
    conf = Math.min(conf, 0.48);
    reasons.push('边界反差较弱，容易产生误选 / Weak boundary contrast');
  }
  if (interiorMeanDist > tolerance * 0.9) {
    conf -= 0.1;
  }
  if (modelUsed && (isFgSeed || isBgSeed) && count > 0) {
    const agree = salAgree / count;
    if (agree >= 0.78) conf = Math.min(0.96, conf + 0.08);
    else if (agree < 0.45) {
      conf = Math.min(conf, 0.52);
      reasons.push('点选结果与本地主体先验存在分歧 / Disagrees with local subject prior');
    }
  }
  if (modelUncertain) {
    conf = Math.min(conf, 0.58);
    reasons.push('本地主体模型对当前画面不确定，已切换局部边缘点选 / Local subject model uncertain');
  }

  const confidence = Math.round(clamp(conf, 0.05, 0.98) * 1000) / 1000;
  const lowConfidence = confidence < SEGMENT_CONFIDENCE_THRESHOLD;
  const autoApply = !lowConfidence;
  if (lowConfidence && !reasons.length) {
    reasons.push('点选置信度偏低，请使用加/减选画笔修正或改用手绘 / Low selection confidence; refine with brush or draw manually');
  }
  const { bbox, polygon } = extractHullPolygon(maskBytes, w, h);

  return {
    mask: {
      width: w,
      height: h,
      bytesB64: encodeMaskBytes(maskBytes),
      seed: [Number(u.toFixed(6)), Number(v.toFixed(6))],
      source: modelUsed ? 'click-u2net' : 'click-local',
      confidence,
      coverage
    },
    bbox,
    polygon,
    confidence,
    lowConfidence,
    autoApply,
    coverage,
    boundaryContrast: Math.round(boundaryContrast * 10) / 10,
    modelAvailable,
    modelUsed,
    modelUncertain,
    fallbackManual: !modelAvailable || lowConfidence,
    reason: reasons.join('；') || (modelUsed
      ? '已结合本地主体先验与边缘点选生成对象蒙版 / Selected with local subject prior and edge guidance'
      : '未安装本地主体模型，已用纯本地边缘感知点选（可随时画笔修正或手绘）/ Selected with local edge guidance (no model required)')
  };
}
