// 16-bit camera-matched color & tone calibration against a RAW file's own
// in-camera JPEG preview. Keeps 100% of the 16-bit sensor detail and resolution
// while applying only a smooth monotonic tone curve (shared across RGB for
// neutral-axis preservation) and a distortion-robust linear-light 3x3 matrix.
import sharp from 'sharp';

const srgbToLin = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const linToSrgb = v => (v <= 0 ? 0 : v >= 1 ? 1 : (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));

const TO_LIN_16 = new Float32Array(65536);
const TO_SRGB_16 = new Uint16Array(65536);
for (let i = 0; i < 65536; i++) {
  TO_LIN_16[i] = srgbToLin(i / 65535);
  TO_SRGB_16[i] = Math.round(linToSrgb(i / 65535) * 65535);
}

const QUANTILES = [
  0.005, 0.015, 0.03, 0.06, 0.10, 0.15, 0.22, 0.30, 0.38,
  0.46, 0.54, 0.62, 0.70, 0.78, 0.85, 0.90, 0.94, 0.97, 0.99
];

function correlation(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  const den = Math.sqrt(da * db);
  return den > 1e-12 ? num / den : 0;
}

// Monotonic Fritsch-Carlson PCHIP cubic Hermite interpolation -> 65536-entry 16-bit LUT.
export function buildMonotoneLut(xs, ys, maxSlope = 4.0) {
  const px = [0], py = [0];
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i], y = ys[i];
    if (Number.isFinite(x) && Number.isFinite(y) && x > px[px.length - 1] + 0.005 && x < 0.995) {
      px.push(x);
      py.push(Math.max(py[py.length - 1], Math.min(1, y)));
    }
  }
  px.push(1);
  py.push(1);
  const n = px.length;
  const h = new Float64Array(n - 1);
  const d = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = px[i + 1] - px[i];
    d[i] = (py[i + 1] - py[i]) / h[i];
  }
  const m = new Float64Array(n);
  m[0] = Math.min(d[0], maxSlope);
  m[n - 1] = Math.min(d[n - 2], maxSlope);
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else {
      const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
      m[i] = Math.min((w1 + w2) / (w1 / d[i - 1] + w2 / d[i]), maxSlope);
    }
  }
  const lut = new Uint16Array(65536);
  let seg = 0;
  for (let i = 0; i < 65536; i++) {
    const x = i / 65535;
    while (seg < n - 2 && x > px[seg + 1]) seg++;
    const t = (x - px[seg]) / h[seg];
    const t2 = t * t, t3 = t2 * t;
    const y = (2 * t3 - 3 * t2 + 1) * py[seg]
      + (t3 - 2 * t2 + t) * h[seg] * m[seg]
      + (-2 * t3 + 3 * t2) * py[seg + 1]
      + (t3 - t2) * h[seg] * m[seg + 1];
    lut[i] = Math.max(0, Math.min(65535, Math.round(y * 65535)));
  }
  return lut;
}

