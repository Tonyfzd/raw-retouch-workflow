// Shared by the browser preview (RGBA8) and the full-resolution worker (RGB16).
// Handles multi-object region validation, JSON import/export, mask rasterization,
// strict lock-region protection, detail preservation guards, and local compositing.
import { settings, transform, hasTone, limits } from './color.js';

export const REGION_SCHEMA = 'shibaraw-region-notes/1';
export const REGION_DEMO_SCHEMA = 'shibaraw-region-notes-demo/1';
export const REGION_DRAFT_SCHEMA = 'shibaraw-region-draft/1';
export const REGION_NOTE_TYPES = ['adjust', 'preserve', 'lock', 'check'];
export const DETAIL_MODES = ['off', 'light', 'standard', 'custom'];
export const OVERLAP_POLICIES = ['priority', 'blend'];
export const DETAIL_PRESETS = Object.freeze({
  off: Object.freeze({ mode: 'off', denoiseMix: 0, textureProtect: 60, edgeLift: 0 }),
  light: Object.freeze({ mode: 'light', denoiseMix: 35, textureProtect: 75, edgeLift: 0 }),
  standard: Object.freeze({ mode: 'standard', denoiseMix: 65, textureProtect: 55, edgeLift: 0 })
});
export const MAX_REGION_OBJECTS = 12;
export const MAX_POLYGONS_PER_OBJECT = 12;
export const MAX_POLYGON_POINTS = 256;
export const MAX_STROKES_PER_OBJECT = 32;
export const MAX_NOTES_PER_OBJECT = 10;
export const MAX_CLICK_MASK_DIM = 256;
export const MAX_CLICK_MASK_PIXELS = 65536;

export const LOCAL_TONE_KEYS = [
  'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
  'temperature', 'tint', 'vibrance', 'saturation', 'mono',
  'curveHighlights', 'curveLights', 'curveDarks', 'curveShadows', 'fade',
  'shadowHue', 'shadowSat', 'highlightHue', 'highlightSat', 'colorBalance',
  'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta',
  'hueRed', 'hueOrange', 'hueYellow', 'hueGreen', 'hueCyan', 'hueBlue', 'huePurple', 'hueMagenta',
  'lumRed', 'lumOrange', 'lumYellow', 'lumGreen', 'lumCyan', 'lumBlue', 'lumPurple', 'lumMagenta'
];
const GEOM_KEYS = new Set(['straighten', 'cropAspect', 'cropZoom', 'cropX', 'cropY']);

const PRESERVE_CAPS = {
  exposure: [-70, 70],
  contrast: [-40, 40],
  highlights: [-65, 40],
  shadows: [-40, 65],
  whites: [-40, 40],
  blacks: [-40, 40],
  vibrance: [-50, 50],
  saturation: [-50, 45],
  temperature: [-45, 45],
  tint: [-35, 35],
  fade: [0, 30]
};

const cleanText = (v, max) => (typeof v === 'string'
  ? v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, max)
  : '');

export function encodeMaskBytes(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function decodeMaskBytes(b64, expectedLen) {
  if (typeof b64 !== 'string' || !b64.length || b64.length > 100_000) throw Error('Invalid click mask encoding');
  let out;
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    out = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else {
    const bin = atob(b64);
    out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  }
  if (expectedLen !== undefined && out.length !== expectedLen) throw Error('Click mask size mismatch');
  return out;
}

export function sparseLocalParams(input = {}) {
  if (!input || Array.isArray(input) || typeof input !== 'object') throw Error('局部调色参数无效 / Invalid region params');
  for (const [k, v] of Object.entries(input)) {
    if (GEOM_KEYS.has(k) && v) throw Error('局部对象不支持裁切或拉直 / Local regions cannot crop or straighten');
  }
  const full = settings(input);
  const sparse = {};
  for (const k of LOCAL_TONE_KEYS) {
    if (full[k]) sparse[k] = full[k];
  }
  return sparse;
}

function normalizePolygon(poly) {
  if (!Array.isArray(poly) || poly.length < 3 || poly.length > MAX_POLYGON_POINTS) {
    throw Error('选区多边形顶点数无效 / Invalid region polygon');
  }
  return poly.map(pt => {
    if (!Array.isArray(pt) || pt.length !== 2) throw Error('选区坐标无效 / Invalid polygon point');
    const u = Number(pt[0]), v = Number(pt[1]);
    if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) {
      throw Error('选区坐标超出 [0, 1] 范围 / Polygon coordinate out of bounds');
    }
    return [Number(u.toFixed(6)), Number(v.toFixed(6))];
  });
}

