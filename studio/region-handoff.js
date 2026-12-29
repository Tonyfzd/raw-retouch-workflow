// v2.9 Region handoff planner, Photoshop 16-bit layered bundle generator,
// and privacy-safe relocatable region delivery archive with SHA-256 verification.
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { checkTiff } from '../src/prepare.js';
import { settings, hasTone } from './ui/color.js';
import {
  REGION_SCHEMA,
  REGION_DEMO_SCHEMA,
  REGION_DRAFT_SCHEMA,
  normalizeRegionList,
  rasterizeRegionMask,
  isLockedObject,
  hasPreserveNote,
  hasCheckNote,
  hasAdjustNote,
  effectiveRegionParams
} from './ui/regions.js';
const SUPPORTED_REGION_SCHEMAS = new Set([REGION_SCHEMA, REGION_DEMO_SCHEMA, REGION_DRAFT_SCHEMA]);
import { hasActiveDetailEdits } from './ui/region-detail.js';
import { computeBurstSummary } from './ui/region-burst.js';

export const REGION_HANDOFF_SCHEMA = 'shibaraw-region-handoff/1';
export const REGION_ARCHIVE_SCHEMA = 'shibaraw-region-archive/1';
export const PS_MAPPED_ADJUST_KEYS = Object.freeze([
  'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
  'temperature', 'tint', 'vibrance', 'saturation', 'mono'
]);

const PS_MAPPED_SET = new Set(PS_MAPPED_ADJUST_KEYS);
const CURVE_KEYS = new Set(['curveHighlights', 'curveLights', 'curveDarks', 'curveShadows']);
const SPLIT_TONE_KEYS = new Set(['shadowHue', 'shadowSat', 'highlightHue', 'highlightSat', 'colorBalance']);
const HSL_KEYS = new Set([
  'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta',
  'hueRed', 'hueOrange', 'hueYellow', 'hueGreen', 'hueCyan', 'hueBlue', 'huePurple', 'hueMagenta',
  'lumRed', 'lumOrange', 'lumYellow', 'lumGreen', 'lumCyan', 'lumBlue', 'lumPurple', 'lumMagenta'
]);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_CODE_RE = /^[a-z0-9_:-]{1,48}$/i;
const SAFE_VERSION_RE = /^[a-z0-9._:-]{1,64}$/i;

const sha256Buf = buf => createHash('sha256').update(buf).digest('hex');
const sha256Text = text => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256File = async file => sha256Buf(await readFile(file));

const safeJsxJson = value => JSON.stringify(value)
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

function cleanSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value.trim()) ? value.trim().toLowerCase() : '';
}

function cleanVersionKey(value, fallback = 'original') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : fallback;
}

