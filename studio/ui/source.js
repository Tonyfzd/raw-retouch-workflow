const NATIVE_DECODERS = new Set(['libraw-wasm', 'libraw-cli']);
const DNG_BRIDGE_DECODERS = new Set(['adobe-dng+libraw-wasm', 'adobe-dng+libraw-cli', 'dng-bridge']);

const defaultEsc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const norm = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const cleanText = v => (typeof v === 'string' ? v.trim() : '');

function readDims(v) {
  if (!v || typeof v !== 'object') return null;
  for (const c of [v, v.size, v.dims, v.dimensions]) {
    if (!c || typeof c !== 'object') continue;
    const w = Number(c.width ?? c.w);
    const h = Number(c.height ?? c.h);
    if (Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0) {
      return { width: Math.round(w), height: Math.round(h) };
    }
  }
  return null;
}

const sameDims = (a, b) => Boolean(a && b && a.width === b.width && a.height === b.height);

export function isRawItem(f) {
  if (!f || typeof f !== 'object') return false;
  if (typeof f.raw === 'boolean') return f.raw;
  const k = norm(f.kind);
  return k === 'sensor' || k === 'embedded' || k === 'raw';
}

export function classifyRawDecoder(f) {
  if (!isRawItem(f)) return null;
  const orig = f?.versions?.original;
  if (!orig) return 'none';
  const dec = norm(orig.decoder);
  const rec = norm(f.recovery);
  if (DNG_BRIDGE_DECODERS.has(dec) || ['auto-adobe', 'manual', 'adobe'].includes(rec)) {
    return 'dng-bridge';
  }
  if (rec && rec !== 'libraw-cli') return 'recovered';
  if (NATIVE_DECODERS.has(dec)) return 'native';
  return 'unknown';
}

export function describeSource(f) {
  const raw = isRawItem(f);
  const kind = norm(f?.kind);
  const orig = f?.versions?.original || null;
  const developed = Boolean(orig);
  const scanDims = readDims(f);
  const sensorDims = readDims(f?.sensor);
  const baselineDims = orig ? readDims(orig) : null;
  const camera = cleanText(f?.camera);

  let format = 'other';
  let formatDetail = '';
  let jpegQuality = '';
  let previewKind = null;
  let rawDecode = null;
  let stateKey = 'sourceScanPreview';
  let tone = 'preview';

  if (raw) {
    format = 'raw';
    formatDetail = cleanText(typeof f?.rawCompression === 'string' ? f.rawCompression : f?.rawCompression?.label);
    previewKind = kind === 'embedded' ? 'embedded' : kind === 'sensor' ? 'sensor' : 'unknown';
    rawDecode = classifyRawDecoder(f);
    if (!developed) {
      stateKey = previewKind === 'embedded'
        ? 'sourceRawEmbeddedPreview'
        : previewKind === 'sensor'
          ? 'sourceRawSensorPreview'
          : 'sourceRawPreviewOnly';
      tone = 'preview';
    } else if (rawDecode === 'native') {
      stateKey = 'sourceRawNative';
      tone = 'ok';
    } else if (rawDecode === 'dng-bridge') {
      stateKey = 'sourceRawDngBridge';
      tone = 'bridge';
    } else if (rawDecode === 'recovered') {
      stateKey = 'sourceRawRecovered';
      tone = 'bridge';
    } else {
      stateKey = 'sourceRawUnknownDecoder';
      tone = 'warn';
    }
  } else {
    if (kind === 'jpeg' || kind === 'jpg') {
      format = 'jpeg';
      jpegQuality = cleanText(f?.jpegQuality);
    } else if (kind === 'tiff' || kind === 'tif') {
      format = 'tiff';
    } else {
      format = 'other';
      formatDetail = kind ? kind.toUpperCase() : '';
    }
    stateKey = !developed ? 'sourceScanPreview' : sameDims(baselineDims, scanDims) ? 'sourceBaselineReady' : 'sourceBaselineUnverified';
    tone = !developed ? 'muted' : sameDims(baselineDims, scanDims) ? 'ok' : 'warn';
  }

  const dims = [];
  if (raw) {
    if (developed) {
      if (baselineDims) {
        dims.push({ role: 'baseline', ...baselineDims });
        if (scanDims && !sameDims(scanDims, baselineDims)) dims.push({ role: 'preview', ...scanDims });
      } else {
        if (sensorDims) dims.push({ role: 'sensor', ...sensorDims });
        dims.push({ role: 'baselineUnknown' });
        if (scanDims) dims.push({ role: 'preview', ...scanDims });
      }
    } else {
      if (scanDims) dims.push({ role: 'preview', ...scanDims });
      if (sensorDims && !sameDims(sensorDims, scanDims)) dims.push({ role: 'sensor', ...sensorDims });
    }
  } else if (developed) {
    if (baselineDims) {
      dims.push({ role: 'baseline', ...baselineDims });
      if (scanDims && !sameDims(scanDims, baselineDims)) dims.push({ role: 'source', ...scanDims });
    } else {
      if (scanDims) dims.push({ role: 'source', ...scanDims });
      dims.push({ role: 'baselineUnknown' });
    }
  } else if (scanDims) {
    dims.push({ role: 'source', ...scanDims });
  }

  return {
    raw, format, formatDetail, jpegQuality, previewKind,
    developed, rawDecode, stateKey, tone, camera,
    scanDims, sensorDims, baselineDims, dims
  };
}