function normalizeStroke(st) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) throw Error('蒙版修正笔触无效 / Invalid mask stroke');
  const op = st.op === undefined ? 'add' : st.op;
  if (op !== 'add' && op !== 'subtract') throw Error('无效笔触类型 / Invalid stroke op');
  if (!Array.isArray(st.center) || st.center.length !== 2) throw Error('笔触中心无效 / Invalid stroke center');
  const u = Number(st.center[0]), v = Number(st.center[1]), r = Number(st.radius);
  if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) {
    throw Error('笔触坐标超出范围 / Stroke center out of bounds');
  }
  if (!Number.isFinite(r) || r < 0.008 || r > 0.35) throw Error('笔触半径超出范围 / Stroke radius out of bounds');
  return { center: [Number(u.toFixed(6)), Number(v.toFixed(6))], radius: Number(r.toFixed(5)), op };
}

function normalizeClickMask(cm) {
  if (cm == null) return null;
  if (typeof cm !== 'object' || Array.isArray(cm)) throw Error('点选蒙版无效 / Invalid click mask');
  const width = Number(cm.width), height = Number(cm.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 8 || height < 8 || width > MAX_CLICK_MASK_DIM || height > MAX_CLICK_MASK_DIM ||
      width * height > MAX_CLICK_MASK_PIXELS) {
    throw Error('点选蒙版尺寸无效 / Invalid click mask dimensions');
  }
  decodeMaskBytes(cm.bytesB64, width * height);
  if (!Array.isArray(cm.seed) || cm.seed.length !== 2) throw Error('点选坐标无效 / Invalid click seed');
  const su = Number(cm.seed[0]), sv = Number(cm.seed[1]);
  if (!Number.isFinite(su) || !Number.isFinite(sv) || su < 0 || su > 1 || sv < 0 || sv > 1) {
    throw Error('点选坐标超出范围 / Click seed out of bounds');
  }
  const source = cm.source === 'click-u2net' ? 'click-u2net' : cm.source === 'click-local' ? 'click-local' : null;
  if (!source) throw Error('点选蒙版来源无效 / Invalid click mask source');
  const confidence = Number(cm.confidence);
  const coverage = Number(cm.coverage);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw Error('点选置信度无效');
  if (!Number.isFinite(coverage) || coverage < 0 || coverage > 100) throw Error('点选覆盖率无效');
  return {
    width,
    height,
    bytesB64: cm.bytesB64,
    seed: [Number(su.toFixed(6)), Number(sv.toFixed(6))],
    source,
    confidence: Math.round(confidence * 1000) / 1000,
    coverage: Math.round(coverage * 10) / 10
  };
}

function normalizeSamplePoint(pt, label) {
  if (pt == null) return null;
  if (!Array.isArray(pt) || pt.length !== 2) throw Error(`${label}坐标无效 / Invalid ${label}`);
  const u = pt[0], v = pt[1];
  if (typeof u !== 'number' || typeof v !== 'number' || !Number.isFinite(u) || !Number.isFinite(v) ||
      u < 0 || u > 1 || v < 0 || v > 1) {
    throw Error(`${label}坐标超出 [0, 1] 范围 / ${label} out of bounds`);
  }
  return [Number(u.toFixed(6)), Number(v.toFixed(6))];
}

function requireIntRange(val, lo, hi, msg) {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < lo || val > hi) throw Error(msg);
  return val;
}

