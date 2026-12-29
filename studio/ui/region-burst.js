// Shared by browser preview and Node worker — ZERO Node-only imports.
// v2.8 Privacy-safe semantic region templates, burst matching safety gates,
// representative frame selection, honest batch summaries, and frame region mapping.
import { limits } from './color.js';
import {
  LOCAL_TONE_KEYS,
  REGION_NOTE_TYPES,
  normalizeRegionDetail,
  normalizeRegionList,
  sparseLocalParams,
  isLockedObject,
  hasPreserveNote,
  hasCheckNote,
  hasAdjustNote
} from './regions.js';

export const REGION_TEMPLATE_SCHEMA = 'shibaraw-region-template/1';
export const REGION_BURST_BATCH_SCHEMA = 'shibaraw-region-burst/1';
export const BURST_STATUSES = Object.freeze(['matched', 'review', 'unmatched']);
export const MAX_TEMPLATE_OBJECTS = 12;
export const MAX_TEMPLATE_COUNT = 20;
export const MAX_BURST_FRAMES = 60;
export const MAX_BURST_BATCHES = 10;

const TEMPLATE_ROLES = new Set(['subject', 'sky', 'background', 'lock']);
const LOCAL_KEY_SET = new Set(LOCAL_TONE_KEYS);
const NOTE_TYPE_SET = new Set(REGION_NOTE_TYPES);
const FORBIDDEN_KEYS = new Set([
  'sourcePath', 'path', 'file', 'binding', 'baseSha256',
  'photographer', 'projectId', 'frameId',
  'polygons', 'clickMask', 'strokes', 'flatSample', 'detailSample',
  'draftRev', 'previous', 'generativeFill', 'generative'
]);
const ROOT_KEYS = new Set([
  'schema', 'templateVersion', 'id', 'name', 'genre',
  'includeNoteText', 'sceneSignature', 'objects', 'createdAt', 'updatedAt'
]);
const OBJECT_KEYS = new Set([
  'id', 'name', 'role', 'noteKinds', 'notes', 'allowedParams',
  'paramBounds', 'detailTemplate', 'feather', 'locked',
  'preserve', 'checkOnly', 'signature'
]);
const DETAIL_TEMPLATE_KEYS = new Set([
  'mode', 'denoiseMix', 'textureProtect', 'edgeLift', 'overlapPolicy', 'overlapOrder'
]);
const SIGNATURE_KEYS = new Set([
  'opp', 'spread', 'areaRatio', 'aspect', 'edgeDensity',
  'contrast', 'isBackground', 'relativeTo', 'relDx', 'relDy', 'relScale'
]);
const SCENE_SIG_KEYS = new Set(['lumaMean', 'lumaStd', 'chromaMean', 'hueHist']);
const NOTE_KEYS = new Set(['type', 'text']);

const plainObject = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

const cleanText = (v, max) => (typeof v === 'string'
  ? v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, max)
  : '');

function sanitizeBoundedText(text, max = 160) {
  let s = cleanText(text, 500);
  if (!s) return '';
  s = s.replace(/\bfile:\/\/\S+/gi, '[redacted]');
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|*?]+/g, '[redacted]');
  s = s.replace(/\\\\[^\s"'<>|*?]+/g, '[redacted]');
  s = s.replace(/(^|\s)\.\.?[\\/][^\s"'<>|*?]+/g, '$1[redacted]');
  s = s.replace(/(^|\s)\/(?:Users|home|var|tmp|mnt|media|Volumes|etc|opt|srv|root|private|data|srv)\/[^\s"'<>]+/gi, '$1[redacted]');
  s = s.replace(/\b[a-f0-9]{64}\b/gi, '[redacted]');
  return cleanText(s, max);
}

function strictFiniteNum(val, label) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw Error(`${label} 必须为有限数值 / must be a finite number`);
  }
  return val;
}

const roundTo = (val, digits) => {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
};

const clampNum = (val, lo, hi) => Math.max(lo, Math.min(hi, val));

function assertNoForbiddenKeys(obj, context) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw Error(`区域模板禁止包含字段 (${context}.${key}) / Forbidden key in region template: ${context}.${key}`);
    }
  }
}

