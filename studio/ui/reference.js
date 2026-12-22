// Reference-guided & Master Color Imitation analyzer shared by browser Color Studio and Node tests.
// Extracts tonal curve, 3-zone split-toning, matte fade, and full 8-band HSL (Hue/Sat/Lum)
// with highlight protection and optional skin-tone guard.
import { settings } from './color.js';

const BAND_KEYS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta'];
const HUE_KEYS = ['hueRed', 'hueOrange', 'hueYellow', 'hueGreen', 'hueCyan', 'hueBlue', 'huePurple', 'hueMagenta'];
const LUM_KEYS = ['lumRed', 'lumOrange', 'lumYellow', 'lumGreen', 'lumCyan', 'lumBlue', 'lumPurple', 'lumMagenta'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundInt = (v, lo, hi) => Math.round(clamp(v, lo, hi));
const toHex = (r, g, b) => '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');

function rgbToHueDeg(r, g, b, hi, chroma) {
  let h = hi === r ? (g - b) / chroma : hi === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
  if (h < 0) h += 6;
  return h * 60;
}

function hueDegToBand(deg) {
  const h = deg / 60;
  const idx = h < 1 ? h * 2 : h < 4 ? h + 1 : h < 5 ? (h - 4) * 2 + 5 : h + 2;
  return Math.min(7, Math.floor(idx));
}

function tintVecToHueSat(dr, dg, db) {
  // Convert zero-luma chroma residual (dr, dg, db) in [-1, 1] to HSV hue deg & magnitude.
  const hi = Math.max(dr, dg, db);
  const lo = Math.min(dr, dg, db);
  const diff = hi - lo;
  if (diff < 1e-4) return { hue: 0, amp: 0 };
  const hue = Math.round(rgbToHueDeg(dr, dg, db, hi, diff)) % 360;
  return { hue: hue < 0 ? hue + 360 : hue, amp: diff };
}