export function summarizeSources(items = []) {
  const s = {
    total: 0,
    raw: { total: 0, previewOnly: 0, developed: 0, native: 0, dngBridge: 0, recovered: 0, bridged: 0, unknown: 0 },
    nonRaw: { total: 0, previewOnly: 0, developed: 0, jpeg: 0, tiff: 0, other: 0 }
  };
  for (const f of items || []) {
    if (!f || typeof f !== 'object') continue;
    const d = describeSource(f);
    s.total++;
    if (d.raw) {
      s.raw.total++;
      if (!d.developed) {
        s.raw.previewOnly++;
      } else {
        s.raw.developed++;
        if (d.rawDecode === 'native') s.raw.native++;
        else if (d.rawDecode === 'dng-bridge') { s.raw.dngBridge++; s.raw.bridged++; }
        else if (d.rawDecode === 'recovered') { s.raw.recovered++; s.raw.bridged++; }
        else s.raw.unknown++;
      }
    } else {
      s.nonRaw.total++;
      if (d.developed) s.nonRaw.developed++;
      else s.nonRaw.previewOnly++;
      if (d.format === 'jpeg') s.nonRaw.jpeg++;
      else if (d.format === 'tiff') s.nonRaw.tiff++;
      else s.nonRaw.other++;
    }
  }
  return s;
}

function formatBadgeText(d, t) {
  if (d.format === 'raw') return d.formatDetail ? `${t('sourceRaw')} · ${d.formatDetail}` : t('sourceRaw');
  if (d.format === 'jpeg') return d.jpegQuality ? `${t('sourceJpeg')} ${d.jpegQuality}` : t('sourceJpegUnknown');
  if (d.format === 'tiff') return t('sourceTiff');
  return d.formatDetail || t('sourceUnknownFormat');
}

function dimText(dim, t) {
  if (dim.role === 'baseline') return t('sourceDimBaseline', { w: dim.width, h: dim.height });
  if (dim.role === 'preview') return t('sourceDimPreview', { w: dim.width, h: dim.height });
  if (dim.role === 'source') return t('sourceDimSource', { w: dim.width, h: dim.height });
  if (dim.role === 'sensor') return t('sourceDimSensor', { w: dim.width, h: dim.height });
  return t('sourceDimBaselineUnknown');
}

export function renderSourceMeta(f, t, esc = defaultEsc) {
  const d = describeSource(f);
  const specs = [];
  if (d.camera) specs.push(`<span class="src-spec">${esc(d.camera)}</span>`);
  for (const dim of d.dims) {
    const cls = dim.role === 'preview' || dim.role === 'baselineUnknown' ? 'src-spec src-dim-muted' : 'src-spec';
    specs.push(`<span class="${cls}">${esc(dimText(dim, t))}</span>`);
  }
  return `<div class="source-meta">`
    + `<div class="source-badges">`
    + `<span class="src-badge src-format">${esc(formatBadgeText(d, t))}</span>`
    + `<span class="src-badge src-${d.tone}">${esc(t(d.stateKey))}</span>`
    + `</div>`
    + (specs.length ? `<div class="source-specs">${specs.join('')}</div>` : '')
    + `</div>`;
}

export function renderQueueSourceSummary(items, t, esc = defaultEsc) {
  const s = summarizeSources(items);
  if (!s.total) return '';
  const rows = [];
  if (s.raw.total) {
    const pills = [];
    if (s.raw.native) pills.push(`<span class="src-badge src-ok">${esc(t('queueRawNative', { n: s.raw.native }))}</span>`);
    if (s.raw.dngBridge) pills.push(`<span class="src-badge src-bridge">${esc(t('queueRawDngBridge', { n: s.raw.dngBridge }))}</span>`);
    if (s.raw.recovered) pills.push(`<span class="src-badge src-bridge">${esc(t('queueRawRecovered', { n: s.raw.recovered }))}</span>`);
    if (s.raw.unknown) pills.push(`<span class="src-badge src-warn">${esc(t('queueRawUnknown', { n: s.raw.unknown }))}</span>`);
    if (s.raw.previewOnly) pills.push(`<span class="src-badge src-preview">${esc(t('queueRawPreviewOnly', { n: s.raw.previewOnly }))}</span>`);
    rows.push(`<div class="source-summary-row"><span class="source-summary-label">${esc(t('queueSourceRawLabel'))}</span>${pills.join('')}</div>`);
  }
  if (s.nonRaw.total) {
    const pills = [];
    if (s.nonRaw.jpeg) pills.push(`<span class="src-badge src-format">${esc(t('sourceJpeg'))} ${s.nonRaw.jpeg}</span>`);
    if (s.nonRaw.tiff) pills.push(`<span class="src-badge src-format">${esc(t('sourceTiff'))} ${s.nonRaw.tiff}</span>`);
    if (s.nonRaw.other) pills.push(`<span class="src-badge src-format">${esc(t('queueOtherCount', { n: s.nonRaw.other }))}</span>`);
    const tone = s.nonRaw.developed === s.nonRaw.total ? 'ok' : 'muted';
    pills.push(`<span class="src-badge src-${tone}">${esc(t('queueNonRawBaseline', { done: s.nonRaw.developed, total: s.nonRaw.total }))}</span>`);
    rows.push(`<div class="source-summary-row"><span class="source-summary-label">${esc(t('queueSourceOtherLabel'))}</span>${pills.join('')}</div>`);
  }
  return rows.length ? `<div class="source-summary">${rows.join('')}</div>` : '';
}