export function normalizeRegionDetail(raw) {
  if (raw == null) return null;
  if (!plainObject(raw)) throw Error('局部细节参数无效 / Invalid region detail');
  if (raw.generativeFill || raw.generative) {
    throw Error('局部细节不支持生成式补纹理 / Generative fill is not allowed in region detail');
  }
  const hasMix = raw.denoiseMix !== undefined;
  const hasEdge = raw.edgeLift !== undefined;
  const mode = raw.mode === undefined
    ? ((hasMix || hasEdge) ? 'custom' : 'off')
    : raw.mode;
  if (!DETAIL_MODES.includes(mode)) throw Error('局部降噪模式无效 / Invalid detail mode');
  const preset = DETAIL_PRESETS[mode] || { denoiseMix: 0, textureProtect: 60, edgeLift: 0 };
  const denoiseMix = mode === 'off' ? 0 : (hasMix
    ? requireIntRange(raw.denoiseMix, 0, 100, '降噪混合比例无效 / Invalid denoiseMix (0-100)')
    : preset.denoiseMix);
  const textureProtect = raw.textureProtect !== undefined
    ? requireIntRange(raw.textureProtect, 0, 100, '纹理保护值无效 / Invalid textureProtect (0-100)')
    : preset.textureProtect;
  const edgeLift = mode === 'off' ? 0 : (hasEdge
    ? requireIntRange(raw.edgeLift, 0, 2, '边缘微提档位无效 / Invalid edgeLift (0|1|2)')
    : preset.edgeLift);
  const overlapPolicy = raw.overlapPolicy === undefined ? 'priority' : raw.overlapPolicy;
  if (!OVERLAP_POLICIES.includes(overlapPolicy)) throw Error('重叠策略无效 / Invalid overlapPolicy');
  const overlapOrder = raw.overlapOrder === undefined
    ? 0
    : requireIntRange(raw.overlapOrder, 0, 9999, '重叠顺序无效 / Invalid overlapOrder (0-9999)');
  const flatSample = normalizeSamplePoint(raw.flatSample, '平坦样区');
  const detailSample = normalizeSamplePoint(raw.detailSample, '细节样区');
  return {
    mode,
    denoiseMix,
    textureProtect,
    edgeLift,
    overlapPolicy,
    overlapOrder,
    flatSample,
    detailSample
  };
}

function normalizeNote(note) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) throw Error('修图要求无效 / Invalid region note');
  const type = note.type;
  if (!REGION_NOTE_TYPES.includes(type)) throw Error('未知要求类型 / Invalid note type');
  const text = cleanText(note.text ?? '', 500);
  return { type, text };
}

export function normalizeRegionObject(raw, fallbackId = 1) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('对象标注无效 / Invalid region object');
  const id = raw.id === undefined ? fallbackId : Number(raw.id);
  if (!Number.isInteger(id) || id < 1 || id > 9999) throw Error('对象编号无效 / Invalid region id');
  const name = cleanText(raw.name, 48) || `对象 ${id}`;

  const rawPolys = raw.polygons === undefined ? [] : raw.polygons;
  if (!Array.isArray(rawPolys) || rawPolys.length > MAX_POLYGONS_PER_OBJECT) {
    throw Error('对象选区数量无效 / Invalid region polygon count');
  }
  const polygons = rawPolys.map(normalizePolygon);

  const rawStrokes = raw.strokes === undefined ? [] : raw.strokes;
  if (!Array.isArray(rawStrokes) || rawStrokes.length > MAX_STROKES_PER_OBJECT) {
    throw Error('蒙版修正笔触过多 / Too many mask strokes');
  }
  const strokes = rawStrokes.map(normalizeStroke);
  const clickMask = normalizeClickMask(raw.clickMask);

  if (!polygons.length && !clickMask && !strokes.some(s => s.op === 'add')) {
    throw Error('每个对象至少需要一个选区或点选蒙版 / Region object requires a polygon, click mask, or add stroke');
  }

  const rawNotes = raw.notes === undefined ? [{ type: 'adjust', text: '' }] : raw.notes;
  if (!Array.isArray(rawNotes) || !rawNotes.length || rawNotes.length > MAX_NOTES_PER_OBJECT) {
    throw Error('每个对象需包含 1–10 条要求 / Region object requires 1-10 notes');
  }
  const notes = rawNotes.map(normalizeNote);
  const params = sparseLocalParams(raw.params ?? {});
  const detail = normalizeRegionDetail(raw.detail);
  const feather = raw.feather === undefined ? 8 : Number(raw.feather);
  if (!Number.isInteger(feather) || feather < 0 || feather > 40) throw Error('羽化值无效 / Invalid feather value');
  const enabled = raw.enabled !== false;

  return {
    id,
    name,
    polygons,
    ...(strokes.length && { strokes }),
    ...(clickMask && { clickMask }),
    ...(detail && { detail }),
    notes,
    params,
    feather,
    enabled
  };
}