function assertAllowedKeys(obj, allowed, context) {
  assertNoForbiddenKeys(obj, context);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw Error(`区域模板包含未知字段 (${context}.${key}) / Unknown key in region template: ${context}.${key}`);
    }
  }
}

function inferRole(name, locked) {
  if (locked) return 'lock';
  if (/\bsky\b|天空|云层|蓝天|阴天/i.test(name)) return 'sky';
  if (/\b(?:background|bg|backdrop)\b|背景|环境/i.test(name)) return 'background';
  return 'subject';
}

function normalizeTemplateId(rawId, fallback = 'tpl-region') {
  const cleaned = cleanText(rawId ?? '', 80);
  if (!cleaned) return fallback;
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(cleaned)) {
    throw Error('区域模板编号格式无效 / Invalid region template id');
  }
  return cleaned;
}

function normalizeGenre(rawGenre) {
  const g = cleanText(rawGenre ?? 'general', 40) || 'general';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(g)) throw Error('题材标签格式无效 / Invalid template genre');
  return g;
}

function normalizeSceneSignature(raw) {
  if (raw == null) return null;
  if (!plainObject(raw)) throw Error('场景特征签名无效 / Invalid sceneSignature');
  assertAllowedKeys(raw, SCENE_SIG_KEYS, 'sceneSignature');
  const lumaMean = strictFiniteNum(raw.lumaMean, 'sceneSignature.lumaMean');
  const lumaStd = strictFiniteNum(raw.lumaStd, 'sceneSignature.lumaStd');
  const chromaMean = strictFiniteNum(raw.chromaMean, 'sceneSignature.chromaMean');
  if (lumaMean < 0 || lumaMean > 100) {
    throw Error('sceneSignature.lumaMean 无效');
  }
  if (lumaStd < 0 || lumaStd > 100) {
    throw Error('sceneSignature.lumaStd 无效');
  }
  if (chromaMean < 0 || chromaMean > 150) {
    throw Error('sceneSignature.chromaMean 无效');
  }
  if (!Array.isArray(raw.hueHist) || raw.hueHist.length !== 8) {
    throw Error('sceneSignature.hueHist 必须为 8 维数组');
  }
  const hueHist = raw.hueHist.map(v => {
    const n = strictFiniteNum(v, 'sceneSignature.hueHist');
    if (n < 0 || n > 1) throw Error('sceneSignature.hueHist 数值无效');
    return roundTo(n, 4);
  });
  return {
    lumaMean: roundTo(lumaMean, 2),
    lumaStd: roundTo(lumaStd, 2),
    chromaMean: roundTo(chromaMean, 2),
    hueHist
  };
}

