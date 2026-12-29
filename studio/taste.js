// Pure-local personal aesthetic learning across saved style profiles and confirmed project grades.
// Returns anonymized numerical tendencies only — never file paths, filenames, or camera serials.
import { settings, limits, hasTone } from './ui/color.js';

const SKIP_KEYS = new Set([
  'straighten', 'cropAspect', 'cropZoom', 'cropX', 'cropY',
  'mono', 'shadowHue', 'highlightHue'
]);
const AESTHETIC_KEYS = Object.keys(settings()).filter(k => !SKIP_KEYS.has(k));

function weightedMedian(pairs) {
  if (!pairs.length) return 0;
  pairs.sort((a, b) => a[0] - b[0]);
  const total = pairs.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  for (const [val, w] of pairs) {
    acc += w;
    if (acc >= total / 2) return val;
  }
  return pairs[pairs.length - 1][0];
}

function circularMeanDeg(pairs) {
  let sx = 0, sy = 0;
  for (const [deg, w] of pairs) {
    const rad = deg * Math.PI / 180;
    sx += Math.cos(rad) * w;
    sy += Math.sin(rad) * w;
  }
  if (Math.hypot(sx, sy) < 1e-6) return 0;
  let deg = Math.round(Math.atan2(sy, sx) * 180 / Math.PI) % 360;
  return deg < 0 ? deg + 360 : deg;
}

function clampKey(key, v) {
  const [lo, hi] = limits(key);
  return Math.round(Math.min(hi, Math.max(lo, v)));
}

function extractTraits(p) {
  const traits = [];
  if (p.mono >= 50) traits.push('mono');
  else {
    if (p.temperature >= 6) traits.push('warm');
    else if (p.temperature <= -6) traits.push('cool');
    if (p.vibrance + p.saturation >= 14) traits.push('vivid');
    else if (p.vibrance + p.saturation <= -12) traits.push('muted');
  }
  if (p.contrast >= 10) traits.push('highContrast');
  else if (p.contrast <= -8) traits.push('softContrast');
  if (p.highlights <= -12) traits.push('highlightProtect');
  if (p.shadows >= 10) traits.push('shadowLift');
  if (p.fade >= 8) traits.push('matteFade');
  if (p.shadowSat >= 8 || p.highlightSat >= 8) traits.push('splitToned');
  return traits.slice(0, 4);
}

export function learnTaste(projects = [], profiles = [], targetGenre = 'general') {
  const genre = typeof targetGenre === 'string' && targetGenre ? targetGenre : 'general';
  const rawSamples = [];

  for (const prof of profiles || []) {
    if (!prof?.params) continue;
    try {
      rawSamples.push({
        params: settings(prof.params),
        genre: prof.genre || 'general',
        weight: 2.0,
        source: 'profile'
      });
    } catch {}
  }

  for (const proj of projects || []) {
    const pGenre = proj?.genre || 'general';
    for (const f of proj?.items || []) {
      const chosen = f?.choice && f?.versions?.[f.choice];
      const grade = chosen?.qa?.grade;
      if (!grade?.params) continue;
      if (grade.regions?.length && !hasTone(grade.params)) continue;
      if (f.mark === 'skip') continue;
      try {
        rawSamples.push({
          params: settings(grade.params),
          genre: pGenre,
          weight: f.mark === 'edit' ? 1.5 : 1.0,
          source: 'project'
        });
      } catch {}
    }
  }

  const samples = rawSamples.length;
  const genreSamples = rawSamples.filter(s => s.genre === genre).length;
  if (!samples) {
    return {
      genre,
      samples: 0,
      genreSamples: 0,
      confidence: 'none',
      params: settings(),
      traits: []
    };
  }

  const crossWeight = genreSamples >= 3 ? 0.15 : 0.35;
  const weighted = rawSamples.map(s => ({
    ...s,
    w: s.weight * (s.genre === genre ? 1 : crossWeight)
  }));

  const totalW = weighted.reduce((sum, s) => sum + s.w, 0);
  const monoW = weighted.filter(s => s.params.mono >= 50).reduce((sum, s) => sum + s.w, 0);
  const preferMono = genre === 'mono' || (totalW > 0 && monoW / totalW >= 0.6);

  // When learning color habits, ignore pure B&W frames so they don't wash out color preferences.
  const active = preferMono
    ? weighted.filter(s => s.params.mono >= 50)
    : weighted.filter(s => s.params.mono < 50);
  const pool = active.length ? active : weighted;

  const out = {};
  if (preferMono) out.mono = 100;

  for (const key of AESTHETIC_KEYS) {
    const med = weightedMedian(pool.map(s => [s.params[key], s.w]));
    const val = clampKey(key, med);
    if (val) out[key] = val;
  }

  if ((out.shadowSat || 0) >= 4) {
    const shPairs = pool.filter(s => s.params.shadowSat > 0).map(s => [s.params.shadowHue, s.w * s.params.shadowSat]);
    if (shPairs.length) out.shadowHue = circularMeanDeg(shPairs);
  } else {
    delete out.shadowSat;
  }
  if ((out.highlightSat || 0) >= 4) {
    const hiPairs = pool.filter(s => s.params.highlightSat > 0).map(s => [s.params.highlightHue, s.w * s.params.highlightSat]);
    if (hiPairs.length) out.highlightHue = circularMeanDeg(hiPairs);
  } else {
    delete out.highlightSat;
  }

  const params = settings(out);
  const effectiveCount = genreSamples >= 3 ? genreSamples : samples;
  const confidence = effectiveCount >= 7 ? 'high' : effectiveCount >= 3 ? 'medium' : 'low';
  return {
    genre,
    samples,
    genreSamples,
    confidence,
    params,
    traits: extractTraits(params)
  };
}

// Blend a photographer's learned aesthetic tendencies with highlight-safe per-photo autoLight.
export function blendPersonalStart(learnedParams, autoLightParams = {}) {
  const learned = settings(learnedParams || {});
  const autoExp = Number.isFinite(autoLightParams.exposure) ? autoLightParams.exposure : 0;
  const autoSh = Number.isFinite(autoLightParams.shadows) ? autoLightParams.shadows : 0;
  const autoHi = Number.isFinite(autoLightParams.highlights) ? autoLightParams.highlights : 0;

  // Keep exposure conservative: trust current frame's autoLight plus a capped personal bias.
  const expBias = Math.max(-20, Math.min(20, Math.round(learned.exposure * 0.35)));
  const exposure = clampKey('exposure', Math.min(autoExp + expBias, Math.max(autoExp, 28)));
  const shadows = clampKey('shadows', Math.round(autoSh * 0.65 + learned.shadows * 0.55));
  const highlights = clampKey('highlights', Math.min(autoHi, Math.round(autoHi * 0.7 + learned.highlights * 0.55)));

  return settings({
    ...learned,
    exposure,
    shadows,
    highlights,
    straighten: 0,
    cropAspect: 0,
    cropZoom: 0,
    cropX: 0,
    cropY: 0
  });
}