export function normalizeRegionList(rawList = []) {
  if (!Array.isArray(rawList) || rawList.length > MAX_REGION_OBJECTS) {
    throw Error(`每张照片最多支持 ${MAX_REGION_OBJECTS} 个对象 / Max ${MAX_REGION_OBJECTS} region objects`);
  }
  const seen = new Set();
  return rawList.map((raw, i) => {
    const obj = normalizeRegionObject(raw, i + 1);
    if (seen.has(obj.id)) throw Error(`对象编号重复 (${obj.id}) / Duplicate region id`);
    seen.add(obj.id);
    return obj;
  });
}

export function isLockedObject(obj) {
  return Boolean(obj?.enabled !== false && obj?.notes?.some(n => n.type === 'lock'));
}

export function hasPreserveNote(obj) {
  return Boolean(obj?.notes?.some(n => n.type === 'preserve'));
}

export function hasCheckNote(obj) {
  return Boolean(obj?.notes?.some(n => n.type === 'check'));
}

export function hasAdjustNote(obj) {
  return Boolean(obj?.notes?.some(n => n.type === 'adjust'));
}

export function clampPreserveParams(rawParams) {
  const full = settings(rawParams);
  for (const [k, [lo, hi]] of Object.entries(PRESERVE_CAPS)) {
    if (full[k] < lo) full[k] = lo;
    else if (full[k] > hi) full[k] = hi;
  }
  return full;
}

export function effectiveRegionParams(obj) {
  if (!obj || obj.enabled === false) return null;
  if (isLockedObject(obj)) return null;
  const full = settings(obj.params || {});
  if (!hasTone(full)) return null;
  // Pure check-only objects never modify pixels unless an adjust note is present.
  if (hasCheckNote(obj) && !hasAdjustNote(obj) && !hasPreserveNote(obj)) return null;
  return hasPreserveNote(obj) ? clampPreserveParams(full) : full;
}

export function hasActiveRegionEdits(objects) {
  return Array.isArray(objects) && objects.some(obj => Boolean(effectiveRegionParams(obj)));
}

export function exportRegionNotes(objects, dimensions = [0, 0]) {
  const normalized = normalizeRegionList(objects);
  const w = Number.isInteger(dimensions?.[0]) && dimensions[0] > 0 ? dimensions[0] : 0;
  const h = Number.isInteger(dimensions?.[1]) && dimensions[1] > 0 ? dimensions[1] : 0;
  return {
    schema: REGION_SCHEMA,
    coordinates: 'upright-image-normalized',
    ...(w && h ? { dimensions: [w, h] } : {}),
    objects: normalized.map(o => ({
      id: o.id,
      name: o.name,
      polygons: o.polygons,
      ...(o.strokes?.length && { strokes: o.strokes }),
      ...(o.clickMask && { clickMask: {
        ...o.clickMask,
        // Emit only decoded mask bytes, even if a permissive base64 reader
        // accepted extra text after the padding.
        bytesB64: encodeMaskBytes(decodeMaskBytes(o.clickMask.bytesB64, o.clickMask.width * o.clickMask.height))
      } }),
      notes: o.notes,
      params: o.params,
      ...(o.detail && { detail: normalizeRegionDetail(o.detail) }),
      feather: o.feather,
      enabled: o.enabled
    }))
  };
}

const plainObject = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// Shared with region-safety.js. Keep the wire format validators here so the
// document parser has no dependency on the editor state machine.
export function normalizeGeometry(raw) {
  const geometry = {};
  for (const key of GEOM_KEYS) geometry[key] = Number.isFinite(raw?.[key]) ? raw[key] : 0;
  geometry.rotationVersion = geometry.straighten || raw?.rotationVersion === 2 ? 2 : 0;
  return geometry;
}

export function normalizeBinding(raw) {
  if (!plainObject(raw)) return null;
  const { projectId, frameId, baseVersion, baseSha256, orientation, canvas, geometry } = raw;
  if (!nonempty(projectId) || !(positiveInt(frameId) || nonempty(frameId)) ||
      !nonempty(baseVersion) || typeof baseSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(baseSha256) ||
      !positiveInt(orientation) || orientation > 8 || !plainObject(canvas) ||
      !positiveInt(canvas.width) || !positiveInt(canvas.height) || !plainObject(geometry)) return null;
  for (const key of GEOM_KEYS) {
    if (Object.hasOwn(geometry, key) && !Number.isFinite(geometry[key])) return null;
  }
  if (Object.hasOwn(geometry, 'rotationVersion') && ![0, 2].includes(geometry.rotationVersion)) return null;
  return { projectId, frameId, baseVersion, baseSha256, orientation,
    canvas: { width: canvas.width, height: canvas.height }, geometry: normalizeGeometry(geometry) };
}