function normalizeObjectSignature(raw) {
  if (raw == null) return null;
  if (!plainObject(raw)) throw Error('对象特征签名无效 / Invalid object signature');
  assertNoForbiddenKeys(raw, 'signature');
  if (!Array.isArray(raw.opp) || raw.opp.length !== 3) throw Error('signature.opp 必须为 3 维数值数组');
  const opp = raw.opp.map((v, idx) => {
    const n = strictFiniteNum(v, 'signature.opp');
    const [lo, hi] = idx === 0 ? [-5, 105] : [-120, 120];
    if (n < lo || n > hi) throw Error('signature.opp 数值超出范围');
    return roundTo(n, 2);
  });
  const spread = strictFiniteNum(raw.spread, 'signature.spread');
  const areaRatio = strictFiniteNum(raw.areaRatio, 'signature.areaRatio');
  const aspect = strictFiniteNum(raw.aspect, 'signature.aspect');
  const edgeDensity = raw.edgeDensity === undefined ? 0 : strictFiniteNum(raw.edgeDensity, 'signature.edgeDensity');
  const contrast = raw.contrast === undefined ? 0 : strictFiniteNum(raw.contrast, 'signature.contrast');
  if (spread < 0 || spread > 120) throw Error('signature.spread 无效');
  if (areaRatio < 0 || areaRatio > 1) throw Error('signature.areaRatio 无效');
  if (aspect < 0.01 || aspect > 100) throw Error('signature.aspect 无效');
  if (edgeDensity < 0 || edgeDensity > 200) throw Error('signature.edgeDensity 无效');
  if (contrast < 0 || contrast > 100) throw Error('signature.contrast 无效');

  const isBackground = Boolean(raw.isBackground);
  let relativeTo = null;
  let relDx = 0;
  let relDy = 0;
  let relScale = 1;
  if (raw.relativeTo != null) {
    const rid = Number(raw.relativeTo);
    if (!Number.isInteger(rid) || rid < 1 || rid > 9999) throw Error('signature.relativeTo 无效');
    relativeTo = rid;
    const dx = Number(raw.relDx ?? 0);
    const dy = Number(raw.relDy ?? 0);
    const sc = Number(raw.relScale ?? 1);
    if (!Number.isFinite(dx) || dx < -1 || dx > 1) throw Error('signature.relDx 无效');
    if (!Number.isFinite(dy) || dy < -1 || dy > 1) throw Error('signature.relDy 无效');
    if (!Number.isFinite(sc) || sc < 0 || sc > 10) throw Error('signature.relScale 无效');
    relDx = roundTo(dx, 5);
    relDy = roundTo(dy, 5);
    relScale = roundTo(sc, 5);
  }
  return {
    opp,
    spread: roundTo(spread, 2),
    areaRatio: roundTo(areaRatio, 5),
    aspect: roundTo(aspect, 3),
    edgeDensity: roundTo(edgeDensity, 2),
    contrast: roundTo(contrast, 2),
    isBackground,
    relativeTo,
    relDx,
    relDy,
    relScale
  };
}

function stripAndValidateSignature(raw) {
  if (raw == null) return null;
  if (!plainObject(raw)) return null;
  const pick = {};
  for (const key of SIGNATURE_KEYS) {
    if (Object.hasOwn(raw, key)) pick[key] = raw[key];
  }
  return normalizeObjectSignature(pick);
}

function normalizeDetailTemplate(raw, locked, context) {
  if (raw == null) return null;
  if (!plainObject(raw)) throw Error(`局部细节模板无效 / Invalid detailTemplate (${context})`);
  assertAllowedKeys(raw, DETAIL_TEMPLATE_KEYS, `${context}.detailTemplate`);
  const d = normalizeRegionDetail(raw);
  const dt = {
    mode: d.mode,
    denoiseMix: d.denoiseMix,
    textureProtect: d.textureProtect,
    edgeLift: d.edgeLift,
    overlapPolicy: d.overlapPolicy,
    overlapOrder: d.overlapOrder
  };
  if (locked && (dt.mode !== 'off' || dt.denoiseMix > 0 || dt.edgeLift > 0)) {
    throw Error('锁定对象不允许启用局部细节模板 / Locked object cannot have active detailTemplate');
  }
  return dt;
}

function buildDefaultParamBounds(allowedParams) {
  const bounds = {};
  for (const [key, val] of Object.entries(allowedParams)) {
    const [absLo, absHi] = limits(key);
    if (key === 'shadowHue' || key === 'highlightHue') {
      bounds[key] = [0, 360];
      continue;
    }
    const safeLo = Math.abs(val) <= 100 ? Math.max(absLo, -100) : absLo;
    const safeHi = Math.abs(val) <= 100 ? Math.min(absHi, 100) : absHi;
    bounds[key] = [
      Math.max(safeLo, Math.min(0, val) - 25),
      Math.min(safeHi, Math.max(0, val) + 25)
    ];
  }
  return bounds;
}

