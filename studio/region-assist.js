// v2.5 Local model assistance for understanding multi-object region annotations.
// Combines per-object ROI image statistics, bilingual photography intent parsing,
// optional local U2-NetP foreground context, and optional loopback-only local vision
// inference (SHIBARAW_LOCAL_VISION_URL). Strictly enforces the low-confidence and
// conflict gate: uncertain or conflicting notes NEVER auto-execute.
import sharp from 'sharp';
import { detectSubject, installed } from '../subject/model.js';
import {
  normalizeRegionList, isLockedObject, hasPreserveNote, hasCheckNote, hasAdjustNote,
  clampPreserveParams, sparseLocalParams, computeRegionStats, rasterizeRegionMask, clampLocalControl
} from './ui/regions.js';

export const ASSIST_CONFIDENCE_THRESHOLD = 0.65;
const ASSIST_MAX_SIDE = 320;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateLocalVisionUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { throw Error('本地视觉模型地址格式无效 / Invalid local vision URL'); }
  if (parsed.protocol !== 'http:') throw Error('本地视觉模型仅支持本机 http:// 回环地址 / Local vision URL must use http://');
  if (parsed.username || parsed.password) throw Error('本地视觉模型地址不允许包含凭据 / Credentials forbidden in local vision URL');
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw Error('安全拦截：本地视觉推理仅允许 127.0.0.1 / localhost 回环地址 / Non-loopback local vision URL blocked');
  }
  return parsed.toString();
}

export function inspectLocalVisionStatus(env = process.env) {
  const rawUrl = typeof env?.SHIBARAW_LOCAL_VISION_URL === 'string' ? env.SHIBARAW_LOCAL_VISION_URL.trim() : '';
  const model = typeof env?.SHIBARAW_LOCAL_VISION_MODEL === 'string' ? env.SHIBARAW_LOCAL_VISION_MODEL.trim().slice(0, 64) : '';
  let validUrl = null, urlError = '';
  if (rawUrl) {
    try { validUrl = validateLocalVisionUrl(rawUrl); } catch (e) { urlError = e.message; }
  }
  return {
    subjectModelInstalled: installed(),
    localVisionConfigured: Boolean(rawUrl),
    localVisionValid: Boolean(validUrl),
    localVisionModel: model || 'local-vision',
    ...(urlError && { localVisionError: urlError })
  };
}

