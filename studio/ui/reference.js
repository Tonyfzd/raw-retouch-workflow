// Reference-guided grading analyzer shared by browser Color Studio and Node tests.
// Produces conservative, bounded color.js starting parameters with highlight protection.
import { settings } from './color.js';

const BAND_KEYS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta'];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundInt = (v, lo, hi) => Math.round(clamp(v, lo, hi));

function hueBand(r, g, b, hi, chroma) {
  let h = hi === r ? (g - b) / chroma : hi === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
  if (h < 0) h += 6;
  const idx = h < 1 ? h * 2 : h < 4 ? h + 1 : h < 5 ? (h - 4) * 2 + 5 : h + 2;
  return Math.min(7, Math.floor(idx));
}

export function analyzeTone(pixels, stride = 4) {
  if (!pixels || pixels.length < stride) throw Error('Invalid image buffer');
  const count = Math.floor(pixels.length / stride);
  const hist = new Uint32Array(256);
  const bandCount = new Uint32Array(8);
  const bandSat = new Float64Array(8);
  let wbCount = 0, sumR = 0, sumG = 0, sumB = 0, sumY = 0;
  let sumChroma = 0, colorful = 0;

  for (let i = 0; i < count * stride; i += stride) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    hist[Math.min(255, Math.max(0, Math.round(y)))]++;
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), diff = hi - lo;
    const sat = diff / (hi + 8);
    sumChroma += sat;
    if (sat > 0.08) {
      colorful++;
      const band = hueBand(r, g, b, hi, diff);
      bandCount[band]++;
      bandSat[band] += sat;
    }
    if (y >= 20 && y <= 235) {
      wbCount++;
      sumR += r; sumG += g; sumB += b; sumY += y;
    }
  }

  const quantile = q => {
    let acc = 0;
    const target = q * count;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  };

  const p05 = quantile(0.05), p20 = quantile(0.20), p50 = quantile(0.50);
  const p85 = quantile(0.85), p98 = quantile(0.98);
  const denom = Math.max(sumY, wbCount || 1);
  const warmth = wbCount ? (sumR - sumB) / denom : 0;
  const tintBias = wbCount ? (0.5 * (sumR + sumB) - sumG) / denom : 0;
  const avgChroma = sumChroma / count;
  const isMono = avgChroma < 0.032 && colorful / count < 0.04;
  const bands = BAND_KEYS.map((_, idx) => ({
    share: bandCount[idx] / count,
    sat: bandCount[idx] ? bandSat[idx] / bandCount[idx] : 0
  }));

  return {
    p05, p20, p50, p85, p98,
    spread: Math.max(1, p85 - p20),
    warmth, tintBias, avgChroma, isMono, bands
  };
}

export function matchReference(srcPixels, refPixels, { stride = 4, strength = 0.78 } = {}) {
  const s = clamp(Number(strength) || 0.78, 0.1, 1);
  const src = analyzeTone(srcPixels, stride);
  const ref = analyzeTone(refPixels, stride);

  // 1. Exposure with highlight protection guard.
  const rawExp = 220 * Math.log2(clamp(ref.p50, 14, 232) / clamp(src.p50, 14, 232)) * s;
  const safeMaxExp = Math.max(0, 220 * Math.log2(248 / Math.max(src.p98, 1)) + 14);
  const guardedHighlight = rawExp > safeMaxExp && rawExp > 12;
  const exposure = roundInt(Math.min(rawExp, safeMaxExp), -85, 85);
  const gain = 2 ** (exposure / 220);

  // 2. Contrast, shadows, highlights, blacks and whites relative to exposure-aligned source.
  const alignedSpread = Math.max(1, src.spread * gain);
  const contrast = roundInt(((ref.spread - alignedSpread) / 2.2) * s, -35, 35);
  const shadows = roundInt(((ref.p20 - src.p20 * gain) / 1.8) * s, -35, 40);
  const highlights = roundInt(((ref.p98 - Math.min(255, src.p98 * gain)) / 1.9) * s, -45, 30);
  const blacks = roundInt(((ref.p05 - src.p05 * gain) / 1.9) * s, -25, 25);
  const whites = roundInt((((ref.p98 - ref.p85) - (src.p98 - src.p85) * gain) / 2.4) * s, -20, 20);

  // 3. White balance & tint inverted from color.js channel coefficients.
  const rawParams = { exposure, contrast, highlights, shadows, whites, blacks };
  if (ref.isMono) {
    rawParams.mono = 100;
  } else {
    rawParams.temperature = roundInt(((ref.warmth - src.warmth) / 0.004) * s, -45, 45);
    rawParams.tint = roundInt(((ref.tintBias - src.tintBias) / 0.0024) * s, -30, 30);
    const satRatio = (ref.avgChroma + 0.04) / (src.avgChroma + 0.04);
    const satDelta = (satRatio - 1) * 65 * s;
    rawParams.vibrance = roundInt(satDelta * 0.7, -25, 30);
    rawParams.saturation = roundInt(satDelta * 0.45, -25, 20);
    // 4. Selective band saturation only when both images carry meaningful presence in that hue band.
    for (let i = 0; i < BAND_KEYS.length; i++) {
      if (src.bands[i].share >= 0.015 && ref.bands[i].share >= 0.015) {
        const bandRatio = (ref.bands[i].sat + 0.05) / (src.bands[i].sat + 0.05);
        const delta = roundInt((bandRatio - 1) * 45 * s, -22, 22);
        if (Math.abs(delta) >= 3) rawParams[BAND_KEYS[i]] = delta;
      }
    }
  }

  const params = settings(rawParams);
  const summary = {
    lumaDiff: Math.round(ref.p50 - src.p50),
    contrastDiff: Math.round(ref.spread - src.spread),
    warmthDiff: Math.round((ref.warmth - src.warmth) * 100),
    satDiff: Math.round((ref.avgChroma - src.avgChroma) * 100),
    mono: ref.isMono,
    guardedHighlight
  };
  return { params, summary };
}