function normalizeParamBounds(rawBounds, allowedParams, locked, context) {
  if (rawBounds == null) {
    if (locked) return {};
    return buildDefaultParamBounds(allowedParams);
  }
  if (!plainObject(rawBounds)) throw Error(`paramBounds 无效 (${context})`);
  assertNoForbiddenKeys(rawBounds, `${context}.paramBounds`);
  const keys = Object.keys(rawBounds);
  if (locked && keys.length > 0) {
    throw Error('锁定对象的 paramBounds 必须为空 / Locked object paramBounds must be empty');
  }
  const out = {};
  for (const key of keys) {
    if (!LOCAL_KEY_SET.has(key)) throw Error(`未知调色参数边界 (${context}.paramBounds.${key})`);
    if (!Object.hasOwn(allowedParams, key)) {
      throw Error(`paramBounds 包含未允许的参数 (${context}.paramBounds.${key})`);
    }
    const pair = rawBounds[key];
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw Error(`paramBounds.${key} 必须为 [min, max]`);
    }
    const lo = pair[0], hi = pair[1];
    const [absLo, absHi] = limits(key);
    if (typeof lo !== 'number' || typeof hi !== 'number' ||
        !Number.isInteger(lo) || !Number.isInteger(hi) ||
        lo < absLo || hi > absHi || lo > hi) {
      throw Error(`paramBounds.${key} 超出安全范围`);
    }
    const val = allowedParams[key];
    if (val < lo || val > hi) {
      throw Error(`allowedParams.${key} 超出 paramBounds 范围`);
    }
    out[key] = [lo, hi];
  }
  for (const key of Object.keys(allowedParams)) {
    if (!Object.hasOwn(out, key)) {
      out[key] = buildDefaultParamBounds({ [key]: allowedParams[key] })[key];
    }
  }
  return out;
}

function indexSignatures(signatures) {
  const byId = new Map();
  let scene = null;
  if (!signatures) return { byId, scene };
  if (signatures instanceof Map) {
    for (const [k, v] of signatures.entries()) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0) byId.set(id, v);
    }
    return { byId, scene };
  }
  if (Array.isArray(signatures)) {
    for (const item of signatures) {
      if (plainObject(item) && Number.isInteger(Number(item.id)) && Number(item.id) > 0) {
        byId.set(Number(item.id), item);
      }
    }
    return { byId, scene };
  }
  if (plainObject(signatures)) {
    if (plainObject(signatures.scene)) scene = signatures.scene;
    if (plainObject(signatures.objects)) {
      for (const [k, v] of Object.entries(signatures.objects)) {
        const id = Number(k);
        if (Number.isInteger(id) && id > 0) byId.set(id, v);
      }
    } else if (Array.isArray(signatures.objects)) {
      for (const item of signatures.objects) {
        if (plainObject(item) && Number.isInteger(Number(item.id)) && Number(item.id) > 0) {
          byId.set(Number(item.id), item);
        }
      }
    }
    for (const [k, v] of Object.entries(signatures)) {
      if (k === 'scene' || k === 'objects' || k === 'width' || k === 'height') continue;
      const id = Number(k);
      if (Number.isInteger(id) && id > 0) byId.set(id, v);
    }
  }
  return { byId, scene };
}

function normalizeIso(raw) {
  if (raw === undefined) return new Date().toISOString();
  const s = cleanText(raw, 40);
  if (!s || Number.isNaN(Date.parse(s))) throw Error('模板时间戳无效 / Invalid template timestamp');
  return new Date(Date.parse(s)).toISOString();
}

