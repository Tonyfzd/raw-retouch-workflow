// Same-scene / multi-camera exposure & white-balance consistency alignment.
// Uses local preview pixels (read-only) to compute highlight-safe relative exposure/WB deltas
// against a photographer-selected anchor frame and queues non-destructive 16-bit grade candidates.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { analyzeTone } from './ui/reference.js';
import { settings, limits, hasTone } from './ui/color.js';
import { engines } from './engines.js';

const CONSISTENCY_KEYS = ['exposure', 'temperature', 'tint', 'contrast'];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundInt = (v, lo, hi) => Math.round(clamp(v, lo, hi));
const finiteNum = (v, fallback) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

async function inspectFramePreview(file) {
  const { data } = await sharp(file, { failOn: 'error' })
    .rotate()
    .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return analyzeTone(data, 3);
}

export async function planConsistencyAlignment(project, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const strength = clamp(finiteNum(opts.strength, 0.85), 0.1, 1);
  const maxExposure = roundInt(finiteNum(opts.maxExposure, 85), 10, 120);
  const maxTemp = roundInt(finiteNum(opts.maxTemp, 28), 5, 50);
  const maxTint = roundInt(finiteNum(opts.maxTint, 18), 4, 35);
  const markFilter = opts.mark === 'all' ? 'all' : 'edit';

  const candidates = project.items.filter(f =>
    f.analysis && f.preview && existsSync(f.preview) &&
    (markFilter === 'all' || f.mark === markFilter)
  );
  if (candidates.length < 2) {
    throw Error('至少需要 2 张已分析的照片才能进行同组/多机位一致性对齐');
  }

  const hasAnchorOpt = opts.anchorFrame !== undefined && opts.anchorFrame !== null && opts.anchorFrame !== '';
  let anchor;
  if (hasAnchorOpt) {
    const anchorId = Number(opts.anchorFrame);
    if (!Number.isInteger(anchorId) || anchorId <= 0) {
      throw Error('找不到有效的主参考帧');
    }
    anchor = project.items.find(f => f.id === anchorId);
  } else {
    anchor = candidates.reduce((a, b) => ((a.analysis?.score ?? -1) >= (b.analysis?.score ?? -1) ? a : b));
  }
  if (!anchor || !anchor.analysis || !anchor.preview || !existsSync(anchor.preview)) {
    throw Error('找不到有效的主参考帧');
  }

  const targetList = Array.isArray(opts.targetFrames) && opts.targetFrames.length
    ? candidates.filter(f => opts.targetFrames.includes(f.id) || f.id === anchor.id)
    : candidates;
  if (!targetList.some(f => f.id === anchor.id)) targetList.unshift(anchor);

  const anchorTone = await inspectFramePreview(anchor.preview);
  const cameraMap = new Map();
  const items = [];

  for (const f of targetList) {
    const tone = f.id === anchor.id ? anchorTone : await inspectFramePreview(f.preview);
    const camera = f.camera || 'Unknown';
    if (!cameraMap.has(camera)) cameraMap.set(camera, { camera, count: 0, sumP50: 0, sumWarmth: 0, sumTint: 0 });
    const cg = cameraMap.get(camera);
    cg.count++;
    cg.sumP50 += tone.p50;
    cg.sumWarmth += tone.warmth;
    cg.sumTint += tone.tint;

    if (f.id === anchor.id) {
      items.push({
        frame: f.id,
        name: f.name,
        camera,
        isAnchor: true,
        p50: Math.round(tone.p50),
        warmth: Math.round(tone.warmth * 1000) / 1000,
        tint: Math.round(tone.tint * 1000) / 1000,
        deltaLuma: 0,
        deltaWarmth: 0,
        deltaTint: 0,
        params: settings({}),
        skipped: false
      });
      continue;
    }

    const deltaLuma = Math.round(anchorTone.p50 - tone.p50);
    const deltaWarmth = anchorTone.warmth - tone.warmth;
    const deltaTint = anchorTone.tint - tone.tint;

    // Convert midtone luminance ratio to conservative EV delta (100 = 1.00 EV) with highlight guard.
    const ratio = (anchorTone.p50 + 18) / (tone.p50 + 18);
    let exp = Math.log2(clamp(ratio, 0.45, 2.2)) * 95 * strength;
    if (exp > 0 && tone.p98 > 224) {
      const headroom = Math.max(0, (250 - tone.p98) / 26);
      exp = Math.min(exp, Math.round(headroom * 55));
    }
    const exposure = roundInt(exp, -maxExposure, maxExposure);

    // Match white balance gently only when neither frame is monochrome.
    const monochrome = anchorTone.isMonochrome || tone.isMonochrome;
    const temperature = monochrome ? 0 : roundInt(deltaWarmth * 190 * strength, -maxTemp, maxTemp);
    const tint = monochrome ? 0 : roundInt(deltaTint * 170 * strength, -maxTint, maxTint);

    // Subtle contrast alignment when dynamic range spans diverge significantly.
    const contrast = roundInt(((anchorTone.p85 - anchorTone.p20) - (tone.p85 - tone.p20)) * 0.18 * strength, -15, 15);

    const deltaParams = settings({
      exposure: Math.abs(exposure) >= 3 ? exposure : 0,
      temperature: Math.abs(temperature) >= 2 ? temperature : 0,
      tint: Math.abs(tint) >= 2 ? tint : 0,
      contrast: Math.abs(contrast) >= 3 ? contrast : 0
    });
    const skipped = !Object.values(deltaParams).some(Boolean);

    items.push({
      frame: f.id,
      name: f.name,
      camera,
      isAnchor: false,
      p50: Math.round(tone.p50),
      warmth: Math.round(tone.warmth * 1000) / 1000,
      tint: Math.round(tone.tint * 1000) / 1000,
      deltaLuma,
      deltaWarmth: Math.round(deltaWarmth * 1000) / 1000,
      deltaTint: Math.round(deltaTint * 1000) / 1000,
      params: deltaParams,
      skipped
    });
  }

  const cameras = [...cameraMap.values()].map(c => ({
    camera: c.camera,
    count: c.count,
    avgP50: Math.round(c.sumP50 / c.count),
    avgWarmth: Math.round((c.sumWarmth / c.count) * 1000) / 1000,
    avgTint: Math.round((c.sumTint / c.count) * 1000) / 1000
  }));

  return {
    projectId: project.id,
    anchor: {
      frame: anchor.id,
      name: anchor.name,
      camera: anchor.camera || 'Unknown',
      p50: Math.round(anchorTone.p50),
      warmth: Math.round(anchorTone.warmth * 1000) / 1000,
      tint: Math.round(anchorTone.tint * 1000) / 1000
    },
    strength,
    cameraCount: cameras.length,
    cameras,
    alignedCount: items.filter(x => !x.isAnchor && !x.skipped).length,
    items
  };
}