function cleanLayerName(raw, fallback = 'Object') {
  const cleaned = typeof raw === 'string'
    ? raw
        .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ')
        .replace(/[/\\"'`<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48)
    : '';
  return cleaned || fallback;
}

function formatGroupName(index, name, locked) {
  const prefix = `${String(index + 1).padStart(2, '0')} | `;
  const suffix = locked ? ' [LOCKED]' : '';
  const maxNameLen = Math.max(0, 64 - prefix.length - suffix.length);
  const body = cleanLayerName(name, `Object ${index + 1}`).slice(0, maxNameLen).trim();
  return `${prefix}${body || `Object ${index + 1}`}`.slice(0, Math.max(0, 64 - suffix.length)) + suffix;
}

function maskFileForObject(obj) {
  return `masks/obj-${String(obj.id).padStart(2, '0')}-mask.png`;
}

function isCheckOnlyObject(obj) {
  return Boolean(obj?.enabled !== false && hasCheckNote(obj) && !hasAdjustNote(obj) && !hasPreserveNote(obj));
}

function sparseNumericParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const full = settings(raw);
  const out = {};
  for (const [k, v] of Object.entries(full)) {
    if (typeof v === 'number' && Number.isFinite(v) && v !== 0) out[k] = v;
  }
  return out;
}

function pickSourceRegions(frame, verKey) {
  const ver = frame?.versions && Object.hasOwn(frame.versions, verKey) ? frame.versions[verKey] : null;
  const rendered = ver?.qa?.grade?.regions;
  if (Array.isArray(rendered) && rendered.length > 0) {
    return { rawList: rendered, source: 'rendered', fromDraft: false };
  }
  const draftSchema = frame?.regions?.schema;
  if (draftSchema != null && !SUPPORTED_REGION_SCHEMAS.has(draftSchema)) {
    return { rawList: [], source: 'draft', fromDraft: true, unsupportedSchema: true };
  }
  const draft = frame?.regions?.objects;
  if (Array.isArray(draft)) {
    return { rawList: draft, source: 'draft', fromDraft: true };
  }
  return { rawList: [], source: 'draft', fromDraft: true };
}

function classifyObject(obj, index) {
  const name = cleanLayerName(obj.name, `Object ${obj.id}`);
  const enabled = obj.enabled !== false;
  const locked = isLockedObject(obj);
  const checkOnly = isCheckOnlyObject(obj);
  const preserve = Boolean(enabled && hasPreserveNote(obj));
  const effTone = enabled ? effectiveRegionParams(obj) : null;
  const activeTone = Boolean(effTone && hasTone(effTone));
  const activeDetail = Boolean(enabled && hasActiveDetailEdits([obj]));

  const mappedAdjustments = {};
  const fallbackSet = new Set();

  if (!locked && !checkOnly && enabled) {
    if (activeTone) {
      for (const [k, v] of Object.entries(effTone)) {
        if (!v) continue;
        if (PS_MAPPED_SET.has(k)) mappedAdjustments[k] = v;
        else if (CURVE_KEYS.has(k)) fallbackSet.add('curve');
        else if (k === 'fade') fallbackSet.add('fade');
        else if (SPLIT_TONE_KEYS.has(k)) fallbackSet.add('split_tone');
        else if (HSL_KEYS.has(k)) fallbackSet.add('hsl');
      }
    }
    if (activeDetail) {
      if ((obj.detail?.denoiseMix ?? 0) > 0) fallbackSet.add('local_denoise');
      if ((obj.detail?.edgeLift ?? 0) > 0) fallbackSet.add('edge_lift');
    }
    if (preserve && (activeTone || activeDetail)) {
      fallbackSet.add('preserve_cap');
    }
  }

  const renderedFallback = locked || checkOnly ? [] : [...fallbackSet];
  let deliveryMode = 'no_op';
  if (locked) deliveryMode = 'locked_layer';
  else if (checkOnly) deliveryMode = 'check_only';
  else if (renderedFallback.length > 0) deliveryMode = 'rendered_layer';
  else if (Object.keys(mappedAdjustments).length > 0) deliveryMode = 'adjustment_layer';

  const nonTransferable = ['local_polygon_mask'];
  if (activeTone) nonTransferable.push('local_tone_params');
  if (activeDetail) nonTransferable.push('local_denoise_detail');
  if (locked) nonTransferable.push('lock_region_invariance');
  if (activeDetail && (obj.detail?.overlapPolicy === 'blend' || (obj.detail?.overlapOrder ?? 0) > 0)) {
    nonTransferable.push('overlap_priority_blend');
  }
  if (checkOnly) nonTransferable.push('check_only_annotation');

  const requiresStandaloneTiff = Boolean(activeTone || activeDetail || locked);

  return {
    layer: {
      id: obj.id,
      name,
      groupName: formatGroupName(index, name, locked),
      locked,
      checkOnly,
      preserve,
      deliveryMode,
      immutable: locked,
      maskFile: maskFileForObject(obj),
      mappedAdjustments: locked ? {} : mappedAdjustments,
      renderedFallback
    },
    lightroom: {
      id: obj.id,
      name,
      locked,
      checkOnly,
      transferable: ['rating', 'pickFlag', 'label', 'globalToneOnly'],
      nonTransferable,
      requiresStandaloneTiff
    },
    stats: { activeTone, activeDetail, locked, checkOnly, effTone: activeTone ? effTone : null }
  };
}

export function planRegionHandoff(frame, opts = {}) {
  const safeFrame = frame && typeof frame === 'object' ? frame : {};
  const verKey = cleanVersionKey(opts.version ?? safeFrame.choice, 'original');
  const frameId = (Number.isSafeInteger(safeFrame.id) && safeFrame.id >= 0) ||
    (typeof safeFrame.id === 'string' && SAFE_VERSION_RE.test(safeFrame.id))
    ? safeFrame.id
    : 0;
  const baseSha256 = cleanSha256(opts.baseSha256);
  const sourceSha256 = cleanSha256(opts.sourceSha256);

  const { rawList, source, fromDraft } = pickSourceRegions(safeFrame, verKey);
  const objects = rawList.length ? normalizeRegionList(rawList) : [];
  const globalParams = sparseNumericParams(safeFrame?.versions?.[verKey]?.qa?.grade?.params);

  const layers = [];
  const lrObjects = [];
  for (let i = 0; i < objects.length; i++) {
    const classified = classifyObject(objects[i], i);
    layers.push(classified.layer);
    lrObjects.push(classified.lightroom);
  }

  const standaloneTiffRequired = lrObjects.some(o => o.requiresStandaloneTiff);
  return {
    schema: REGION_HANDOFF_SCHEMA,
    frameId,
    version: verKey,
    fromDraft,
    source,
    objectCount: objects.length,
    globalParams,
    ...(baseSha256 && { baseSha256 }),
    ...(sourceSha256 && { sourceSha256 }),
    photoshop: { layers },
    lightroom: {
      globalKeys: Object.keys(globalParams),
      standaloneTiffRequired,
      recommendedDelivery: standaloneTiffRequired ? 'standalone_tiff_with_xmp_meta' : 'xmp_sidecar_only',
      objects: lrObjects
    }
  };
}

export function buildRegionLayersJsx(plan) {
  const layers = Array.isArray(plan?.photoshop?.layers) ? plan.photoshop.layers : [];
  const spec = {
    schema: REGION_HANDOFF_SCHEMA,
    version: cleanVersionKey(plan?.version, 'original'),
    fromDraft: Boolean(plan?.fromDraft),
    source: plan?.source === 'rendered' ? 'rendered' : 'draft',
    layers: layers.map((layer, idx) => {
      const isLocked = Boolean(layer.locked || layer.immutable);
      return {
        id: Number.isInteger(layer.id) ? layer.id : idx + 1,
        groupName: formatGroupName(idx, layer.name, isLocked),
        locked: isLocked,
        immutable: isLocked,
        checkOnly: Boolean(layer.checkOnly),
        preserve: Boolean(layer.preserve),
        deliveryMode: typeof layer.deliveryMode === 'string' && SAFE_CODE_RE.test(layer.deliveryMode)
          ? layer.deliveryMode
          : 'no_op',
        maskFile: typeof layer.maskFile === 'string' && /^masks\/obj-\d+-mask\.png$/.test(layer.maskFile)
          ? layer.maskFile
          : `masks/obj-${String(Number.isInteger(layer.id) ? layer.id : idx + 1).padStart(2, '0')}-mask.png`,
        mappedAdjustments: isLocked ? {} : sparseNumericParams(layer.mappedAdjustments),
        renderedFallback: isLocked || !Array.isArray(layer.renderedFallback)
          ? []
          : layer.renderedFallback.filter(c => typeof c === 'string' && SAFE_CODE_RE.test(c))
      };
    })
  };

  return `(function (o) {
    var SPEC = ${safeJsxJson(spec)};
    var scriptDir = (typeof $.fileName === 'string' && $.fileName) ? File($.fileName).parent.fsName.replace(/\\\\/g, '/') : '';
    var rawDir = (typeof o === 'object' && o && typeof o.path === 'string' && o.path) ? o.path : scriptDir;
    if (!rawDir) throw Error('Missing bundle directory');
    var dir = rawDir.replace(/\\\\/g, '/').replace(/\\/+$/, '') + '/';
    var c = charIDToTypeID;
    var previous = app.documents.length ? app.activeDocument : null;
    var dialogs = app.displayDialogs, doc, renderedDoc, auxiliary, proof;

    function closeQuiet(target) {
        if (!target) return;
        try { target.close(SaveOptions.DONOTSAVECHANGES); } catch (e) {}
    }
    function run(id, descriptor) {
        executeAction(c(id), descriptor, DialogModes.NO);
    }
    function selectTransparency() {
        var desc = new ActionDescriptor(), selection = new ActionReference(), alpha = new ActionReference();
        selection.putProperty(c('Chnl'), c('fsel'));
        desc.putReference(c('null'), selection);
        alpha.putEnumerated(c('Chnl'), c('Chnl'), c('Trsp'));
        desc.putReference(c('T   '), alpha);
        run('setd', desc);
    }
    function addMask() {
        var desc = new ActionDescriptor(), ref = new ActionReference();
        desc.putClass(c('Nw  '), c('Chnl'));
        ref.putEnumerated(c('Chnl'), c('Chnl'), c('Msk '));
        desc.putReference(c('At  '), ref);
        desc.putEnumerated(c('Usng'), c('UsrM'), c('RvlS'));
        run('Mk  ', desc);
    }
    function isSrgb16(target) {
        return target.bitsPerChannel === BitsPerChannelType.SIXTEEN &&
            target.mode === DocumentMode.RGB &&
            /srgb/i.test(target.colorProfileName);
    }
    function sameSize(a, b) {
        return Math.abs(a.width.as('px') - b.width.as('px')) <= 0.01 &&
            Math.abs(a.height.as('px') - b.height.as('px')) <= 0.01;
    }
    function appendNote(target, line) {
        var prev = '';
        try { prev = target.info.instructions || ''; } catch (e) { prev = ''; }
        target.info.instructions = (prev ? prev + '\\n' : '') + line;
    }
    function applyMaskFile(maskFile, targetLayer) {
        auxiliary = app.open(maskFile);
        if (!sameSize(auxiliary, doc) || auxiliary.bitsPerChannel !== BitsPerChannelType.SIXTEEN) {
            throw Error('Mask size/depth mismatch');
        }
        auxiliary.activeLayer.duplicate(doc, ElementPlacement.PLACEATBEGINNING);
        auxiliary.close(SaveOptions.DONOTSAVECHANGES);
        auxiliary = null;
        app.activeDocument = doc;
        doc.activeLayer = doc.layers[0];
        var hasSel = true;
        try {
            selectTransparency();
            var b = doc.selection.bounds;
            if (!b || b.length !== 4) hasSel = false;
        } catch (selErr) {
            hasSel = false;
        }
        doc.activeLayer.remove();
        doc.activeLayer = targetLayer;
        if (hasSel) {
            addMask();
            doc.selection.deselect();
        }
        doc.activeChannels = [doc.channels[0], doc.channels[1], doc.channels[2]];
    }
    function formatPairs(obj) {
        var parts = [];
        for (var k in obj) {
            if (obj.hasOwnProperty(k)) parts.push(k + '=' + obj[k]);
        }
        return parts.join(', ');
    }

    try {
        app.displayDialogs = DialogModes.NO;
        var srcFile = File(dir + 'source.tif');
        var renderedFile = File(dir + 'rendered-16.tif');
        var psd = File(dir + 'natural-regions.psd');
        var tif = File(dir + 'natural.tif');
        if (!srcFile.exists) throw Error('Missing source.tif');
        if (psd.exists || tif.exists) throw Error('Output exists');

        for (var i = 0; i < SPEC.layers.length; i++) {
            var mf = File(dir + SPEC.layers[i].maskFile);
            if (!mf.exists) throw Error('Missing mask file: ' + SPEC.layers[i].maskFile);
        }

        doc = app.open(srcFile);
        if (!isSrgb16(doc) || doc.layers.length !== 1) throw Error('Expected flat sRGB/16 source.tif');
        var base = doc.layers[0];
        var renderedLayer = null;
        if (renderedFile.exists) {
            renderedDoc = app.open(renderedFile);
            if (!isSrgb16(renderedDoc) || !sameSize(renderedDoc, doc)) {
                throw Error('Expected matching sRGB/16 rendered-16.tif');
            }
            renderedLayer = renderedDoc.layers[0];
            app.activeDocument = doc;
        }

        var ordered = [];
        for (var a = 0; a < SPEC.layers.length; a++) {
            if (!SPEC.layers[a].locked) ordered.push(SPEC.layers[a]);
        }
        for (var b = 0; b < SPEC.layers.length; b++) {
            if (SPEC.layers[b].locked) ordered.push(SPEC.layers[b]);
        }

        for (var idx = 0; idx < ordered.length; idx++) {
            var entry = ordered[idx];
            var group = doc.layerSets.add();
            group.name = entry.groupName;
            var contentLayer = null;
            if (entry.locked || entry.immutable) {
                contentLayer = base.duplicate(group, ElementPlacement.INSIDE);
                contentLayer.name = entry.groupName + ' Base';
                applyMaskFile(File(dir + entry.maskFile), group);
                contentLayer.allLocked = true;
                group.allLocked = true;
                appendNote(doc, entry.groupName + ' [immutable=true]');
            } else if (entry.deliveryMode === 'rendered_layer') {
                if (renderedLayer) {
                    app.activeDocument = renderedDoc;
                    renderedLayer.duplicate(group, ElementPlacement.INSIDE);
                    app.activeDocument = doc;
                    contentLayer = group.layers[0];
                } else {
                    contentLayer = base.duplicate(group, ElementPlacement.INSIDE);
                }
                contentLayer.name = entry.groupName + ' Rendered';
                applyMaskFile(File(dir + entry.maskFile), group);
                if (!renderedLayer) group.visible = false;
                if (entry.renderedFallback.length) {
                    appendNote(doc, entry.groupName + ' [renderedFallback=' + entry.renderedFallback.join(',') + ']');
                }
                var mappedNote = formatPairs(entry.mappedAdjustments);
                if (mappedNote) appendNote(doc, entry.groupName + ' [mappedAdjustments=' + mappedNote + ']');
            } else if (entry.deliveryMode === 'adjustment_layer') {
                contentLayer = base.duplicate(group, ElementPlacement.INSIDE);
                contentLayer.name = entry.groupName + ' Adjust';
                applyMaskFile(File(dir + entry.maskFile), group);
                group.visible = false;
                var adjNote = formatPairs(entry.mappedAdjustments);
                if (adjNote) appendNote(doc, entry.groupName + ' [mappedAdjustments=' + adjNote + ']');
            } else {
                contentLayer = base.duplicate(group, ElementPlacement.INSIDE);
                contentLayer.name = entry.groupName + (entry.checkOnly ? ' Check' : ' Ref');
                applyMaskFile(File(dir + entry.maskFile), group);
                group.visible = false;
                if (entry.checkOnly) appendNote(doc, entry.groupName + ' [checkOnly=true]');
            }
        }

        var layered = new PhotoshopSaveOptions();
        layered.layers = true;
        layered.alphaChannels = false;
        layered.embedColorProfile = true;
        layered.maximizeCompatibility = true;
        doc.saveAs(psd, layered, true, Extension.LOWERCASE);

        proof = doc.duplicate('Region proof', true);
        app.activeDocument = proof;
        if (proof.layers.length > 1 || !proof.layers[0].isBackgroundLayer) proof.flatten();
        if (!isSrgb16(proof) || proof.layers.length !== 1 || !sameSize(proof, doc)) {
            throw Error('Expected flat sRGB/16 output');
        }
        var tiff = new TiffSaveOptions();
        tiff.alphaChannels = false;
        tiff.annotations = false;
        tiff.byteOrder = ByteOrder.IBM;
        tiff.embedColorProfile = true;
        tiff.imageCompression = TIFFEncoding.TIFFLZW;
        tiff.interleaveChannels = true;
        tiff.layers = false;
        tiff.saveImagePyramid = false;
        tiff.spotColors = false;
        tiff.transparency = false;
        proof.saveAs(tif, tiff, true, Extension.LOWERCASE);
        return 'Exported ' + SPEC.layers.length + ' region layers + 16-bit TIFF';
    } finally {
        closeQuiet(proof);
        closeQuiet(auxiliary);
        closeQuiet(renderedDoc);
        closeQuiet(doc);
        if (previous) {
            try { app.activeDocument = previous; } catch (e) {}
        }
        app.displayDialogs = dialogs;
    }
})();
`;
}

async function validateSrgb16Tiff(filePath, label = 'source') {
  const st = await lstat(filePath);
  if (!st.isFile() || st.size === 0) throw Error(`无效的 16 位 TIFF (${label})`);
  const meta = await sharp(filePath, { failOn: 'error' }).metadata();
  if (meta.format !== 'tiff' || (meta.compression && /jpeg/i.test(meta.compression))) {
    throw Error(`必须为无损 TIFF (${label})`);
  }
  if (meta.depth !== 'ushort' || meta.space !== 'rgb16' || meta.channels !== 3 || meta.hasAlpha) {
    throw Error(`必须为 16 位 3 通道 RGB TIFF (${label})`);
  }
  if ((meta.pages ?? 1) !== 1 || (meta.orientation ?? 1) !== 1) {
    throw Error(`必须为单层旋正 TIFF (${label})`);
  }
  const icc = meta.icc?.toString('latin1').replaceAll('\0', '') ?? '';
  if (!/sRGB/i.test(icc)) {
    throw Error(`必须嵌入 sRGB ICC 配置文件 (${label})`);
  }
  return checkTiff(filePath);
}

function corruptMaskError(msg) {
  return Object.assign(Error(`CORRUPT_MASK · ${msg}`), { code: 'CORRUPT_MASK' });
}

async function renderMaskPng16(obj, width, height, outPath) {
  let res;
  try {
    res = rasterizeRegionMask(obj, width, height, { lockMode: isLockedObject(obj) });
  } catch (err) {
    throw corruptMaskError(err?.message || 'mask rasterization failed');
  }
  const { left, top, w, h, alpha } = res || {};
  if (!(alpha instanceof Uint8Array) ||
      !Number.isInteger(left) || !Number.isInteger(top) || !Number.isInteger(w) || !Number.isInteger(h) ||
      left < 0 || top < 0 || w < 0 || h < 0 || left + w > width || top + h > height ||
      alpha.length !== w * h) {
    throw corruptMaskError('invalid rasterized mask dimensions');
  }
  const matte = new Uint16Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const k = i * 4;
    matte[k] = 65535;
    matte[k + 1] = 65535;
    matte[k + 2] = 65535;
  }
  for (let y = 0; y < h; y++) {
    const srcRow = y * w;
    const dstRow = ((top + y) * width + left) * 4;
    for (let x = 0; x < w; x++) {
      matte[dstRow + x * 4 + 3] = alpha[srcRow + x] * 257;
    }
  }
  await sharp(matte, { raw: { width, height, channels: 4 } })
    .toColourspace('rgb16')
    .withIccProfile('srgb')
    .png({ compressionLevel: 4 })
    .toFile(outPath);
  return sha256File(outPath);
}