// Weighted ridge-regularized 3x3 linear-light color matrix solver toward identity.
// Decomposed into (1) exact diagonal WB gains [gR, gG, gB] and (2) strongly
// regularized row-normalized cross-channel refinement C (C * [1,1,1] = [1,1,1])
// so white balance shifts never introduce off-diagonal hue distortion.
function solveColorMatrix(srcLin, refLin, weights, lambda = 0.08, monochrome = false) {
  const identity = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  if (monochrome) {
    // Preserve Nikon/camera B&W Picture Control cleanly via Rec.709 luminance weights.
    return new Float64Array([
      0.2126, 0.7152, 0.0722,
      0.2126, 0.7152, 0.0722,
      0.2126, 0.7152, 0.0722
    ]);
  }
  // Stage A: Per-channel diagonal WB gains in linear light.
  const numD = [0, 0, 0], denD = [0, 0, 0];
  let wSum = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    wSum += w;
    const o = i * 3;
    for (let c = 0; c < 3; c++) {
      const s = srcLin[o + c], r = refLin[o + c];
      numD[c] += w * s * r;
      denD[c] += w * s * s;
    }
  }
  if (wSum < 10) return identity;
  const avgDen = (denD[0] + denD[1] + denD[2]) / 3;
  if (!Number.isFinite(avgDen) || avgDen <= 1e-12) return identity;
  const wbReg = 0.002 * avgDen;
  const gains = [0, 1, 2].map(c => Math.max(0.5, Math.min(2.0, (numD[c] + wbReg) / (denD[c] + wbReg))));
  const lumaG = 0.2126 * gains[0] + 0.7152 * gains[1] + 0.0722 * gains[2];
  if (Number.isFinite(lumaG) && lumaG > 0.2) {
    gains[0] /= lumaG; gains[1] /= lumaG; gains[2] /= lumaG;
  }

  // Stage B: Strongly regularized cross-channel refinement C on WB-aligned signal.
  const A = new Float64Array(9);
  const B = new Float64Array(9);
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const o = i * 3;
    const s0 = srcLin[o] * gains[0], s1 = srcLin[o + 1] * gains[1], s2 = srcLin[o + 2] * gains[2];
    const r0 = refLin[o], r1 = refLin[o + 1], r2 = refLin[o + 2];
    A[0] += w * s0 * s0; A[1] += w * s0 * s1; A[2] += w * s0 * s2;
    A[3] += w * s1 * s0; A[4] += w * s1 * s1; A[5] += w * s1 * s2;
    A[6] += w * s2 * s0; A[7] += w * s2 * s1; A[8] += w * s2 * s2;
    B[0] += w * s0 * r0; B[1] += w * s0 * r1; B[2] += w * s0 * r2;
    B[3] += w * s1 * r0; B[4] += w * s1 * r1; B[5] += w * s1 * r2;
    B[6] += w * s2 * r0; B[7] += w * s2 * r1; B[8] += w * s2 * r2;
  }
  const trace = (A[0] + A[4] + A[8]) / 3;
  if (!Number.isFinite(trace) || trace <= 1e-12) {
    return new Float64Array([gains[0], 0, 0, 0, gains[1], 0, 0, 0, gains[2]]);
  }
  const reg = lambda * trace;
  A[0] += reg; A[4] += reg; A[8] += reg;
  B[0] += reg; B[4] += reg; B[8] += reg;
  const [a, b, c, d, e, f, g, h, k] = A;
  const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return new Float64Array([gains[0], 0, 0, 0, gains[1], 0, 0, 0, gains[2]]);
  }
  const inv = [
    (e * k - f * h) / det, (c * h - b * k) / det, (b * f - c * e) / det,
    (f * g - d * k) / det, (a * k - c * g) / det, (c * d - a * f) / det,
    (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det
  ];
  const C = new Float64Array(9);
  for (let outC = 0; outC < 3; outC++) {
    for (let inC = 0; inC < 3; inC++) {
      const v = inv[inC * 3] * B[outC] + inv[inC * 3 + 1] * B[3 + outC] + inv[inC * 3 + 2] * B[6 + outC];
      if (!Number.isFinite(v)) return new Float64Array([gains[0], 0, 0, 0, gains[1], 0, 0, 0, gains[2]]);
      C[outC * 3 + inC] = outC === inC
        ? Math.max(0.75, Math.min(1.30, v))
        : Math.max(-0.18, Math.min(0.18, v));
    }
    // Enforce exact row-sum = 1 so C never alters the white-balanced neutral axis.
    const rowSum = C[outC * 3] + C[outC * 3 + 1] + C[outC * 3 + 2];
    if (rowSum > 0.2) {
      C[outC * 3] /= rowSum; C[outC * 3 + 1] /= rowSum; C[outC * 3 + 2] /= rowSum;
    }
  }
  // Combine M = C * diag(gains)
  const M = new Float64Array(9);
  for (let outC = 0; outC < 3; outC++) {
    for (let inC = 0; inC < 3; inC++) {
      M[outC * 3 + inC] = C[outC * 3 + inC] * gains[inC];
    }
  }
  return M;
}

async function prepareRef(refInput, flip) {
  let img = sharp(refInput);
  const meta = await img.metadata();
  const hasExifOrient = Boolean(meta.orientation && meta.orientation !== 1);
  if (hasExifOrient) img = img.autoOrient();
  else if (meta.width >= meta.height && [3, 5, 6].includes(flip)) {
    img = img.rotate(({ 3: 180, 5: 270, 6: 90 })[flip]);
  }
  const rotated = !hasExifOrient && meta.width >= meta.height && (flip === 5 || flip === 6);
  const orientedW = hasExifOrient ? (meta.autoOrient?.width ?? meta.width) : (rotated ? meta.height : meta.width);
  const orientedH = hasExifOrient ? (meta.autoOrient?.height ?? meta.height) : (rotated ? meta.width : meta.height);
  return { img, width: orientedW, height: orientedH };
}

