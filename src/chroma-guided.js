// Open-source 16-bit YCbCr Guided Chroma-Luma Denoiser.
// Implements He, Sun & Tang, "Guided Image Filtering" (ECCV 2010 / IEEE TPAMI 2013)
// using O(N) separable box filters: full-resolution luminance Y guides chrominance
// (Cb/Cr) to suppress high-ISO color blotches without color bleeding across edges,
// paired with a gentle edge-preserving self-guided luma pass.
import sharp from 'sharp';

// Separable O(N) sliding-window mean filter with edge clamping.
function boxMean(src, w, h, r, tmp, dst) {
  const win = 2 * r + 1;
  const inv = 1 / win;
  // Horizontal pass: src -> tmp
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let x = 1; x <= r; x++) sum += src[row + Math.min(x, w - 1)];
    tmp[row] = sum * inv;
    for (let x = 1; x < w; x++) {
      const add = src[row + Math.min(x + r, w - 1)];
      const sub = src[row + Math.max(x - r - 1, 0)];
      sum += add - sub;
      tmp[row + x] = sum * inv;
    }
  }
  // Vertical pass: tmp -> dst
  for (let x = 0; x < w; x++) {
    let sum = tmp[x] * (r + 1);
    for (let y = 1; y <= r; y++) sum += tmp[Math.min(y, h - 1) * w + x];
    dst[x] = sum * inv;
    for (let y = 1; y < h; y++) {
      const add = tmp[Math.min(y + r, h - 1) * w + x];
      const sub = tmp[Math.max(y - r - 1, 0) * w + x];
      sum += add - sub;
      dst[y * w + x] = sum * inv;
    }
  }
}

// Single-channel guided filter with optional secondary variance floor (preserves isoluminant color edges).
export function guidedFilter1D(I, p, w, h, r, eps, extraVar = null) {
  const n = w * h;
  const tmp = new Float32Array(n);
  const meanI = new Float32Array(n);
  const meanP = new Float32Array(n);
  const corrI = new Float32Array(n);
  const corrIP = new Float32Array(n);

  boxMean(I, w, h, r, tmp, meanI);
  if (p === I) meanP.set(meanI);
  else boxMean(p, w, h, r, tmp, meanP);

  for (let i = 0; i < n; i++) {
    const iv = I[i];
    corrI[i] = iv * iv;
    corrIP[i] = iv * p[i];
  }
  const meanII = new Float32Array(n);
  const meanIP = new Float32Array(n);
  boxMean(corrI, w, h, r, tmp, meanII);
  if (p === I) meanIP.set(meanII);
  else boxMean(corrIP, w, h, r, tmp, meanIP);

  const a = corrI; // reuse buffer
  const b = corrIP;
  for (let i = 0; i < n; i++) {
    const varI = Math.max(0, meanII[i] - meanI[i] * meanI[i]);
    const covIP = meanIP[i] - meanI[i] * meanP[i];
    const ai = covIP / (varI + eps);
    a[i] = ai;
    b[i] = meanP[i] - ai * meanI[i];
  }

  const meanA = meanII; // reuse buffer
  const meanB = meanIP;
  boxMean(a, w, h, r, tmp, meanA);
  boxMean(b, w, h, r, tmp, meanB);

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = meanA[i] * I[i] + meanB[i];
    if (extraVar) {
      // Blend toward local pre-cleaned chroma only across real isoluminant color edges.
      const edgeW = Math.min(1, extraVar[i] / (extraVar[i] + eps * 2));
      out[i] = v * (1 - edgeW) + p[i] * edgeW;
    } else {
      out[i] = v;
    }
  }
  return out;
}

// Compute local variance of a pre-smoothed channel to detect real color boundaries while ignoring pixel noise.
function smoothVariance(ch, w, h, preR, varR) {
  const n = w * h;
  const tmp = new Float32Array(n);
  const pre = new Float32Array(n);
  const mean = new Float32Array(n);
  const sq = new Float32Array(n);
  const meanSq = new Float32Array(n);
  boxMean(ch, w, h, preR, tmp, pre);
  boxMean(pre, w, h, varR, tmp, mean);
  for (let i = 0; i < n; i++) sq[i] = pre[i] * pre[i];
  boxMean(sq, w, h, varR, tmp, meanSq);
  for (let i = 0; i < n; i++) sq[i] = Math.max(0, meanSq[i] - mean[i] * mean[i]);
  return { pre, variance: sq };
}

// In-place 16-bit RGB -> YCbCr Guided Chroma-Luma denoise -> 16-bit RGB.
export function chromaGuidedDenoise16(pixels16, width, height, opts = {}) {
  const chromaRadius = opts.chromaRadius ?? 6;
  const chromaEps = opts.chromaEps ?? 0.0012;
  const lumaRadius = opts.lumaRadius ?? 2;
  const lumaEps = opts.lumaEps ?? 0.0007;
  const lumaMix = opts.lumaMix ?? 0.42;

  const n = width * height;
  const Y = new Float32Array(n);
  const Cb = new Float32Array(n);
  const Cr = new Float32Array(n);
  const inv65535 = 1 / 65535;

  // BT.709 RGB -> YCbCr
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    const r = pixels16[o] * inv65535;
    const g = pixels16[o + 1] * inv65535;
    const b = pixels16[o + 2] * inv65535;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    Y[i] = y;
    Cb[i] = (b - y) * 0.538909;
    Cr[i] = (r - y) * 0.635001;
  }

  // Self-guided chroma with luminance + pre-smoothed chroma edge guidance avoids isoluminant bleed.
  const cbEdge = smoothVariance(Cb, width, height, 2, 3);
  const crEdge = smoothVariance(Cr, width, height, 2, 3);
  const cbClean = guidedFilter1D(Y, Cb, width, height, chromaRadius, chromaEps, cbEdge.variance);
  const crClean = guidedFilter1D(Y, Cr, width, height, chromaRadius, chromaEps, crEdge.variance);
  // Conservative self-guided luminance smoothing preserves micro-edges and filmic grain.
  const ySmooth = lumaMix > 0 ? guidedFilter1D(Y, Y, width, height, lumaRadius, lumaEps) : Y;

  for (let i = 0, o = 0; i < n; i++, o += 3) {
    const y = lumaMix > 0 ? Y[i] * (1 - lumaMix) + ySmooth[i] * lumaMix : Y[i];
    const cb = cbClean[i];
    const cr = crClean[i];
    const r = y + 1.5748 * cr;
    const g = y - 0.187324 * cb - 0.468124 * cr;
    const b = y + 1.8556 * cb;
    pixels16[o] = r <= 0 ? 0 : r >= 1 ? 65535 : Math.round(r * 65535);
    pixels16[o + 1] = g <= 0 ? 0 : g >= 1 ? 65535 : Math.round(g * 65535);
    pixels16[o + 2] = b <= 0 ? 0 : b >= 1 ? 65535 : Math.round(b * 65535);
  }
  return pixels16;
}

export async function runChromaGuided(inputFile, outputFile, opts = {}) {
  const { data, info: { width, height, channels } } = await sharp(inputFile)
    .toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true });
  if (channels !== 3) throw Error('Guided chroma denoise requires 3-channel RGB');
  const pixels = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
  chromaGuidedDenoise16(pixels, width, height, opts);
  await sharp(pixels, { raw: { width, height, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('srgb')
    .tiff({ compression: 'lzw' }).toFile(outputFile);
  return { file: outputFile, warnings: [] };
}