// Deterministic bilingual photography editing intent parser.
const INTENT_RULES = [
  {
    id: 'lift_shadows',
    re: /(提亮?暗部|提亮?阴影|抬暗部|暗部细节|阴影提亮|亮一点.*阴影|lift\s*shadow|brighten\s*shadow|open\s*shadow)/i,
    effects: { shadows: 24, exposure: 10 },
    polarity: 'shadow_up'
  },
  {
    id: 'recover_highlights',
    re: /(压暗?高光|降低?高光|高光压|高光细节|防过曝|亮部压|压反光|降低.*反光|recover\s*highlight|lower\s*highlight|tame\s*highlight|reduce\s*glare)/i,
    effects: { highlights: -28, whites: -10 },
    polarity: 'highlight_down'
  },
  {
    id: 'brighten',
    re: /(提亮|加亮|亮一点|增亮|曝光加|提高曝光|brighten|lighter|expose\s*up)/i,
    effects: { exposure: 22, shadows: 10 },
    polarity: 'bright'
  },
  {
    id: 'darken',
    re: /(压暗|暗一点|降暗|降曝光|降低曝光|变暗|darken|darker|expose\s*down)/i,
    effects: { exposure: -22, highlights: -10 },
    polarity: 'dark'
  },
  {
    id: 'deepen_blacks',
    re: /(压黑|加深暗部|黑位压|更深沉|deepen\s*black|richer\s*black)/i,
    effects: { blacks: -14, contrast: 8 },
    polarity: 'black_down'
  },
  {
    id: 'more_contrast',
    re: /(增强对比|加对比|更有层次|层次感|反差强|更立体|通透|more\s*contrast|punchy|crisp)/i,
    effects: { contrast: 16, blacks: -6, highlights: -6 },
    polarity: 'contrast_up'
  },
  {
    id: 'soft_contrast',
    re: /(柔和|降反差|降低对比|平缓|柔一点|soft\s*contrast|softer|gentle\s*tone)/i,
    effects: { contrast: -14, shadows: 8, highlights: -8 },
    polarity: 'contrast_down'
  },
  {
    id: 'matte_fade',
    re: /(胶片|褪色|雾面|matte|fade|filmic)/i,
    effects: { fade: 14, blacks: 8, contrast: -6 },
    polarity: 'fade'
  },
  {
    id: 'warmer',
    re: /(暖一点|偏暖|温暖|金黄|暖调|加暖|warmer|warm\s*tone|golden)/i,
    effects: { temperature: 16, tint: 2 },
    polarity: 'warm'
  },
  {
    id: 'cooler',
    re: /(冷一点|偏冷|清冷|冷调|蓝调|降温|cooler|cool\s*tone|colder)/i,
    effects: { temperature: -16 },
    polarity: 'cool'
  },
  {
    id: 'more_vivid',
    re: /(鲜艳|提饱和|更鲜明|浓郁|色彩饱满|vivid|more\s*vibrant|boost\s*color|more\s*saturated)/i,
    effects: { vibrance: 18, saturation: 8 },
    polarity: 'sat_up'
  },
  {
    id: 'less_saturated',
    re: /(降饱和|低饱和|清淡|素雅|淡一点|去溢色|less\s*saturated|desaturate|muted)/i,
    effects: { saturation: -16, vibrance: -8 },
    polarity: 'sat_down'
  },
  {
    id: 'mono',
    re: /(黑白|单色|银盐|monochrome|black\s*and\s*white|b&w)/i,
    effects: { mono: 100, contrast: 14 },
    polarity: 'mono'
  },
  {
    id: 'natural_red',
    re: /(红(?:色|调)?保持自然|红(?:色)?不过饱和|压一点红|natural\s*red|tame\s*red)/i,
    effects: { red: -8, saturation: -4 },
    polarity: 'hsl_red'
  },
  {
    id: 'boost_red',
    re: /(红(?:色)?更鲜|提亮红|突出红|vibrant\s*red|richer\s*red)/i,
    effects: { red: 14, lumRed: 4 },
    polarity: 'hsl_red'
  },
  {
    id: 'natural_skin',
    re: /(肤色自然|保护肤色|人像肤色|皮肤自然|natural\s*skin|skin\s*tone)/i,
    effects: { orange: -6, lumOrange: 6 },
    polarity: 'hsl_skin'
  },
  {
    id: 'blue_sky',
    re: /(蓝天压|天空更蓝|压低蓝|深蓝|deeper\s*blue|blue\s*sky)/i,
    effects: { lumBlue: -16, blue: 10 },
    polarity: 'hsl_blue'
  },
  {
    id: 'lush_green',
    re: /(树林|绿植|草地|植被|树叶).*(翠绿|鲜绿|通透|提亮)|((greener|lush)\s*(foliage|trees|grass|leaves))/i,
    effects: { green: 10, lumGreen: 6 },
    polarity: 'hsl_green'
  }
];

const NON_ADJUST_KEYWORDS = /(保留|保护|纹理|细节|倒影|轮廓|锁定|不改|保持原样|不要动|检查|核对|preserve|keep\s*detail|texture|reflection|lock|do\s*not\s*change|inspect|check)/i;