function circularDegDiff(targetDeg, srcDeg) {
  let d = (targetDeg - srcDeg) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

export function analyzeTone(pixels, stride = 4) {
  if (!pixels || pixels.length < stride) throw Error('Invalid image buffer');
  const count = Math.floor(pixels.length / stride);
  const hist = new Uint32Array(256);
  const bandCount = new Uint32Array(8);
  const bandSat = new Float64Array(8);
  const bandLum = new Float64Array(8);
  const bandCos = new Float64Array(8);
  const bandSin = new Float64Array(8);
  let wbCount = 0, sumR = 0, sumG = 0, sumB = 0, sumY = 0;
  let shCount = 0, shR = 0, shG = 0, shB = 0, shY = 0;
  let midCount = 0, midR = 0, midG = 0, midB = 0;
  let hiCount = 0, hiR = 0, hiG = 0, hiB = 0, hiY = 0;
  let sumChroma = 0, colorful = 0;

  for (let i = 0; i < count * stride; i += stride) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    hist[Math.min(255, Math.max(0, Math.round(y)))]++;
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), diff = hi - lo;
    const sat = diff / (hi + 8);
    sumChroma += sat;
    if (sat > 0.08 && diff > 2) {
      colorful++;
      const deg = rgbToHueDeg(r, g, b, hi, diff);
      const band = hueDegToBand(deg);
      const rad = deg * Math.PI / 180;
      bandCount[band]++;
      bandSat[band] += sat;
      bandLum[band] += y / 255;
      bandCos[band] += Math.cos(rad) * sat;
      bandSin[band] += Math.sin(rad) * sat;
    }
    if (y >= 20 && y <= 235) {
      wbCount++;
      sumR += r; sumG += g; sumB += b; sumY += y;
    }
    if (y >= 10 && y < 92) {
      shCount++; shR += r; shG += g; shB += b; shY += y;
    } else if (y >= 92 && y <= 172) {
      midCount++; midR += r; midG += g; midB += b;
    } else if (y > 172 && y <= 248) {
      hiCount++; hiR += r; hiG += g; hiB += b; hiY += y;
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

  const p02 = quantile(0.02), p05 = quantile(0.05), p20 = quantile(0.20), p25 = quantile(0.25);
  const p50 = quantile(0.50), p75 = quantile(0.75), p85 = quantile(0.85), p95 = quantile(0.95), p98 = quantile(0.98);
  const denom = Math.max(sumY, wbCount || 1);
  const warmth = wbCount ? (sumR - sumB) / denom : 0;
  const tintBias = wbCount ? (0.5 * (sumR + sumB) - sumG) / denom : 0;
  const avgChroma = sumChroma / count;
  const isMono = avgChroma < 0.032 && colorful / count < 0.04;

  // Global midtone residual so split-toning captures purely shadow-vs-highlight color separation.
  const gR = wbCount ? (sumR - sumY) / (wbCount * 255) : 0;
  const gG = wbCount ? (sumG - sumY) / (wbCount * 255) : 0;
  const gB = wbCount ? (sumB - sumY) / (wbCount * 255) : 0;
  const shadowTint = shCount >= 8
    ? [(shR - shY) / (shCount * 255) - gR, (shG - shY) / (shCount * 255) - gG, (shB - shY) / (shCount * 255) - gB]
    : [0, 0, 0];
  const highlightTint = hiCount >= 8
    ? [(hiR - hiY) / (hiCount * 255) - gR, (hiG - hiY) / (hiCount * 255) - gG, (hiB - hiY) / (hiCount * 255) - gB]
    : [0, 0, 0];

  const palette = {
    shadow: shCount ? toHex(shR / shCount, shG / shCount, shB / shCount) : toHex(p20, p20, p20),
    mid: midCount ? toHex(midR / midCount, midG / midCount, midB / midCount) : toHex(p50, p50, p50),
    highlight: hiCount ? toHex(hiR / hiCount, hiG / hiCount, hiB / hiCount) : toHex(p85, p85, p85)
  };

  const bands = BAND_KEYS.map((_, idx) => {
    const n = bandCount[idx];
    let hue = null;
    if (n && (Math.abs(bandCos[idx]) > 1e-6 || Math.abs(bandSin[idx]) > 1e-6)) {
      hue = Math.atan2(bandSin[idx], bandCos[idx]) * 180 / Math.PI;
      if (hue < 0) hue += 360;
    }
    return {
      share: n / count,
      sat: n ? bandSat[idx] / n : 0,
      lum: n ? bandLum[idx] / n : 0,
      hue
    };
  });

  return {
    p02, p05, p20, p25, p50, p75, p85, p95, p98,
    spread: Math.max(1, p85 - p20),
    warmth, tintBias, avgChroma, isMono,
    shadowTint, highlightTint, palette, bands
  };
}

export function matchReference(srcInput, refInput, { stride = 4, strength = 0.78, skinGuard = true } = {}) {
  const s = clamp(Number(strength) || 0.78, 0.1, 1);
  const src = ArrayBuffer.isView(srcInput) || Array.isArray(srcInput) ? analyzeTone(srcInput, stride) : srcInput;
  const ref = ArrayBuffer.isView(refInput) || Array.isArray(refInput) ? analyzeTone(refInput, stride) : refInput;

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

  // 3. 4-zone Parametric Curve & Matte Fade signature (film roll-off & S-curve feel).
  const rawParams = { exposure, contrast, highlights, shadows, whites, blacks };
  const darkDiff = (ref.p25 - Math.min(255, src.p25 * gain)) - (ref.p50 - Math.min(255, src.p50 * gain)) * 0.5;
  const lightDiff = (ref.p75 - Math.min(255, src.p75 * gain)) - (ref.p50 - Math.min(255, src.p50 * gain)) * 0.5;
  const hiCurveDiff = (ref.p95 - Math.min(255, src.p95 * gain)) - (ref.p75 - Math.min(255, src.p75 * gain)) * 0.7;
  const cDarks = roundInt((darkDiff / 3.2) * s, -25, 25);
  const cLights = roundInt((lightDiff / 3.2) * s, -25, 25);
  const cHi = roundInt((hiCurveDiff / 3.5) * s, -25, 20);
  if (Math.abs(cDarks) >= 3) rawParams.curveDarks = cDarks;
  if (Math.abs(cLights) >= 3) rawParams.curveLights = cLights;
  if (Math.abs(cHi) >= 3) rawParams.curveHighlights = cHi;

  // Detect matte black-floor lift in master photo (e.g. film fade / Leica / Leiter mist).
  const fadeLift = ref.p02 - src.p02 * gain;
  if (ref.p02 >= 14 && fadeLift >= 6) {
    rawParams.fade = roundInt((fadeLift / 1.4) * s, 0, 36);
  }

  let guardedSkin = false;
  let splitApplied = false;

  // 4. Color balance, Split Toning (Shadow/Highlight color grading), and Full 8-Band HSL.
  if (ref.isMono) {
    rawParams.mono = 100;
  } else {
    rawParams.temperature = roundInt(((ref.warmth - src.warmth) / 0.004) * s, -45, 45);
    rawParams.tint = roundInt(((ref.tintBias - src.tintBias) / 0.0024) * s, -30, 30);
    const satRatio = (ref.avgChroma + 0.04) / (src.avgChroma + 0.04);
    const satDelta = (satRatio - 1) * 65 * s;
    rawParams.vibrance = roundInt(satDelta * 0.7, -25, 30);
    rawParams.saturation = roundInt(satDelta * 0.45, -25, 20);

    // 4a. Shadow & Highlight Split Toning (captures teal-orange, warm highlight / cool shadow, etc.).
    const dSh = [
      ref.shadowTint[0] - src.shadowTint[0],
      ref.shadowTint[1] - src.shadowTint[1],
      ref.shadowTint[2] - src.shadowTint[2]
    ];
    const shTone = tintVecToHueSat(dSh[0], dSh[1], dSh[2]);
    const shSat = roundInt((shTone.amp / 0.0045) * s, 0, 42);
    if (shSat >= 5) {
      rawParams.shadowHue = shTone.hue;
      rawParams.shadowSat = shSat;
      splitApplied = true;
    }

    const dHi = [
      ref.highlightTint[0] - src.highlightTint[0],
      ref.highlightTint[1] - src.highlightTint[1],
      ref.highlightTint[2] - src.highlightTint[2]
    ];
    const hiTone = tintVecToHueSat(dHi[0], dHi[1], dHi[2]);
    const hiSat = roundInt((hiTone.amp / 0.0045) * s, 0, 40);
    if (hiSat >= 5) {
      rawParams.highlightHue = hiTone.hue;
      rawParams.highlightSat = hiSat;
      splitApplied = true;
    }

    // 4b. Full 8-band HSL (Hue + Saturation + Luminance) with optional Skin-Tone Guard.
    // Real skin tones (12°-42°) span both band 0 (red/0°-30°) and band 1 (orange/30°-60°).
    const protectSkin = Boolean(skinGuard && (src.bands[0].share + src.bands[1].share) >= 0.02);
    for (let i = 0; i < BAND_KEYS.length; i++) {
      if (src.bands[i].share >= 0.015 && ref.bands[i].share >= 0.015) {
        const isSkinBand = protectSkin && (i === 0 || i === 1);
        // Saturation
        const bandRatio = (ref.bands[i].sat + 0.05) / (src.bands[i].sat + 0.05);
        let satVal = roundInt((bandRatio - 1) * 45 * s, -22, 22);
        if (isSkinBand && Math.abs(satVal) > 10) {
          satVal = roundInt(satVal * 0.45, -10, 10);
          guardedSkin = true;
        }
        if (Math.abs(satVal) >= 3) rawParams[BAND_KEYS[i]] = satVal;

        // Luminance
        let lumVal = roundInt((ref.bands[i].lum - src.bands[i].lum) * 75 * s, -22, 22);
        if (isSkinBand && Math.abs(lumVal) > 8) {
          lumVal = roundInt(lumVal * 0.45, -8, 8);
          guardedSkin = true;
        }
        if (Math.abs(lumVal) >= 3) rawParams[LUM_KEYS[i]] = lumVal;

        // Hue
        if (src.bands[i].hue !== null && ref.bands[i].hue !== null) {
          const degDiff = circularDegDiff(ref.bands[i].hue, src.bands[i].hue);
          let hueVal = roundInt((degDiff / 0.42) * s, -22, 22);
          if (isSkinBand && Math.abs(hueVal) > 6) {
            hueVal = roundInt(hueVal * 0.35, -6, 6);
            guardedSkin = true;
          }
          if (Math.abs(hueVal) >= 3) rawParams[HUE_KEYS[i]] = hueVal;
        }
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
    guardedHighlight,
    guardedSkin,
    splitApplied,
    palette: ref.palette
  };
  return { params, summary };
}