export async function fitCameraLook(srcPixels16, srcWidth, srcHeight, refInput, opts = {}) {
  if (!(srcPixels16 instanceof Uint16Array) || !srcWidth || !srcHeight || !refInput) {
    return { applied: false, reason: 'missing-input' };
  }
  const ref = await prepareRef(refInput, opts.flip);
  if (!ref.width || !ref.height || Math.max(ref.width, ref.height) < (opts.minRefSize ?? 320)) {
    return { applied: false, reason: 'small-preview' };
  }
  const aspectDelta = Math.abs((srcWidth / srcHeight) / (ref.width / ref.height) - 1);
  if (aspectDelta > 0.035) {
    return { applied: false, reason: 'aspect-mismatch', aspectDelta: +aspectDelta.toFixed(4) };
  }

  const w = srcWidth >= srcHeight ? 128 : 85;
  const h = srcWidth >= srcHeight ? 85 : 128;
  const n = w * h;
  const [{ data: sBuf }, { data: rBuf }] = await Promise.all([
    sharp(srcPixels16, { raw: { width: srcWidth, height: srcHeight, channels: 3 } })
      .toColourspace('rgb16').resize(w, h, { fit: 'fill' }).blur(1.5)
      .raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true }),
    ref.img.resize(w, h, { fit: 'fill' }).blur(1.5).removeAlpha()
      .toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  ]);
  const s16 = new Uint16Array(sBuf.buffer, sBuf.byteOffset, sBuf.byteLength / 2);

  const sy = new Float64Array(n);
  const ry = new Float64Array(n);
  let satSum = 0, maxChroma = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    sy[i] = (0.2126 * s16[o] + 0.7152 * s16[o + 1] + 0.0722 * s16[o + 2]) / 65535;
    const rr = rBuf[o] / 255, rg = rBuf[o + 1] / 255, rb = rBuf[o + 2] / 255;
    ry[i] = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
    const mx = Math.max(rr, rg, rb), mn = Math.min(rr, rg, rb);
    const diff = mx - mn;
    if (diff > maxChroma) maxChroma = diff;
    satSum += mx > 0.02 ? diff / mx : 0;
  }
  const corr = correlation(sy, ry);
  if (corr < (opts.minCorr ?? 0.80)) {
    return { applied: false, reason: 'alignment-mismatch', corr: +corr.toFixed(4) };
  }

  // 1. Distortion-invariant shared luminance tone curve helper (preserves neutral gray axis).
  const rySorted = Float64Array.from(ry).sort();
  const fitSharedLut = (srcBuf16) => {
    const curY = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      curY[i] = (0.2126 * srcBuf16[o] + 0.7152 * srcBuf16[o + 1] + 0.0722 * srcBuf16[o + 2]) / 65535;
    }
    curY.sort();
    return buildMonotoneLut(
      QUANTILES.map(q => curY[Math.min(n - 1, Math.floor(q * n))]),
      QUANTILES.map(q => rySorted[Math.min(n - 1, Math.floor(q * n))]),
      opts.maxSlope ?? 4.0
    );
  };
  const lut0 = fitSharedLut(s16);

  // 2. Smooth-region, luminance-normalized linear 3x3 WB + row-normalized color refinement
  //    solved directly on tone-aligned linear light (avoids inverse-curve highlight amplification).
  const monochrome = (satSum / n) < 0.015 && maxChroma < 0.04;
  const sLin = new Float64Array(n * 3);
  const tLin = new Float64Array(n * 3);
  const rLin = new Float64Array(n * 3);
  const lumS = new Float64Array(n);
  const lumR = new Float64Array(n);
  const weights = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    sLin[o] = TO_LIN_16[s16[o]]; sLin[o + 1] = TO_LIN_16[s16[o + 1]]; sLin[o + 2] = TO_LIN_16[s16[o + 2]];
    const tr = lut0[s16[o]] / 65535, tg = lut0[s16[o + 1]] / 65535, tb = lut0[s16[o + 2]] / 65535;
    const rr = rBuf[o] / 255, rg = rBuf[o + 1] / 255, rb = rBuf[o + 2] / 255;
    tLin[o] = srgbToLin(tr); tLin[o + 1] = srgbToLin(tg); tLin[o + 2] = srgbToLin(tb);
    rLin[o] = srgbToLin(rr); rLin[o + 1] = srgbToLin(rg); rLin[o + 2] = srgbToLin(rb);
    lumS[i] = 0.2126 * tr + 0.7152 * tg + 0.0722 * tb;
    lumR[i] = 0.2126 * rr + 0.7152 * rg + 0.0722 * rb;
  }
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, o = i * 3;
      const mxT = Math.max(lut0[s16[o]], lut0[s16[o + 1]], lut0[s16[o + 2]]) / 65535;
      const mxR = Math.max(rBuf[o], rBuf[o + 1], rBuf[o + 2]) / 255;
      if (mxT < 0.02 || mxT > 0.95 || mxR < 0.02 || mxR > 0.95) continue;
      const gS = Math.abs(lumS[i + 1] - lumS[i - 1]) + Math.abs(lumS[i + w] - lumS[i - w]);
      const gR = Math.abs(lumR[i + 1] - lumR[i - 1]) + Math.abs(lumR[i + w] - lumR[i - w]);
      if (Math.abs(lumS[i] - lumR[i]) > 0.14) continue;
      const yLin = 0.2126 * rLin[o] + 0.7152 * rLin[o + 1] + 0.0722 * rLin[o + 2];
      weights[i] = 1 / ((1 + 30 * (gS + gR)) * (yLin * yLin + 0.002));
    }
  }
  let matrix = solveColorMatrix(tLin, rLin, weights, 0.08, monochrome);

  // 3. Apply M first in linear light (exact camera ISP order), then fit shared LUT on M(src).
  //    One fast refinement pass closes any small WB residual from the initial curve estimate.
  const applyMat = (M) => {
    const out = new Uint16Array(n * 3);
    const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = M;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const r = sLin[o], g = sLin[o + 1], b = sLin[o + 2];
      const o0 = m0 * r + m1 * g + m2 * b;
      const o1 = m3 * r + m4 * g + m5 * b;
      const o2 = m6 * r + m7 * g + m8 * b;
      out[o] = TO_SRGB_16[o0 <= 0 ? 0 : o0 >= 1 ? 65535 : (o0 * 65535 + 0.5) | 0];
      out[o + 1] = TO_SRGB_16[o1 <= 0 ? 0 : o1 >= 1 ? 65535 : (o1 * 65535 + 0.5) | 0];
      out[o + 2] = TO_SRGB_16[o2 <= 0 ? 0 : o2 >= 1 ? 65535 : (o2 * 65535 + 0.5) | 0];
    }
    return out;
  };
  let mat16 = applyMat(matrix);
  let lut = fitSharedLut(mat16);
  if (!monochrome) {
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      tLin[o] = TO_LIN_16[lut[mat16[o]]];
      tLin[o + 1] = TO_LIN_16[lut[mat16[o + 1]]];
      tLin[o + 2] = TO_LIN_16[lut[mat16[o + 2]]];
    }
    const deltaM = solveColorMatrix(tLin, rLin, weights, 0.12, false);
    const composed = new Float64Array(9);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        composed[r * 3 + c] = deltaM[r * 3] * matrix[c] + deltaM[r * 3 + 1] * matrix[3 + c] + deltaM[r * 3 + 2] * matrix[6 + c];
      }
    }
    matrix = composed;
    mat16 = applyMat(matrix);
    lut = fitSharedLut(mat16);
  }

  // Measure residual mean RGB delta on the analysis grid for QA reporting.
  const meanRef = [0, 0, 0], meanAfter = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    meanRef[0] += rBuf[o]; meanRef[1] += rBuf[o + 1]; meanRef[2] += rBuf[o + 2];
    meanAfter[0] += lut[mat16[o]] / 257;
    meanAfter[1] += lut[mat16[o + 1]] / 257;
    meanAfter[2] += lut[mat16[o + 2]] / 257;
  }
  const meanDelta = [0, 1, 2].map(c => +((meanAfter[c] - meanRef[c]) / n).toFixed(1));
  return {
    applied: true,
    corr: +corr.toFixed(4),
    monochrome,
    meanDelta,
    lut,
    matrix
  };
}