async function fileEntry(baseDir, relPath) {
  const full = join(baseDir, ...relPath.split('/'));
  const buf = await readFile(full);
  return { path: relPath, sha256: sha256Buf(buf), bytes: buf.byteLength };
}

export async function preparePhotoshopRegionBundle(srcFile, outDir, regions = [], opts = {}) {
  if (!Array.isArray(regions)) throw Error('区域列表无效 / Regions must be an array');
  const dims = await validateSrgb16Tiff(srcFile, 'source.tif');
  const { width, height } = dims;

  if (opts.renderedFile) {
    const rDims = await validateSrgb16Tiff(opts.renderedFile, 'rendered-16.tif');
    if (rDims.width !== width || rDims.height !== height) {
      throw Error(`rendered-16.tif 尺寸不匹配: expected ${width}x${height}, got ${rDims.width}x${rDims.height}`);
    }
  }

  const normalized = regions.length ? normalizeRegionList(regions) : [];
  const verKey = cleanVersionKey(opts.version, 'original');
  const fakeFrame = {
    id: opts.frameId ?? 0,
    choice: verKey,
    ...(opts.renderedFile
      ? { versions: { [verKey]: { qa: { grade: { regions: normalized } } } } }
      : { regions: { objects: normalized } })
  };
  const plan = planRegionHandoff(fakeFrame, {
    version: verKey,
    baseSha256: opts.baseSha256,
    sourceSha256: opts.sourceSha256
  });

  await mkdir(join(outDir, 'masks'), { recursive: true });
  await copyFile(srcFile, join(outDir, 'source.tif'));
  if (opts.renderedFile) {
    await copyFile(opts.renderedFile, join(outDir, 'rendered-16.tif'));
  }

  const masks = [];
  for (const obj of normalized) {
    const rel = maskFileForObject(obj);
    const outPath = join(outDir, ...rel.split('/'));
    const sha256 = await renderMaskPng16(obj, width, height, outPath);
    masks.push({ id: obj.id, file: rel, sha256 });
  }

  const layersFile = join(outDir, 'region-layers.json');
  const layersPayload = opts.includeMetadata
    ? { ...plan, image: { width, height, bits: 16, colorSpace: 'sRGB', hasRenderedLayer: Boolean(opts.renderedFile) } }
    : plan;
  await writeFile(layersFile, JSON.stringify(layersPayload, null, 2) + '\n', 'utf8');

  const jsxFile = join(outDir, 'ps-region-layers.jsx');
  await writeFile(jsxFile, buildRegionLayersJsx(plan), 'utf8');

  const files = [];
  files.push(await fileEntry(outDir, 'source.tif'));
  if (opts.renderedFile) files.push(await fileEntry(outDir, 'rendered-16.tif'));
  for (const m of masks) files.push(await fileEntry(outDir, m.file));
  files.push(await fileEntry(outDir, 'region-layers.json'));
  files.push(await fileEntry(outDir, 'ps-region-layers.jsx'));

  const manifest = {
    schema: REGION_HANDOFF_SCHEMA,
    created: new Date().toISOString(),
    width,
    height,
    bits: 16,
    colorSpace: 'sRGB',
    fromDraft: plan.fromDraft,
    source: plan.source,
    objectCount: plan.objectCount,
    ...(plan.baseSha256 && { baseSha256: plan.baseSha256 }),
    ...(plan.sourceSha256 && { sourceSha256: plan.sourceSha256 }),
    hasRenderedLayer: Boolean(opts.renderedFile),
    masks,
    files
  };
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(join(outDir, 'handoff-manifest.json'), manifestJson, 'utf8');
  return {
    dir: outDir,
    plan,
    manifest,
    manifestSha256: sha256Text(manifestJson),
    masks,
    jsxFile,
    layersFile
  };
}