export function createRegionTemplate({
  id,
  name,
  objects,
  signatures = null,
  genre = 'general',
  includeNoteText = false
} = {}) {
  if (!Array.isArray(objects) || !objects.length) {
    throw Error('创建区域模板需要至少一个已确认对象 / At least one region object is required');
  }
  const normalized = normalizeRegionList(objects).filter(o => o.enabled !== false);
  if (!normalized.length) {
    throw Error('没有已启用的对象可用于创建模板 / No enabled region objects for template');
  }
  if (normalized.length > MAX_TEMPLATE_OBJECTS) {
    throw Error(`每个模板最多支持 ${MAX_TEMPLATE_OBJECTS} 个对象 / Max ${MAX_TEMPLATE_OBJECTS} template objects`);
  }

  const { byId, scene } = indexSignatures(signatures);
  const sceneSignature = scene ? normalizeSceneSignature({
    lumaMean: scene.lumaMean,
    lumaStd: scene.lumaStd,
    chromaMean: scene.chromaMean,
    hueHist: scene.hueHist
  }) : null;

  const keepText = includeNoteText === true;
  const templateObjects = normalized.map(obj => {
    const locked = isLockedObject(obj);
    const preserve = hasPreserveNote(obj);
    const checkOnly = hasCheckNote(obj) && !hasAdjustNote(obj) && !preserve && !locked;
    const safeName = sanitizeBoundedText(obj.name, 48) || `对象 ${obj.id}`;
    const role = inferRole(safeName, locked);
    const noteKinds = [...new Set(obj.notes.map(n => n.type))];
    const notes = keepText
      ? obj.notes.map(n => ({ type: n.type, text: sanitizeBoundedText(n.text, 160) }))
      : noteKinds.map(type => ({ type, text: '' }));
    const allowedParams = locked ? {} : sparseLocalParams(obj.params || {});
    const paramBounds = locked ? {} : buildDefaultParamBounds(allowedParams);
    let detailTemplate = null;
    if (!locked && obj.detail) {
      const d = normalizeRegionDetail(obj.detail);
      detailTemplate = {
        mode: d.mode,
        denoiseMix: d.denoiseMix,
        textureProtect: d.textureProtect,
        edgeLift: d.edgeLift,
        overlapPolicy: d.overlapPolicy,
        overlapOrder: d.overlapOrder
      };
    }
    const signature = stripAndValidateSignature(byId.get(obj.id));
    return {
      id: obj.id,
      name: safeName,
      role,
      noteKinds,
      notes,
      allowedParams,
      paramBounds,
      detailTemplate,
      feather: obj.feather,
      locked,
      preserve,
      checkOnly,
      ...(signature && { signature })
    };
  });

  return normalizeRegionTemplate({
    schema: REGION_TEMPLATE_SCHEMA,
    templateVersion: 1,
    id: normalizeTemplateId(id, 'tpl-region'),
    name: sanitizeBoundedText(name, 48) || '区域模板',
    genre: normalizeGenre(genre),
    includeNoteText: keepText,
    ...(sceneSignature && { sceneSignature }),
    objects: templateObjects,
    createdAt: new Date().toISOString()
  });
}