export function parseRegionNotesWithMeta(doc) {
  if (!plainObject(doc)) throw Error('标注单格式无效 / Invalid region notes JSON');
  const { schema } = doc;
  const draft = schema === REGION_DRAFT_SCHEMA;
  if (!draft && schema !== REGION_SCHEMA && schema !== REGION_DEMO_SCHEMA) {
    throw Error('不支持的标注单版本 / Unsupported region notes schema');
  }
  if ((!draft || doc.coordinates !== undefined) && doc.coordinates !== 'upright-image-normalized') {
    throw Error('不支持的坐标系 / Unsupported coordinate space');
  }
  if (!Array.isArray(doc.objects)) throw Error('对象列表无效 / Invalid region objects');
  if (doc.dimensions !== undefined && (!Array.isArray(doc.dimensions) || doc.dimensions.length !== 2 ||
      !positiveInt(doc.dimensions[0]) || !positiveInt(doc.dimensions[1]))) {
    throw Error('标注单尺寸无效 / Invalid region dimensions');
  }
  const rawBinding = draft ? doc.binding ?? null : null;
  if (draft && ((rawBinding !== null && !normalizeBinding(rawBinding)) ||
      (doc.draftRev !== undefined && (!Number.isSafeInteger(doc.draftRev) || doc.draftRev < 0)))) {
    throw Error('草稿绑定或版本无效 / Invalid draft binding or revision');
  }
  const dimensions = draft
    ? (rawBinding ? [rawBinding.canvas.width, rawBinding.canvas.height] : (doc.dimensions?.slice() ?? null))
    : doc.dimensions?.slice() ?? null;
  return { schema, dimensions, objects: normalizeRegionList(doc.objects), hasLocalIdentity: !!rawBinding, rawBinding };
}

export function parseRegionNotes(doc) {
  return parseRegionNotesWithMeta(doc).objects;
}

// Fast 1D horizontal + vertical box blur on Uint8Array mask inside tight bounding box.
function boxBlurMask(mask, w, h, radius) {
  if (radius <= 0 || w < 2 || h < 2) return mask;
  const r = Math.min(radius, Math.max(w, h) - 1);
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const span = 2 * r + 1;
  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let dx = -r; dx <= r; dx++) {
      sum += mask[row + Math.min(w - 1, Math.max(0, dx))];
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = Math.round(sum / span);
      const outX = Math.max(0, x - r);
      const inX = Math.min(w - 1, x + r + 1);
      sum += mask[row + inX] - mask[row + outX];
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let dy = -r; dy <= r; dy++) {
      sum += tmp[Math.min(h - 1, Math.max(0, dy)) * w + x];
    }
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.round(sum / span);
      const outY = Math.max(0, y - r);
      const inY = Math.min(h - 1, y + r + 1);
      sum += tmp[inY * w + x] - tmp[outY * w + x];
    }
  }
  return out;
}

function sampleClickGrid(bytes, cw, ch, u, v) {
  const gx = Math.max(0, Math.min(cw - 1, u * cw - 0.5));
  const gy = Math.max(0, Math.min(ch - 1, v * ch - 0.5));
  const x0 = Math.floor(gx), y0 = Math.floor(gy);
  const x1 = Math.min(cw - 1, x0 + 1), y1 = Math.min(ch - 1, y0 + 1);
  const fx = gx - x0, fy = gy - y0;
  const i00 = y0 * cw + x0, i01 = y0 * cw + x1;
  const i10 = y1 * cw + x0, i11 = y1 * cw + x1;
  const top = bytes[i00] + (bytes[i01] - bytes[i00]) * fx;
  const bot = bytes[i10] + (bytes[i11] - bytes[i10]) * fx;
  return top + (bot - top) * fy;
}