export function applyCameraLook(pixels16, model) {
  if (!model?.applied || !model.lut || !model.matrix) return pixels16;
  const lut = model.lut;
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = model.matrix;
  for (let i = 0; i < pixels16.length; i += 3) {
    const r = TO_LIN_16[pixels16[i]];
    const g = TO_LIN_16[pixels16[i + 1]];
    const b = TO_LIN_16[pixels16[i + 2]];
    const o0 = m0 * r + m1 * g + m2 * b;
    const o1 = m3 * r + m4 * g + m5 * b;
    const o2 = m6 * r + m7 * g + m8 * b;
    pixels16[i] = lut[TO_SRGB_16[o0 <= 0 ? 0 : o0 >= 1 ? 65535 : (o0 * 65535 + 0.5) | 0]];
    pixels16[i + 1] = lut[TO_SRGB_16[o1 <= 0 ? 0 : o1 >= 1 ? 65535 : (o1 * 65535 + 0.5) | 0]];
    pixels16[i + 2] = lut[TO_SRGB_16[o2 <= 0 ? 0 : o2 >= 1 ? 65535 : (o2 * 65535 + 0.5) | 0]];
  }
  return pixels16;
}

export async function matchCameraLook(pixels16, width, height, refInput, opts = {}) {
  const model = await fitCameraLook(pixels16, width, height, refInput, opts);
  if (model.applied) applyCameraLook(pixels16, model);
  return {
    applied: model.applied,
    ...(model.reason && { reason: model.reason }),
    ...(model.corr != null && { corr: model.corr }),
    ...(model.monochrome != null && { monochrome: model.monochrome }),
    ...(model.meanDelta && { meanDelta: model.meanDelta })
  };
}