export function normalizeRegionTemplate(raw) {
  if (!plainObject(raw)) throw Error('区域模板格式无效 / Invalid region template');
  assertAllowedKeys(raw, ROOT_KEYS, 'template');
  if (raw.schema !== REGION_TEMPLATE_SCHEMA) {
    throw Error('不支持的区域模板版本 / Unsupported region template schema');
  }
  const templateVersion = raw.templateVersion === undefined ? 1 : raw.templateVersion;
  if (!Number.isSafeInteger(templateVersion) || templateVersion < 1) {
    throw Error('模板版本号无效 / Invalid templateVersion');
  }
  const id = normalizeTemplateId(raw.id);
  const name = sanitizeBoundedText(raw.name, 48) || '区域模板';
  const genre = normalizeGenre(raw.genre);
  const includeNoteText = raw.includeNoteText === true;
  const sceneSignature = normalizeSceneSignature(raw.sceneSignature);

  if (!Array.isArray(raw.objects) || !raw.objects.length || raw.objects.length > MAX_TEMPLATE_OBJECTS) {
    throw Error(`模板对象数量无效 (1–${MAX_TEMPLATE_OBJECTS}) / Invalid template object count`);
  }

  const seenIds = new Set();
  const objects = raw.objects.map((entry, idx) => {
    const ctx = `objects[${idx}]`;
    if (!plainObject(entry)) throw Error(`模板对象格式无效 (${ctx})`);
    assertAllowedKeys(entry, OBJECT_KEYS, ctx);
    const objId = Number(entry.id);
    if (!Number.isInteger(objId) || objId < 1 || objId > 9999) {
      throw Error(`模板对象编号无效 (${ctx}.id)`);
    }
    if (seenIds.has(objId)) throw Error(`模板对象编号重复 (${objId}) / Duplicate template object id`);
    seenIds.add(objId);

    const objName = sanitizeBoundedText(entry.name, 48) || `对象 ${objId}`;
    const rawNotes = entry.notes;
    const rawKinds = entry.noteKinds;
    let noteKinds;
    let notes;
    if (rawKinds !== undefined) {
      if (!Array.isArray(rawKinds) || !rawKinds.length || rawKinds.length > NOTE_TYPE_SET.size) {
        throw Error(`模板 noteKinds 无效 (${ctx})`);
      }
      noteKinds = [...new Set(rawKinds.map(k => {
        if (!NOTE_TYPE_SET.has(k)) throw Error(`未知 noteKind (${k})`);
        return k;
      }))];
    }
    if (rawNotes !== undefined) {
      if (!Array.isArray(rawNotes) || !rawNotes.length || rawNotes.length > 10) {
        throw Error(`模板 notes 无效 (${ctx})`);
      }
      notes = rawNotes.map((n, ni) => {
        if (!plainObject(n)) throw Error(`模板 note 无效 (${ctx}.notes[${ni}])`);
        assertAllowedKeys(n, NOTE_KEYS, `${ctx}.notes[${ni}]`);
        if (!NOTE_TYPE_SET.has(n.type)) throw Error(`未知要求类型 (${n.type})`);
        return {
          type: n.type,
          text: includeNoteText ? sanitizeBoundedText(n.text ?? '', 160) : ''
        };
      });
      if (!noteKinds) noteKinds = [...new Set(notes.map(n => n.type))];
    } else if (noteKinds) {
      notes = noteKinds.map(type => ({ type, text: '' }));
    } else {
      noteKinds = ['adjust'];
      notes = [{ type: 'adjust', text: '' }];
    }

    const locked = Boolean(entry.locked || noteKinds.includes('lock'));
    if (locked && !noteKinds.includes('lock')) noteKinds.push('lock');
    const preserve = Boolean(entry.preserve ?? noteKinds.includes('preserve'));
    const checkOnly = Boolean(
      entry.checkOnly ??
      (noteKinds.includes('check') && !noteKinds.includes('adjust') && !preserve && !locked)
    );

    const role = entry.role === undefined ? inferRole(objName, locked) : entry.role;
    if (!TEMPLATE_ROLES.has(role)) throw Error(`未知模板对象角色 (${ctx}.role)`);
    if (locked && role !== 'lock') throw Error(`锁定对象角色必须为 lock (${ctx})`);

    const allowedParams = sparseLocalParams(entry.allowedParams ?? {});
    if (locked && Object.keys(allowedParams).length > 0) {
      throw Error('锁定对象的 allowedParams 必须为空 / Locked object cannot have allowedParams');
    }
    const paramBounds = normalizeParamBounds(entry.paramBounds, allowedParams, locked, ctx);
    const detailTemplate = normalizeDetailTemplate(entry.detailTemplate, locked, ctx);

    const feather = entry.feather === undefined ? 8 : Number(entry.feather);
    if (!Number.isInteger(feather) || feather < 0 || feather > 40) {
      throw Error(`模板羽化值无效 (${ctx}.feather)`);
    }

    const signature = entry.signature !== undefined ? normalizeObjectSignature(entry.signature) : null;
    if (signature) assertAllowedKeys(entry.signature, SIGNATURE_KEYS, `${ctx}.signature`);

    return {
      id: objId,
      name: objName,
      role,
      noteKinds,
      notes,
      allowedParams,
      paramBounds,
      detailTemplate,
      feather,
      locked,
      preserve,
      checkOnly,
      ...(signature && { signature })
    };
  });

  const createdAt = normalizeIso(raw.createdAt);
  const updatedAt = raw.updatedAt !== undefined ? normalizeIso(raw.updatedAt) : undefined;

  return {
    schema: REGION_TEMPLATE_SCHEMA,
    templateVersion,
    id,
    name,
    genre,
    includeNoteText,
    ...(sceneSignature && { sceneSignature }),
    objects,
    createdAt,
    ...(updatedAt && { updatedAt })
  };
}