function summarizeNumericParams(globalParams, objects) {
  const localMin = {};
  const localMax = {};
  let activeToneCount = 0;
  let activeDetailCount = 0;
  let lockedCount = 0;
  let checkOnlyCount = 0;

  for (let i = 0; i < objects.length; i++) {
    const { stats } = classifyObject(objects[i], i);
    if (stats.locked) lockedCount++;
    if (stats.checkOnly) checkOnlyCount++;
    if (stats.activeDetail) activeDetailCount++;
    if (stats.activeTone && stats.effTone) {
      activeToneCount++;
      for (const [k, v] of Object.entries(stats.effTone)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v === 0) continue;
        localMin[k] = localMin[k] === undefined ? v : Math.min(localMin[k], v);
        localMax[k] = localMax[k] === undefined ? v : Math.max(localMax[k], v);
      }
    }
  }

  const localRanges = {};
  for (const k of Object.keys(localMin)) {
    localRanges[k] = { min: localMin[k], max: localMax[k] };
  }

  return {
    global: globalParams,
    localRanges,
    activeToneCount,
    activeDetailCount,
    lockedCount,
    checkOnlyCount
  };
}

function sanitizeFailureCodes(frame, verKey) {
  const raw = [];
  const detailWarnings = frame?.versions?.[verKey]?.qa?.regionDetail?.warnings;
  if (Array.isArray(detailWarnings)) raw.push(...detailWarnings);
  if (Array.isArray(frame?.regions?.failureReasons)) raw.push(...frame.regions.failureReasons);
  if (Array.isArray(frame?.regionFailureReasons)) raw.push(...frame.regionFailureReasons);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const code = item.trim();
    if (!SAFE_CODE_RE.test(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

function summarizeBurstBatches(batches) {
  if (!Array.isArray(batches) || !batches.length) return null;
  let total = 0, matched = 0, review = 0, unmatched = 0;
  let skipped = 0, applied = 0, failed = 0, corrected = 0;
  let msWeighted = 0, msTotal = 0;

  for (const batch of batches) {
    const s = computeBurstSummary(batch);
    total += s.total;
    matched += s.matched;
    review += s.review;
    unmatched += s.unmatched;
    skipped += s.skipped;
    applied += s.applied;
    failed += s.failed;
    corrected += s.corrected;
    if (s.total > 0 && s.avgFrameMs > 0) {
      msWeighted += s.avgFrameMs * s.total;
      msTotal += s.total;
    }
  }
  return {
    batchCount: batches.length,
    total,
    matched,
    review,
    unmatched,
    skipped,
    applied,
    failed,
    corrected,
    avgFrameMs: msTotal ? Math.round((msWeighted / msTotal) * 10) / 10 : 0,
    matchRate: total ? Math.round((matched / total) * 1000) / 10 : 0
  };
}

export async function exportRegionDeliveryArchive(project, outDir, _opts = {}) {
  const items = Array.isArray(project?.items) ? project.items : [];
  const candidates = [];
  for (const f of items) {
    const verKey = cleanVersionKey(f?.choice, 'original');
    const renderedRegions = f?.versions?.[verKey]?.qa?.grade?.regions;
    const draftRegions = f?.regions?.objects;
    if ((Array.isArray(renderedRegions) && renderedRegions.length > 0) ||
        (Array.isArray(draftRegions) && draftRegions.length > 0)) {
      candidates.push(f);
    }
  }

  await mkdir(outDir);
  await mkdir(join(outDir, 'masks'));

  const frames = [];
  const manifestFiles = [];
  let maskCount = 0;

  for (let i = 0; i < candidates.length; i++) {
    const f = candidates[i];
    const seq = i + 1;
    const label = `frame-${String(seq).padStart(4, '0')}`;
    const verKey = cleanVersionKey(f.choice, 'original');
    const baseSha256 = cleanSha256(
      f.regions?.binding?.baseSha256 || f.versions?.[verKey]?.qa?.psReturn?.sourceSha256
    ) || null;
    const sourceSha256 = cleanSha256(
      f.recovery?.sourceSha256 || f.delivery?.sourceSha256
    ) || null;
    const baseVersion = cleanVersionKey(f.regions?.binding?.baseVersion, verKey);
    const draftRev = Number.isSafeInteger(f.regions?.draftRev) && f.regions.draftRev >= 0
      ? f.regions.draftRev
      : 0;

    const { rawList, fromDraft } = pickSourceRegions(f, verKey);
    const objects = rawList.length ? normalizeRegionList(rawList) : [];
    const plan = planRegionHandoff(f, {
      version: verKey,
      ...(baseSha256 && { baseSha256 }),
      ...(sourceSha256 && { sourceSha256 })
    });

    const baseFile = f.versions?.[verKey]?.file;
    let dims = null;
    if (typeof baseFile === 'string' && baseFile) {
      try {
        const meta = await sharp(baseFile, { failOn: 'error' }).metadata();
        if (Number.isInteger(meta.width) && meta.width > 0 && Number.isInteger(meta.height) && meta.height > 0) {
          const canvas = f.regions?.binding?.canvas;
          const matchesBinding = !fromDraft || !canvas ||
            (meta.width === canvas.width && meta.height === canvas.height);
          if (matchesBinding) dims = { width: meta.width, height: meta.height };
        }
      } catch {
        dims = null;
      }
    }

    const frameMasks = [];
    let maskUnavailable = false;
    if (dims && objects.length) {
      for (const obj of objects) {
        const rel = `masks/f${String(seq).padStart(4, '0')}-obj${String(obj.id).padStart(2, '0')}.png`;
        const outPath = join(outDir, ...rel.split('/'));
        const sha256 = await renderMaskPng16(obj, dims.width, dims.height, outPath);
        frameMasks.push({ id: obj.id, file: rel, sha256 });
        manifestFiles.push(await fileEntry(outDir, rel));
        maskCount++;
      }
    } else if (objects.length) {
      maskUnavailable = true;
    }

    frames.push({
      frameId: plan.frameId,
      label,
      baseVersion,
      baseSha256,
      sourceSha256,
      draftRev,
      objectCount: objects.length,
      paramSummary: summarizeNumericParams(plan.globalParams, objects),
      deliveryMode: plan.lightroom.recommendedDelivery,
      rollbackPoint: {
        draftRev,
        choice: verKey,
        hasRegions: Boolean(Array.isArray(f.regions?.objects) && f.regions.objects.length > 0)
      },
      failureReasons: sanitizeFailureCodes(f, verKey),
      masks: frameMasks,
      ...(maskUnavailable && { maskUnavailable: true })
    });
  }

  const burstSummary = summarizeBurstBatches(project?.burstBatches);
  const genre = typeof project?.genre === 'string' && SAFE_CODE_RE.test(project.genre)
    ? project.genre
    : 'general';
  const created = new Date().toISOString();

  const archiveData = {
    schema: REGION_ARCHIVE_SCHEMA,
    created,
    genre,
    frameCount: frames.length,
    maskCount,
    frames,
    ...(burstSummary && { burstSummary })
  };

  const archiveDataJson = JSON.stringify(archiveData, null, 2) + '\n';
  await writeFile(join(outDir, 'archive-data.json'), archiveDataJson, { encoding: 'utf8', flag: 'wx' });
  manifestFiles.unshift({
    path: 'archive-data.json',
    sha256: sha256Text(archiveDataJson),
    bytes: Buffer.byteLength(archiveDataJson, 'utf8')
  });

  const manifest = {
    schema: REGION_ARCHIVE_SCHEMA,
    created,
    frameCount: frames.length,
    maskCount,
    files: manifestFiles
  };
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(join(outDir, 'archive-manifest.json'), manifestJson, { encoding: 'utf8', flag: 'wx' });

  return {
    dir: outDir,
    count: frames.length,
    maskCount,
    manifestSha256: sha256Text(manifestJson),
    manifest
  };
}

function traversalError(relPath) {
  return Object.assign(Error(`PATH_TRAVERSAL · 非法归档路径: ${String(relPath)}`), { code: 'PATH_TRAVERSAL' });
}

function safeArchivePath(archiveDir, relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':')) {
    throw traversalError(relPath);
  }
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('/')) {
    throw traversalError(relPath);
  }
  const parts = relPath.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    throw traversalError(relPath);
  }
  const base = resolve(archiveDir);
  const full = resolve(base, ...parts);
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw traversalError(relPath);
  }
  return full;
}