function objectBounds(obj, width, height, clickBytes, padPx) {
  let minX = width, minY = height, maxX = 0, maxY = 0;
  for (const poly of obj.polygons || []) {
    for (const [u, v] of poly) {
      const px = u * width, py = v * height;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }
  if (obj.clickMask && clickBytes) {
    const { width: cw, height: ch } = obj.clickMask;
    let gx0 = cw, gy0 = ch, gx1 = -1, gy1 = -1;
    for (let y = 0; y < ch; y++) {
      const row = y * cw;
      for (let x = 0; x < cw; x++) {
        if (clickBytes[row + x] > 0) {
          if (x < gx0) gx0 = x;
          if (x > gx1) gx1 = x;
          if (y < gy0) gy0 = y;
          if (y > gy1) gy1 = y;
        }
      }
    }
    if (gx1 >= gx0) {
      minX = Math.min(minX, Math.floor((gx0 - 1) * width / cw));
      minY = Math.min(minY, Math.floor((gy0 - 1) * height / ch));
      maxX = Math.max(maxX, Math.ceil((gx1 + 2) * width / cw));
      maxY = Math.max(maxY, Math.ceil((gy1 + 2) * height / ch));
    }
  }
  const shortEdge = Math.min(width, height);
  for (const st of obj.strokes || []) {
    if (st.op === 'subtract') continue;
    const cx = st.center[0] * width, cy = st.center[1] * height, r = st.radius * shortEdge;
    minX = Math.min(minX, cx - r);
    minY = Math.min(minY, cy - r);
    maxX = Math.max(maxX, cx + r);
    maxY = Math.max(maxY, cy + r);
  }
  if (maxX <= minX || maxY <= minY) return { left: 0, top: 0, w: 0, h: 0 };
  const left = Math.max(0, Math.floor(minX) - padPx);
  const top = Math.max(0, Math.floor(minY) - padPx);
  const right = Math.min(width, Math.ceil(maxX) + padPx);
  const bottom = Math.min(height, Math.ceil(maxY) + padPx);
  return { left, top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
}

// Rasterize a single region object into a tight bounding box alpha mask (0..255).
export function rasterizeRegionMask(obj, width, height, { lockMode = false } = {}) {
  const shortEdge = Math.min(width, height);
  const featherPx = lockMode ? 0 : Math.min(48, Math.round((obj.feather ?? 8) * 0.001 * shortEdge));
  const clickBytes = obj.clickMask ? decodeMaskBytes(obj.clickMask.bytesB64, obj.clickMask.width * obj.clickMask.height) : null;
  const bounds = objectBounds(obj, width, height, clickBytes, featherPx + 1);
  const { left, top, w, h } = bounds;
  if (!w || !h) return { left: 0, top: 0, w: 0, h: 0, alpha: new Uint8Array(0) };

  let alpha = new Uint8Array(w * h);

  // 1. Scanline polygon fill (union across multiple polygons of the same object)
  if (obj.polygons?.length) {
    const scaledPolys = obj.polygons.map(poly => poly.map(([u, v]) => [u * width, v * height]));
    const xs = [];
    for (let y = 0; y < h; y++) {
      const py = top + y + 0.5;
      const row = y * w;
      for (let p = 0; p < scaledPolys.length; p++) {
        const pts = scaledPolys[p];
        const n = pts.length;
        xs.length = 0;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const [x1, y1] = pts[j];
          const [x2, y2] = pts[i];
          if ((y1 <= py && y2 > py) || (y2 <= py && y1 > py)) {
            xs.push(x1 + ((py - y1) * (x2 - x1)) / (y2 - y1));
          }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const xStart = Math.max(0, Math.ceil(xs[k] - 0.5) - left);
          const xEnd = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5) - left);
          for (let x = xStart; x <= xEnd; x++) alpha[row + x] = 255;
        }
      }
    }
  }

  // 2. Click segmentation mask (v2.5), union with polygons
  if (clickBytes) {
    const { width: cw, height: ch } = obj.clickMask;
    const invW = 1 / width, invH = 1 / height;
    for (let y = 0; y < h; y++) {
      const v = (top + y + 0.5) * invH;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const val = Math.round(sampleClickGrid(clickBytes, cw, ch, (left + x + 0.5) * invW, v));
        if (val > alpha[row + x]) alpha[row + x] = val;
      }
    }
  }

  // 3. Brush add/subtract refinement strokes (v2.5)
  if (obj.strokes?.length) {
    const compiled = obj.strokes.map(st => {
      const r = st.radius * shortEdge;
      return { cx: st.center[0] * width, cy: st.center[1] * height, r, r2: r * r, subtract: st.op === 'subtract' };
    });
    for (let y = 0; y < h; y++) {
      const py = top + y + 0.5;
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const px = left + x + 0.5;
        let a = alpha[row + x] / 255;
        for (let s = 0; s < compiled.length; s++) {
          const st = compiled[s];
          const dx = px - st.cx, dy = py - st.cy, d2 = dx * dx + dy * dy;
          if (d2 >= st.r2) continue;
          const t = Math.max(0, Math.sqrt(d2) / st.r * 4 - 3);
          const wt = 1 - t * t * (3 - 2 * t);
          if (st.subtract) a *= (1 - wt);
          else if (wt > a) a = wt;
        }
        alpha[row + x] = Math.max(0, Math.min(255, Math.round(a * 255)));
      }
    }
  }

  // 4. Feathering for adjustable objects; strict binary interior protection for locked objects
  if (lockMode) {
    for (let i = 0; i < alpha.length; i++) alpha[i] = alpha[i] >= 128 ? 255 : 0;
  } else if (featherPx > 0) {
    alpha = boxBlurMask(alpha, w, h, featherPx);
    if (featherPx >= 4) alpha = boxBlurMask(alpha, w, h, Math.max(1, Math.round(featherPx * 0.5)));
  }

  return { left, top, w, h, alpha };
}