function spreadPick(items, n) {
  if (n <= 0 || !items.length) return [];
  if (items.length <= n) return items.slice();
  if (n === 1) return [items[0]];
  const out = [];
  const used = new Set();
  for (let i = 0; i < n; i++) {
    const idx = Math.round((i * (items.length - 1)) / (n - 1));
    if (!used.has(idx)) {
      used.add(idx);
      out.push(items[idx]);
    }
  }
  return out;
}

export function pickRepresentativeFrames(frames, count = 3) {
  const target = Math.max(0, Math.floor(Number(count) || 0));
  if (!Array.isArray(frames) || !frames.length || target === 0) return [];

  const unique = [];
  const seen = new Set();
  frames.forEach((entry, index) => {
    const rawId = entry?.frameId ?? entry?.id;
    if (rawId === undefined || rawId === null || rawId === '') return;
    if (seen.has(rawId)) return;
    seen.add(rawId);
    unique.push({ id: rawId, index, entry });
  });
  if (!unique.length) return [];

  const matched = unique.filter(x => x.entry?.status === 'matched' && !x.entry?.userSkipped);
  const review = unique.filter(x => x.entry?.status === 'review' && !x.entry?.userSkipped);
  const fallback = unique.filter(x =>
    !(x.entry?.status === 'matched' && !x.entry?.userSkipped) &&
    !(x.entry?.status === 'review' && !x.entry?.userSkipped)
  );

  const chosen = [];
  for (const tier of [matched, review, fallback]) {
    const remaining = target - chosen.length;
    if (remaining <= 0) break;
    chosen.push(...spreadPick(tier, remaining));
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map(x => x.id);
}

export function canApplyFrameAuto(entry) {
  return Boolean(
    entry &&
    entry.status === 'matched' &&
    !entry.userSkipped &&
    !entry.flags?.lockLost &&
    !entry.flags?.ambiguous &&
    !entry.flags?.occluded &&
    !entry.flags?.subjectMissing &&
    !entry.flags?.sceneMismatch
  );
}

export function computeBurstSummary(batch) {
  const frames = Array.isArray(batch?.frames) ? batch.frames : [];
  const total = frames.length;
  let matched = 0;
  let review = 0;
  let unmatched = 0;
  let skipped = 0;
  let applied = 0;
  let failed = 0;
  let corrected = 0;
  let msSum = 0;
  let msCount = 0;

  for (const f of frames) {
    const isSkipped = Boolean(f?.userSkipped);
    const isFailed = Boolean(f?.applyError || f?.failed);
    if (isSkipped) skipped++;
    if (isFailed) failed++;

    if (!isSkipped && !isFailed) {
      if (f?.status === 'matched') matched++;
      else if (f?.status === 'review') review++;
      else unmatched++;
    } else if (!isSkipped && f?.status === 'unmatched') {
      unmatched++;
    }

    if (!isSkipped && !isFailed && f?.status !== 'unmatched' && f?.applied === true) {
      applied++;
    }
    if (f?.corrected === true || f?.userCorrected === true) {
      corrected++;
    }
    if (typeof f?.elapsedMs === 'number' && Number.isFinite(f.elapsedMs) && f.elapsedMs >= 0) {
      msSum += f.elapsedMs;
      msCount++;
    }
  }

  return {
    total,
    matched,
    review,
    unmatched,
    skipped,
    applied,
    failed,
    corrected,
    avgFrameMs: msCount ? roundTo(msSum / msCount, 1) : 0,
    matchRate: total ? roundTo((matched / total) * 100, 1) : 0
  };
}

function hasValidGeometry(loc) {
  if (!loc || typeof loc !== 'object') return false;
  if (Array.isArray(loc.polygons) && loc.polygons.length > 0) return true;
  if (loc.clickMask && typeof loc.clickMask === 'object') return true;
  if (Array.isArray(loc.strokes) && loc.strokes.some(s => s?.op === 'add')) return true;
  return false;
}

export function buildBurstFrameRegions(template, localizedObjects) {
  const tmpl = normalizeRegionTemplate(template);
  const byId = new Map();
  if (Array.isArray(localizedObjects)) {
    for (const loc of localizedObjects) {
      const id = Number(loc?.id);
      if (Number.isInteger(id) && id > 0) byId.set(id, loc);
    }
  }

  const missingLockIds = [];
  for (const tObj of tmpl.objects) {
    if (!tObj.locked) continue;
    const loc = byId.get(tObj.id);
    if (!hasValidGeometry(loc)) missingLockIds.push(tObj.id);
  }
  if (missingLockIds.length > 0) {
    return { ok: false, lockLost: true, missingIds: missingLockIds, regions: [] };
  }

  const missingIds = [];
  const rawRegions = [];
  for (const tObj of tmpl.objects) {
    const loc = byId.get(tObj.id);
    if (!hasValidGeometry(loc)) {
      missingIds.push(tObj.id);
      continue;
    }
    const notes = tObj.notes?.length
      ? tObj.notes.map(n => ({ type: n.type, text: n.text }))
      : tObj.noteKinds.map(type => ({ type, text: '' }));
    if (tObj.locked && !notes.some(n => n.type === 'lock')) {
      notes.push({ type: 'lock', text: '' });
    }
    const detail = tObj.locked
      ? {
          mode: 'off',
          denoiseMix: 0,
          textureProtect: 60,
          edgeLift: 0,
          overlapPolicy: 'priority',
          overlapOrder: 0,
          flatSample: null,
          detailSample: null
        }
      : (tObj.detailTemplate
          ? {
              mode: tObj.detailTemplate.mode,
              denoiseMix: tObj.detailTemplate.denoiseMix,
              textureProtect: tObj.detailTemplate.textureProtect,
              edgeLift: tObj.detailTemplate.edgeLift,
              overlapPolicy: tObj.detailTemplate.overlapPolicy,
              overlapOrder: tObj.detailTemplate.overlapOrder,
              flatSample: null,
              detailSample: null
            }
          : undefined);

    rawRegions.push({
      id: tObj.id,
      name: tObj.name,
      polygons: Array.isArray(loc.polygons) ? loc.polygons : [],
      ...(Array.isArray(loc.strokes) && loc.strokes.length ? { strokes: loc.strokes } : {}),
      ...(loc.clickMask ? { clickMask: loc.clickMask } : {}),
      ...(detail && { detail }),
      notes,
      params: tObj.locked ? {} : { ...tObj.allowedParams },
      feather: tObj.feather,
      enabled: true
    });
  }

  const regions = normalizeRegionList(rawRegions);
  return {
    ok: missingIds.length === 0,
    lockLost: false,
    missingIds,
    regions
  };
}