async function assertRealInside(realBase, fullPath, relPath) {
  const realFull = await realpath(fullPath);
  const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  if (!realFull.startsWith(prefix)) {
    throw traversalError(relPath);
  }
  return realFull;
}

export async function verifyAndRestoreRegionArchive(archiveDir, opts = {}) {
  const tolerant = opts.corruptTolerance !== false;
  const dirSt = await lstat(archiveDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw traversalError('.');
  const realBase = await realpath(archiveDir);

  const manifestPath = safeArchivePath(archiveDir, 'archive-manifest.json');
  const manSt = await lstat(manifestPath);
  if (manSt.isSymbolicLink() || !manSt.isFile()) throw traversalError('archive-manifest.json');
  await assertRealInside(realBase, manifestPath, 'archive-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest || manifest.schema !== REGION_ARCHIVE_SCHEMA || !Array.isArray(manifest.files)) {
    throw Error(`不支持的归档格式 / Unsupported archive schema`);
  }

  const missingFiles = [];
  const hashMismatches = [];
  const corruptMasks = [];
  const maskPaths = new Set();
  const checkedPaths = new Set();

  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw traversalError(entry?.path);
    }
    const full = safeArchivePath(archiveDir, entry.path);
    checkedPaths.add(entry.path);
    const isMask = entry.path.startsWith('masks/');
    if (isMask) maskPaths.add(entry.path);

    let st;
    try {
      st = await lstat(full);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        missingFiles.push(entry.path);
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw traversalError(entry.path);
    }
    await assertRealInside(realBase, full, entry.path);

    const buf = await readFile(full);
    const actualSha = sha256Buf(buf);
    if (actualSha !== entry.sha256.toLowerCase()) {
      hashMismatches.push({ path: entry.path, expected: entry.sha256, actual: actualSha });
    }

    if (isMask) {
      try {
        const meta = await sharp(buf, { failOn: 'error' }).metadata();
        if (meta.format !== 'png' || !meta.width || !meta.height || meta.channels !== 4 || meta.depth !== 'ushort') {
          corruptMasks.push(entry.path);
        }
      } catch {
        corruptMasks.push(entry.path);
      }
    }
  }

  if (!checkedPaths.has('archive-data.json')) {
    hashMismatches.push({ path: 'archive-data.json', expected: 'listed', actual: 'unlisted' });
  }

  let data = null;
  const dataPath = safeArchivePath(archiveDir, 'archive-data.json');
  try {
    const dataSt = await lstat(dataPath);
    if (dataSt.isSymbolicLink() || !dataSt.isFile()) throw traversalError('archive-data.json');
    await assertRealInside(realBase, dataPath, 'archive-data.json');
    data = JSON.parse(await readFile(dataPath, 'utf8'));
    if (!data || data.schema !== REGION_ARCHIVE_SCHEMA || !Array.isArray(data.frames)) {
      hashMismatches.push({ path: 'archive-data.json', expected: REGION_ARCHIVE_SCHEMA, actual: String(data?.schema || 'invalid') });
      data = null;
    }
  } catch (err) {
    if (err?.code === 'PATH_TRAVERSAL') throw err;
    if (err?.code === 'ENOENT') {
      if (!missingFiles.includes('archive-data.json')) missingFiles.push('archive-data.json');
    } else {
      hashMismatches.push({ path: 'archive-data.json', expected: 'valid-json', actual: 'corrupt-json' });
    }
  }

  const rollbackPoints = [];
  if (Array.isArray(data?.frames)) {
    for (const f of data.frames) {
      rollbackPoints.push({
        frameId: f.frameId,
        label: f.label,
        ...(f.rollbackPoint || {})
      });
      if (!Array.isArray(f.masks)) continue;
      for (const m of f.masks) {
        if (!m || typeof m.file !== 'string' || !m.file.startsWith('masks/') || typeof m.sha256 !== 'string' || !SHA256_RE.test(m.sha256)) {
          hashMismatches.push({ path: String(m?.file || 'mask'), expected: 'valid-mask-entry', actual: 'invalid' });
          continue;
        }
        const full = safeArchivePath(archiveDir, m.file);
        maskPaths.add(m.file);
        if (checkedPaths.has(m.file)) continue;
        try {
          const st = await lstat(full);
          if (st.isSymbolicLink() || !st.isFile()) throw traversalError(m.file);
          await assertRealInside(realBase, full, m.file);
          const buf = await readFile(full);
          const actualSha = sha256Buf(buf);
          if (actualSha !== m.sha256.toLowerCase()) {
            hashMismatches.push({ path: m.file, expected: m.sha256, actual: actualSha });
          }
          const meta = await sharp(buf, { failOn: 'error' }).metadata();
          if (meta.format !== 'png' || !meta.width || !meta.height || meta.channels !== 4 || meta.depth !== 'ushort') {
            if (!corruptMasks.includes(m.file)) corruptMasks.push(m.file);
          }
        } catch (err) {
          if (err?.code === 'PATH_TRAVERSAL') throw err;
          if (err?.code === 'ENOENT') {
            if (!missingFiles.includes(m.file)) missingFiles.push(m.file);
          } else if (!corruptMasks.includes(m.file)) {
            corruptMasks.push(m.file);
          }
        }
      }
    }
  }

  const ok = missingFiles.length === 0 && hashMismatches.length === 0 && corruptMasks.length === 0;
  if (!ok && !tolerant) {
    throw Error(`归档校验失败 / Archive verification failed (missing=${missingFiles.length}, mismatch=${hashMismatches.length}, corrupt=${corruptMasks.length})`);
  }

  return {
    ok,
    schema: manifest.schema,
    relocatedSafe: true,
    frameCount: Array.isArray(data?.frames) ? data.frames.length : 0,
    maskCount: maskPaths.size,
    missingFiles,
    hashMismatches,
    corruptMasks,
    rollbackPoints
  };
}