export function parseNoteIntents(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    return { understood: false, matchedIntents: [], effects: {}, contradictions: [], multiplier: 1, naturalGuard: false };
  }
  const gentle = /(轻微|微微|轻提|一点点|稍微|略微|克制|slightly|subtle|gentle|a bit)/i.test(text);
  const strong = /(明显|大幅|强烈|显著|heavy|strong|dramatic)/i.test(text);
  const naturalGuard = /(保持自然|自然|克制|不过度|不要过曝|保留层次|natural|restrained|subtle)/i.test(text);
  const multiplier = gentle ? 0.6 : strong ? 1.3 : 1.0;

  const matched = [];
  const polarities = new Set();
  for (const rule of INTENT_RULES) {
    if (rule.re.test(text)) {
      matched.push(rule);
      polarities.add(rule.polarity);
    }
  }

  // Avoid double-triggering generic brighten when lift_shadows is the sole explicit lighting intent.
  const filtered = matched.filter(r => {
    if (r.id === 'brighten' && polarities.has('shadow_up') && !/(整体提亮|全区提亮|曝光加|提高曝光|brighten\s+all)/i.test(text)) {
      return false;
    }
    if (r.id === 'darken' && polarities.has('highlight_down') && !/(整体压暗|降曝光|降低曝光)/i.test(text)) {
      return false;
    }
    return true;
  });

  const activePolarities = new Set(filtered.map(r => r.polarity));
  const contradictions = [];
  if (activePolarities.has('bright') && activePolarities.has('dark')) {
    contradictions.push('同一要求同时包含提亮与压暗 / Contradictory brighten and darken');
  }
  if (activePolarities.has('warm') && activePolarities.has('cool')) {
    contradictions.push('同一要求同时包含偏暖与偏冷 / Contradictory warm and cool');
  }
  if (activePolarities.has('contrast_up') && activePolarities.has('contrast_down')) {
    contradictions.push('同一要求同时包含增反差与降反差 / Contradictory contrast intents');
  }
  if (activePolarities.has('sat_up') && activePolarities.has('sat_down')) {
    contradictions.push('同一要求同时包含提饱和与降饱和 / Contradictory saturation intents');
  }

  const effects = {};
  for (const rule of filtered) {
    for (const [k, delta] of Object.entries(rule.effects)) {
      const scaled = k === 'mono' ? delta : Math.round(delta * multiplier);
      effects[k] = clampLocalControl(k, (effects[k] || 0) + scaled);
    }
  }

  const understood = filtered.length > 0;
  return {
    understood,
    matchedIntents: filtered.map(r => r.id),
    effects,
    contradictions,
    multiplier,
    naturalGuard,
    hasNonAdjustCue: NON_ADJUST_KEYWORDS.test(text)
  };
}

async function queryLocalVisionModel({ url, model, jpegB64, objects, genre, fetchFn = fetch, signal }) {
  const prompt = [
    'You are a restrained local photography assistant.',
    'Analyze the annotated image and region objects. Return ONLY valid JSON with key "objects":',
    '[{"id": number, "confidence": 0..1, "params": {exposure?, contrast?, highlights?, shadows?, whites?, blacks?, temperature?, tint?, vibrance?, saturation?}, "reason": string}].',
    'Never modify objects marked with note type "lock" or pure "check". Keep deltas subtle (-45..45).',
    `Genre: ${genre || 'general'}`,
    'Objects: ' + JSON.stringify(objects.map(o => ({ id: o.id, name: o.name, notes: o.notes })))
  ].join('\n');

  const isOllama = /\/api\/chat\b/i.test(url);
  const payload = isOllama
    ? {
        model,
        stream: false,
        format: 'json',
        messages: [{ role: 'user', content: prompt, images: [jpegB64] }]
      }
    : {
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpegB64 } }
          ]
        }]
      };

  const timeoutSignal = AbortSignal.timeout(20_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: combinedSignal
  });
  if (!res.ok) throw Error(`Local vision HTTP ${res.status}`);
  const data = await res.json();
  const content = isOllama ? data?.message?.content : data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw Error('Empty local vision response');
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(trimmed);
  if (!parsed || !Array.isArray(parsed.objects)) throw Error('Malformed local vision JSON');
  return parsed.objects;
}