export function applyConsistencyAlignment(book, project, plan, { mergeExisting = true } = {}) {
  book.assertEditable(project);
  if (!plan || typeof plan !== 'object') throw Error('无效的一致性对齐方案');
  let queued = 0;
  let skipped = 0;
  let maskOmitted = 0;
  const clampKey = (k, v) => {
    const [lo, hi] = limits(k);
    return Math.round(clamp(v, lo, hi));
  };

  // Validate and build all grade operations up front before mutating or saving.
  const pendingOps = [];
  for (const item of plan.items || []) {
    if (item.isAnchor || item.skipped) {
      skipped++;
      continue;
    }
    const f = project.items.find(x => x.id === item.frame);
    if (!f || !f.analysis) {
      skipped++;
      continue;
    }
    const versions = f.versions || {};
    const chosen = Object.hasOwn(versions, f.choice) ? versions[f.choice] : null;
    const base = chosen?.qa?.grade?.base ?? f.choice ?? 'original';
    const baseQa = typeof base === 'string' && Object.hasOwn(versions, base) ? versions[base]?.qa : null;
    if (base !== 'original' && (!baseQa || (!engines.includes(base) && !baseQa.psReturn && !baseQa.protection))) {
      skipped++;
      continue;
    }

    const hasExistingGrade = Boolean(mergeExisting && chosen?.qa?.grade?.params);
    const rawBaseParams = hasExistingGrade ? settings(chosen.qa.grade.params) : settings({});
    // Strip any previously applied consistency delta on this chosen grade so re-running never double-stacks.
    const priorDelta = hasExistingGrade && f.consistency && Object.hasOwn(f.consistency, f.choice)
      ? f.consistency[f.choice]?.delta
      : null;
    const preDelta = { ...rawBaseParams };
    if (priorDelta && typeof priorDelta === 'object') {
      for (const k of CONSISTENCY_KEYS) {
        if (Number.isFinite(priorDelta[k]) && priorDelta[k]) {
          preDelta[k] = clampKey(k, (preDelta[k] || 0) - priorDelta[k]);
        }
      }
    }

    const merged = { ...preDelta };
    const appliedDelta = {};
    for (const k of CONSISTENCY_KEYS) {
      const delta = Number.isFinite(item.params?.[k]) ? item.params[k] : 0;
      if (delta) {
        merged[k] = clampKey(k, (merged[k] || 0) + delta);
        appliedDelta[k] = merged[k] - (preDelta[k] || 0);
      }
    }
    const finalParams = settings(merged);
    if (!Object.values(finalParams).some(Boolean)) {
      skipped++;
      continue;
    }

    let mask;
    const reqMask = mergeExisting && chosen?.qa?.grade?.mask && chosen.qa.grade.mask.scope !== 'full'
      ? chosen.qa.grade.mask
      : null;
    if (reqMask) {
      const validScope = ['subject', 'background'].includes(reqMask.scope);
      const validVer = typeof reqMask.version === 'string' && reqMask.version;
      const mv = validVer && Object.hasOwn(versions, reqMask.version) ? versions[reqMask.version] : null;
      if (validScope && hasTone(finalParams) && mv?.qa?.subject && mv.file && !baseQa?.cropped &&
          existsSync(join(dirname(mv.file), 'subject.png'))) {
        mask = { version: reqMask.version, scope: reqMask.scope };
      } else {
        maskOmitted++;
      }
    }

    const grade = {
      base,
      params: finalParams,
      ...(mask && { mask }),
      ...(finalParams.straighten && { rotationVersion: 2 })
    };
    const engine = 'grade-' + createHash('sha256').update(JSON.stringify(grade)).digest('hex').slice(0, 16);
    pendingOps.push({ f, grade, engine, appliedDelta });
  }

  for (const { f, grade, engine, appliedDelta } of pendingOps) {
    if (!f.consistency || typeof f.consistency !== 'object') f.consistency = {};
    const pendingEngines = new Set(
      project.jobs
        .filter(j => j.frame === f.id && ['running', 'queued', 'blocked'].includes(j.status))
        .map(j => j.engine)
    );
    for (const k of Object.keys(f.consistency)) {
      if (!Object.hasOwn(f.versions || {}, k) && !pendingEngines.has(k)) delete f.consistency[k];
    }
    f.consistency[engine] = { anchorFrame: plan.anchor?.frame ?? null, delta: appliedDelta };

    const beforeJobs = project.jobs.length;
    if (!f.versions.original) book.enqueue(project, f, 'version', 'original');
    if (!f.versions[engine]) book.enqueue(project, f, 'version', engine, grade);
    const queuedGrade = project.jobs.slice(beforeJobs).some(j => j.type === 'version' && j.engine === engine);
    if (queuedGrade) queued++;
    else skipped++;
  }

  if (pendingOps.length) book.save();
  return { queued, skipped, ...(maskOmitted && { maskOmitted }), anchorFrame: plan.anchor?.frame ?? null };
}