export function buildLockMask(objects, width, height) {
  const locked = objects.filter(isLockedObject);
  if (!locked.length) return null;
  const lockMask = new Uint8Array(width * height);
  let lockedPixels = 0;
  for (const obj of locked) {
    const { left, top, w, h, alpha } = rasterizeRegionMask(obj, width, height, { lockMode: true });
    for (let y = 0; y < h; y++) {
      const dstRow = (top + y) * width + left;
      const srcRow = y * w;
      for (let x = 0; x < w; x++) {
        if (alpha[srcRow + x] >= 128 && lockMask[dstRow + x] === 0) {
          lockMask[dstRow + x] = 255;
          lockedPixels++;
        }
      }
    }
  }
  return lockedPixels > 0 ? { mask: lockMask, lockedPixels } : null;
}

export function computeRegionStats(pixels, width, height, stride, obj) {
  const { left, top, w, h, alpha } = rasterizeRegionMask(obj, width, height, { lockMode: true });
  const max = pixels.BYTES_PER_ELEMENT === 2 ? 65535 : 255;
  const invMax = 1 / max;
  let count = 0, sumLuma = 0, sumR = 0, sumG = 0, sumB = 0, sumSat = 0;
  let hiClip = 0, loClip = 0, edgeSum = 0;

  for (let y = 0; y < h; y++) {
    const srcRow = y * w;
    const py = top + y;
    for (let x = 0; x < w; x++) {
      if (alpha[srcRow + x] < 128) continue;
      const px = left + x;
      const idx = (py * width + px) * stride;
      const r = pixels[idx] * invMax;
      const g = pixels[idx + 1] * invMax;
      const b = pixels[idx + 2] * invMax;
      const yL = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      count++;
      sumLuma += yL;
      sumR += r;
      sumG += g;
      sumB += b;
      sumSat += hi > 1e-4 ? (hi - lo) / hi : 0;
      if (hi >= 0.992) hiClip++;
      if (hi <= 0.025) loClip++;
      if (px + 1 < width && py + 1 < height) {
        const rightIdx = idx + stride;
        const downIdx = idx + width * stride;
        const rL = (0.2126 * pixels[rightIdx] + 0.7152 * pixels[rightIdx + 1] + 0.0722 * pixels[rightIdx + 2]) * invMax;
        const dL = (0.2126 * pixels[downIdx] + 0.7152 * pixels[downIdx + 1] + 0.0722 * pixels[downIdx + 2]) * invMax;
        edgeSum += Math.abs(yL - rL) + Math.abs(yL - dL);
      }
    }
  }
  const totalPixels = Math.max(1, width * height);
  if (!count) {
    return {
      pixels: 0,
      coveragePct: 0,
      meanLuma: 0,
      highlightClipPct: 0,
      shadowClipPct: 0,
      meanSat: 0,
      warmth: 0,
      edgeDensity: 0
    };
  }
  return {
    pixels: count,
    coveragePct: Math.round(count * 1000 / totalPixels) / 10,
    meanLuma: Math.round((sumLuma / count) * 2550) / 10,
    highlightClipPct: Math.round(hiClip * 1000 / count) / 10,
    shadowClipPct: Math.round(loClip * 1000 / count) / 10,
    meanSat: Math.round((sumSat / count) * 1000) / 10,
    warmth: Math.round(((sumR - sumB) / count) * 1000) / 10,
    edgeDensity: Math.round((edgeSum / count) * 1000) / 10
  };
}

