// Same-scene / multi-camera exposure & white-balance consistency alignment.
// Uses local preview pixels (read-only) to compute highlight-safe relative exposure/WB deltas
// against a photographer-selected anchor frame and queues non-destructive 16-bit grade candidates.
import { existsSync } from 'node:fs';
import sharp from 'sharp';
import { analyzeTone } from './ui/reference.js';
import { settings, limits } from './ui/color.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundInt = (v, lo, hi) => Math.round(clamp(v, lo, hi));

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
  const strength = clamp(Number(options.strength ?? 0.85), 0.1, 1);
  const maxExposure = roundInt(Number(options.maxExposure ?? 85), 10, 120);
  const maxTemp = roundInt(Number(options.maxTemp ?? 28), 5, 50);
  const maxTint = roundInt(Number(options.maxTint ?? 18), 4, 35);
  const markFilter = options.mark === 'all' ? 'all' : 'edit';

  const candidates = project.items.filter(f =>
    f.analysis && f.preview && existsSync(f.preview) &&
    (markFilter === 'all' || f.mark === markFilter)
  );
  if (candidates.length < 2) {
    throw Error('至少需要 2 张已分析的照片才能进行同组/多机位一致性对齐');
  }

  let anchor = options.anchorFrame
    ? project.items.find(f => f.id === Number(options.anchorFrame))
    : candidates.reduce((a, b) => ((a.analysis?.score ?? -1) >= (b.analysis?.score ?? -1) ? a : b));
  if (!anchor || !anchor.preview || !existsSync(anchor.preview)) {
    throw Error('找不到有效的主参考帧');
  }

  const targetList = Array.isArray(options.targetFrames) && options.targetFrames.length
    ? candidates.filter(f => options.targetFrames.includes(f.id) || f.id === anchor.id)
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
  let queued = 0;
  let skipped = 0;
  const clampKey = (k, v) => {
    const [lo, hi] = limits(k);
    return Math.round(clamp(v, lo, hi));
  };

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
    const chosen = f.versions?.[f.choice];
    const base = chosen?.qa?.grade?.base ?? f.choice;
    const baseParams = mergeExisting && chosen?.qa?.grade?.params ? settings(chosen.qa.grade.params) : settings({});
    const merged = { ...baseParams };
    for (const k of ['exposure', 'temperature', 'tint', 'contrast']) {
      if (item.params[k]) merged[k] = clampKey(k, (merged[k] || 0) + item.params[k]);
    }
    const finalParams = settings(merged);
    if (!Object.values(finalParams).some(Boolean)) {
      skipped++;
      continue;
    }
    const mask = mergeExisting && chosen?.qa?.grade?.mask ? chosen.qa.grade.mask : undefined;
    book.action(project, { op: 'grade', frame: f.id, base, params: finalParams, ...(mask && { mask }) });
    queued++;
  }
  return { queued, skipped, anchorFrame: plan.anchor.frame };
}