export async function assistRegions(imagePath, rawObjects, options = {}) {
  const objects = normalizeRegionList(rawObjects || []);
  const genre = typeof options.genre === 'string' ? options.genre : 'general';
  const requestedMode = options.mode === 'local-vision' ? 'local-vision' : 'local';
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const isInstalledFn = options.isInstalledFn ?? installed;
  const detectSubjectFn = options.detectSubjectFn ?? detectSubject;
  const subjectMaskPath = options.subjectMaskPath || null;

  const modelStatus = {
    ...inspectLocalVisionStatus(env),
    subjectModelInstalled: Boolean(subjectMaskPath || isInstalledFn())
  };

  // Load downscaled RGB preview for ROI pixel statistics.
  const { data: rgb, info } = await sharp(imagePath)
    .autoOrient()
    .resize(ASSIST_MAX_SIDE, ASSIST_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height;

  // Optional local U2-NetP foreground context (never required; never crashes if absent/uncertain).
  let saliency = null;
  let subjectPriorUsed = false;
  if (options.useSubjectPrior !== false && modelStatus.subjectModelInstalled) {
    try {
      if (subjectMaskPath) {
        saliency = await sharp(subjectMaskPath).resize(w, h, { fit: 'fill' }).greyscale().raw().toBuffer();
        subjectPriorUsed = true;
      } else {
        const det = await detectSubjectFn(imagePath);
        if (det?.bytes?.length === 320 * 320) {
          saliency = await sharp(det.bytes, { raw: { width: 320, height: 320, channels: 1 } })
            .resize(w, h, { fit: 'fill' }).raw().toBuffer();
          subjectPriorUsed = true;
        }
      }
    } catch { /* fallback to pure ROI stats */ }
  }

  // Optional loopback-only local vision inference.
  let visionById = null;
  let engine = subjectPriorUsed ? 'local+u2net' : 'local-rules';
  let visionNotice = '';
  if (requestedMode === 'local-vision') {
    if (!modelStatus.localVisionConfigured) {
      visionNotice = '未配置本地视觉推理端点（SHIBARAW_LOCAL_VISION_URL），已使用本地标注与区域统计理解 / Local vision URL not configured; fell back to local analysis';
    } else if (!modelStatus.localVisionValid) {
      throw Error(modelStatus.localVisionError || '本地视觉模型地址被安全策略拒绝 / Local vision URL blocked');
    } else {
      try {
        const validUrl = validateLocalVisionUrl(env.SHIBARAW_LOCAL_VISION_URL);
        const jpeg = await sharp(imagePath)
          .autoOrient()
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        const items = await queryLocalVisionModel({
          url: validUrl,
          model: modelStatus.localVisionModel,
          jpegB64: jpeg.toString('base64'),
          objects,
          genre,
          fetchFn,
          signal: options.signal
        });
        visionById = new Map();
        for (const item of items) {
          if (item && Number.isInteger(item.id)) visionById.set(item.id, item);
        }
        engine = 'local-vision';
      } catch (err) {
        visionNotice = `本地视觉推理未响应（${err.message}），已安全回退到本地标注理解 / Local vision unavailable; fell back to local analysis`;
      }
    }
  }

  const results = [];
  for (const obj of objects) {
    const roiStats = computeRegionStats(rgb, w, h, 3, obj);
    let foregroundOverlap = null;
    if (saliency) {
      const { left, top, w: bw, h: bh, alpha } = rasterizeRegionMask(obj, w, h, { lockMode: true });
      let fg = 0, cnt = 0;
      for (let y = 0; y < bh; y++) {
        const row = y * bw, py = top + y;
        for (let x = 0; x < bw; x++) {
          if (alpha[row + x] >= 128) {
            cnt++;
            if (saliency[py * w + left + x] >= 128) fg++;
          }
        }
      }
      foregroundOverlap = cnt ? Math.round((fg / cnt) * 1000) / 1000 : 0;
    }

    const locked = isLockedObject(obj);
    const hasAdj = hasAdjustNote(obj);
    const hasPres = hasPreserveNote(obj);
    const hasChk = hasCheckNote(obj);
    const conflicts = [];
    const reasons = [];
    const trace = [];

    if (locked) {
      if (hasAdj) {
        conflicts.push('对象同时包含「锁定不改」与「调整」要求，保护优先，已拒绝自动调参 / Conflict between lock and adjust notes');
      }
      for (let i = 0; i < obj.notes.length; i++) {
        trace.push({
          noteIndex: i,
          type: obj.notes[i].type,
          text: obj.notes[i].text,
          understood: true,
          matchedIntents: obj.notes[i].type === 'lock' ? ['lock'] : ['blocked_by_lock']
        });
      }
      results.push({
        id: obj.id,
        name: obj.name,
        action: 'lock',
        confidence: conflicts.length ? 0.3 : 1.0,
        lowConfidence: conflicts.length > 0,
        autoApply: false,
        conflict: conflicts.length > 0,
        conflicts,
        reasons: conflicts.length ? conflicts : ['锁定区域受保护，16 位渲染保持原像素零偏移 / Locked region preserved bit-for-bit'],
        trace,
        roiStats,
        ...(foregroundOverlap !== null && { foregroundOverlap }),
        suggestedParams: {}
      });
      continue;
    }

    if (hasChk && !hasAdj && !hasPres) {
      const checkNotes = [];
      if (roiStats.highlightClipPct >= 1) checkNotes.push(`高光溢出 ${roiStats.highlightClipPct}%`);
      if (roiStats.shadowClipPct >= 3) checkNotes.push(`暗部死黑 ${roiStats.shadowClipPct}%`);
      if (!checkNotes.length) checkNotes.push(`平均亮度 ${roiStats.meanLuma}，影调正常`);
      for (let i = 0; i < obj.notes.length; i++) {
        trace.push({ noteIndex: i, type: obj.notes[i].type, text: obj.notes[i].text, understood: true, matchedIntents: ['check'] });
      }
      results.push({
        id: obj.id,
        name: obj.name,
        action: 'check',
        confidence: 0.95,
        lowConfidence: false,
        autoApply: false,
        conflict: false,
        conflicts: [],
        reasons: ['只检查对象不改像素：' + checkNotes.join('，')],
        trace,
        roiStats,
        ...(foregroundOverlap !== null && { foregroundOverlap }),
        suggestedParams: {}
      });
      continue;
    }

    // Evaluate adjustable / preserve notes.
    const combined = {};
    let adjustNotesCount = 0;
    let understoodAdjust = 0;
    let naturalGuard = hasPres;
    const allPolarities = new Set();

    for (let i = 0; i < obj.notes.length; i++) {
      const note = obj.notes[i];
      if (note.type === 'preserve' || note.type === 'check') {
        trace.push({ noteIndex: i, type: note.type, text: note.text, understood: true, matchedIntents: [note.type] });
        continue;
      }
      adjustNotesCount++;
      const parsed = parseNoteIntents(note.text);
      if (parsed.naturalGuard) naturalGuard = true;
      for (const c of parsed.contradictions) conflicts.push(c);
      if (parsed.understood) {
        understoodAdjust++;
        for (const intent of parsed.matchedIntents) {
          if (intent === 'brighten') allPolarities.add('bright');
          if (intent === 'darken') allPolarities.add('dark');
          if (intent === 'warmer') allPolarities.add('warm');
          if (intent === 'cooler') allPolarities.add('cool');
        }
        for (const [k, delta] of Object.entries(parsed.effects)) {
          combined[k] = clampLocalControl(k, (combined[k] || 0) + delta);
        }
      }
      trace.push({
        noteIndex: i,
        type: note.type,
        text: note.text,
        understood: parsed.understood,
        matchedIntents: parsed.matchedIntents,
        effects: parsed.effects
      });
    }

    // Cross-note contradiction checks on the same object.
    if (allPolarities.has('bright') && allPolarities.has('dark')) {
      conflicts.push('多条要求之间存在提亮与压暗冲突 / Conflicting brighten and darken across notes');
    }
    if (allPolarities.has('warm') && allPolarities.has('cool')) {
      conflicts.push('多条要求之间存在偏暖与偏冷冲突 / Conflicting warm and cool across notes');
    }

    // Merge optional loopback local-vision suggestion (strictly validated).
    let visionConf = null;
    if (visionById?.has(obj.id)) {
      const vItem = visionById.get(obj.id);
      try {
        const vParams = sparseLocalParams(vItem.params || {});
        if (typeof vItem.confidence === 'number' && Number.isFinite(vItem.confidence)) {
          visionConf = Math.max(0, Math.min(1, vItem.confidence));
        }
        if (Object.keys(vParams).length && !conflicts.length) {
          for (const [k, val] of Object.entries(vParams)) {
            const bounded = clampLocalControl(k, Math.max(-45, Math.min(45, val)));
            combined[k] = combined[k] ? Math.round((combined[k] + bounded) / 2) : bounded;
          }
          if (typeof vItem.reason === 'string' && vItem.reason.trim()) {
            reasons.push('本地视觉建议：' + vItem.reason.trim().slice(0, 120));
          }
        }
      } catch {
        reasons.push('本地视觉返回的非法参数已忽略 / Ignored invalid local vision params');
      }
    }

    // Image-aware safety calibration using actual ROI statistics.
    if (roiStats.highlightClipPct >= 2 && (combined.exposure || 0) > 8) {
      const overflow = combined.exposure - 8;
      combined.exposure = 8;
      combined.shadows = clampLocalControl('shadows', (combined.shadows || 0) + Math.round(overflow * 0.7));
      combined.highlights = clampLocalControl('highlights', Math.min(combined.highlights || 0, -14));
      reasons.push(`区域高光溢出 ${roiStats.highlightClipPct}%，已改用阴影提亮并压回高光`);
    }
    if (roiStats.shadowClipPct >= 5 && (combined.blacks || 0) < -8) {
      combined.blacks = -8;
      reasons.push(`区域暗部偏死黑 (${roiStats.shadowClipPct}%)，已限制黑阶下压`);
    }
    if (naturalGuard && (combined.saturation || 0) > 12) {
      combined.saturation = 12;
    }

    let suggestedParams = sparseLocalParams(hasPres ? clampPreserveParams(combined) : combined);

    // Honest confidence computation + strict low-confidence gate.
    let conf = 0.84;
    if (adjustNotesCount === 0) {
      conf = 0.4;
      reasons.push('未包含明确的调整要求，请填写具体修图要求或手动微调 / No explicit adjust notes');
    } else if (understoodAdjust === 0) {
      conf = visionConf !== null && Object.keys(suggestedParams).length ? Math.min(0.62, visionConf) : 0.32;
      reasons.push('标注文字较模糊，本地无法可靠映射明确参数，请改写更具体要求或手动调参 / Notes too ambiguous for automatic mapping');
    } else if (understoodAdjust < adjustNotesCount) {
      conf = 0.54;
      reasons.push(`有 ${adjustNotesCount - understoodAdjust} 条要求未被可靠理解，已暂停自动应用 / Some notes were not reliably understood`);
    } else if (visionConf !== null) {
      conf = Math.min(conf, visionConf);
    }

    if (conflicts.length) {
      conf = Math.min(conf, 0.32);
      suggestedParams = {};
      reasons.push(...conflicts);
    }
    if (roiStats.coveragePct < 0.1) {
      conf = Math.min(conf, 0.28);
      reasons.push('选区面积过小，请检查或修正蒙版 / Region mask area too small');
    }
    if (obj.clickMask && obj.clickMask.confidence < ASSIST_CONFIDENCE_THRESHOLD) {
      conf = Math.min(conf, obj.clickMask.confidence);
      reasons.push(`该对象点选蒙版置信度偏低 (${Math.round(obj.clickMask.confidence * 100)}%)，请先用画笔修正蒙版 / Low click-mask confidence`);
    }

    const confidence = Math.round(Math.max(0.05, Math.min(0.98, conf)) * 1000) / 1000;
    const lowConfidence = confidence < ASSIST_CONFIDENCE_THRESHOLD || conflicts.length > 0;
    const hasSuggested = Object.keys(suggestedParams).length > 0;
    const autoApply = !lowConfidence && hasSuggested;

    if (!reasons.length && autoApply) {
      reasons.push(`已按 ${understoodAdjust} 条标注与区域影调统计生成局部建议（可微调与撤回）`);
    }

    results.push({
      id: obj.id,
      name: obj.name,
      action: autoApply ? 'apply' : 'review',
      confidence,
      lowConfidence,
      autoApply,
      conflict: conflicts.length > 0,
      conflicts,
      reasons,
      trace,
      roiStats,
      ...(foregroundOverlap !== null && { foregroundOverlap }),
      suggestedParams
    });
  }

  return {
    ...(options.requestContext !== undefined && { requestContext: options.requestContext }),
    ...(options.baseSha256 !== undefined && { baseSha256: options.baseSha256 }),
    ...(options.snapshot !== undefined && { snapshot: options.snapshot }),
    engine,
    modelStatus: { ...modelStatus, subjectPriorUsed },
    ...(visionNotice && { notice: visionNotice }),
    threshold: ASSIST_CONFIDENCE_THRESHOLD,
    objects: results,
    summary: {
      total: results.length,
      autoApplicable: results.filter(r => r.autoApply).length,
      needsReview: results.filter(r => r.lowConfidence || r.conflict).length,
      locked: results.filter(r => r.action === 'lock').length,
      checkOnly: results.filter(r => r.action === 'check').length
    }
  };
}