// Unified 8-bit / 16-bit multi-object compositing engine.
// Mutates `pixels` in place. Guarantees 0-bit drift inside every locked region.
export function applyRegionEdits(pixels, width, height, stride, rawObjects, globalParams = null) {
  const objects = normalizeRegionList(rawObjects || []);
  const lock = buildLockMask(objects, width, height);
  const lockMask = lock?.mask || null;
  const hasGlobal = Boolean(globalParams && hasTone(globalParams));
  const adjustable = objects
    .map(obj => ({ obj, params: effectiveRegionParams(obj) }))
    .filter(item => item.params !== null);

  // Snapshot untouched base pixels whenever we have a lock mask (to guarantee exact lock immutability).
  const baseSnapshot = lockMask ? (pixels instanceof Uint16Array ? new Uint16Array(pixels) : new Uint8ClampedArray(pixels)) : null;

  if (hasGlobal) {
    transform(pixels, stride, settings(globalParams));
  }

  for (const { obj, params } of adjustable) {
    const { left, top, w, h, alpha } = rasterizeRegionMask(obj, width, height, { lockMode: false });
    if (!w || !h) continue;
    const PatchCtor = pixels instanceof Uint16Array ? Uint16Array : Uint8ClampedArray;
    const patch = new PatchCtor(w * h * stride);
    for (let y = 0; y < h; y++) {
      const srcStart = ((top + y) * width + left) * stride;
      const dstStart = y * w * stride;
      patch.set(pixels.subarray(srcStart, srcStart + w * stride), dstStart);
    }
    transform(patch, stride, params);
    for (let y = 0; y < h; y++) {
      const maskRow = y * w;
      const imgRow = (top + y) * width + left;
      const patchRow = y * w * stride;
      for (let x = 0; x < w; x++) {
        const aByte = alpha[maskRow + x];
        if (!aByte) continue;
        if (lockMask && lockMask[imgRow + x] === 255) continue;
        const dstIdx = (imgRow + x) * stride;
        const srcIdx = patchRow + x * stride;
        if (aByte === 255) {
          pixels[dstIdx] = patch[srcIdx];
          pixels[dstIdx + 1] = patch[srcIdx + 1];
          pixels[dstIdx + 2] = patch[srcIdx + 2];
        } else {
          const a = aByte / 255;
          const inv = 1 - a;
          pixels[dstIdx] = Math.round(pixels[dstIdx] * inv + patch[srcIdx] * a);
          pixels[dstIdx + 1] = Math.round(pixels[dstIdx + 1] * inv + patch[srcIdx + 1] * a);
          pixels[dstIdx + 2] = Math.round(pixels[dstIdx + 2] * inv + patch[srcIdx + 2] * a);
        }
      }
    }
  }

  // Final hard invariant: every locked pixel matches the unmodified base image bit-for-bit.
  if (lockMask && baseSnapshot) {
    for (let p = 0, i = 0; p < lockMask.length; p++, i += stride) {
      if (lockMask[p] === 255) {
        pixels[i] = baseSnapshot[i];
        pixels[i + 1] = baseSnapshot[i + 1];
        pixels[i + 2] = baseSnapshot[i + 2];
      }
    }
  }

  const checkStats = objects
    .filter(o => o.enabled !== false && hasCheckNote(o))
    .map(o => ({ id: o.id, name: o.name, ...computeRegionStats(pixels, width, height, stride, o) }));

  return {
    objectCount: objects.length,
    adjustedCount: adjustable.length,
    lockedCount: objects.filter(isLockedObject).length,
    preserveCount: adjustable.filter(({ obj }) => hasPreserveNote(obj)).length,
    checkCount: checkStats.length,
    lockedPixels: lock?.lockedPixels || 0,
    ...(checkStats.length && { checkStats })
  };
}

export function clampLocalControl(k, v) {
  const [lo, hi] = limits(k);
  return Math.max(lo, Math.min(hi, Math.round(v)));
}
