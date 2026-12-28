// studio/ui/delivery.js
import { BRANDS, parseCamera } from './brands.js';

const SIZES = [0, 3840, 2048, 1080];
const POSITIONS = [
  ['bottom-right', '右下角', 'Bottom Right'],
  ['bottom-left', '左下角', 'Bottom Left'],
  ['top-right', '右上角', 'Top Right'],
  ['top-left', '左上角', 'Top Left'],
  ['bottom-center', '底部居中', 'Bottom Center'],
];

// Allow an empty selection while browsing. Never substitute another photographer's asset.
export function reconcileWatermark(prefs, watermarks = []) {
  if (!prefs.wmId || watermarks.some(w => w.id === prefs.wmId)) return prefs;
  return { ...prefs, wmEnabled: false, wmId: '' };
}

export function deliveryPanel({ rows, prefs, lang, btn, esc, preview, firstFrame, watermarks = [] }) {
  const t = (zh, en) => (lang === 'en' ? en : zh);
  const list = Array.isArray(rows) ? rows : [];
  const ready = list.filter((r) => r?.ready).length;
  const allReady = list.length > 0 && ready === list.length;
  const picked = new Set((prefs?.sizes ?? []).filter((s) => SIZES.includes(s)));
  const border = Boolean(prefs?.border);
  const info = border && Boolean(prefs?.info);
  const brandIcon = prefs?.brandIcon || 'auto';
  const cameraLabel = prefs?.cameraLabel || '';
  const wmEnabled = Boolean(prefs?.wmEnabled);
  const wmList = Array.isArray(watermarks) ? watermarks : [];
  const activeWm = wmList.find((w) => w.id === prefs?.wmId);
  const wmId = activeWm?.id || '';
  const wmPos = prefs?.wmPos || 'bottom-right';
  const wmScale = Number(prefs?.wmScale ?? 18);
  const wmOpacity = Number(prefs?.wmOpacity ?? 80);

  const jpgCount = list.length * picked.size;
  const maxLong = list.reduce((m, r) => Math.max(m, r?.width || 0, r?.height || 0), 0);
  const disabled = !allReady || !picked.size || (wmEnabled && !wmId);

  const detected = parseCamera(firstFrame?.camera);
  const autoHint = detected.recognized
    ? `${detected.brand}${detected.model ? ' · ' + detected.model : ''}`
    : detected.model || t('未识别机型', 'Unrecognized');

  const sizeBoxes = SIZES.map((s) => {
    const label = s === 0 ? t('原尺寸', 'Original') : `${s}px`;
    const checked = picked.has(s) ? ' checked' : '';
    return `<label class="dc-chip"><input type="checkbox" name="deliverySize_${s}" data-size="${s}"${checked}><span>${label}</span></label>`;
  }).join('');

  const iconOptions = [
    `<option value="auto"${brandIcon === 'auto' ? ' selected' : ''}>${esc(t(`自动匹配（${autoHint}）`, `Auto (${autoHint})`))}</option>`,
    `<option value="camera"${brandIcon === 'camera' ? ' selected' : ''}>${esc(t('通用相机图标', 'Generic Camera Icon'))}</option>`,
    `<option value="none"${brandIcon === 'none' ? ' selected' : ''}>${esc(t('无图标（仅显示文字）', 'No Icon (Text Only)'))}</option>`,
    ...BRANDS.map((b) => `<option value="${esc(b.id)}"${brandIcon === b.id ? ' selected' : ''}>${esc(b.label)}</option>`),
  ].join('');

  const modelPlaceholder = detected.model
    ? t(`留空自动识别：${detected.model}`, `Auto: ${detected.model}`)
    : t('未识别机型，可自由输入（如 Z f / Q3）', 'Unrecognized — enter camera model');

  const wmOptions = wmList.length
    ? `<option value="">${t('请选择要使用的标识', 'Choose a watermark')}</option>` +
      wmList.map((w) => `<option value="${esc(w.id)}"${wmId === w.id ? ' selected' : ''}>${esc(w.name)}${esc(w.ext)}</option>`).join('')
    : `<option value="">${esc(t('尚未上传标识，请先点击右侧上传', 'No watermark uploaded yet'))}</option>`;

  const posOptions = POSITIONS.map(
    ([val, zh, en]) => `<option value="${val}"${wmPos === val ? ' selected' : ''}>${esc(t(zh, en))}</option>`
  ).join('');

  const statusText = !list.length
    ? t('未选中任何照片', 'No frames selected')
    : allReady
      ? t(`全部就绪（${ready}/${list.length} 帧）`, `All ready (${ready}/${list.length} frames)`)
      : t(`已就绪 ${ready}/${list.length} 帧，请先补齐导出`, `${ready}/${list.length} ready · Export missing picks first`);

  const estText = t(
    `预计生成 ${jpgCount} 张 JPG（${list.length} 帧 × ${picked.size} 规格）+ 1 份清单`,
    `${jpgCount} JPEGs (${list.length} frames × ${picked.size} sizes) + 1 manifest`
  );

  const previewHtml = preview
    ? `<img class="dc-img" src="${esc(String(preview))}" alt="${esc(t('首张就绪帧真实预览', 'Live preview of first ready frame'))}">`
    : `<div class="dc-empty">${t('补齐导出后可预览第一张照片', 'No ready frame preview yet')}</div>`;

  return `<section class="panel dc-wrap">
  <div class="dc-left">
    <div class="dc-head">
      <h3 class="dc-title">${t('专业批次交付', 'Professional Delivery')}</h3>
      <span class="dc-stat${allReady ? ' dc-ok' : ''}">${esc(statusText)}</span>
    </div>
    <div class="dc-group">
      <div class="dc-label">${t('输出长边（可多选，仅缩小不放大）', 'Long Edge (multi-select, never upscaled)')}${maxLong ? ` · ${t('当前最大', 'Max')} ${maxLong}px` : ''}</div>
      <div class="dc-sizes">${sizeBoxes}</div>
    </div>
    <div class="dc-group dc-opts">
      <label class="dc-opt"><input type="checkbox" id="borderOpt" name="borderOpt"${border ? ' checked' : ''}><span>${t('柔焦背景 · 圆角投影', 'Blurred backdrop with rounded corners')}</span></label>
      <label class="dc-opt${border ? '' : ' dc-off'}"><input type="checkbox" id="infoOpt" name="infoOpt"${info ? ' checked' : ''}${border ? '' : ' disabled'}><span>${t('在边框下方显示相机与拍摄参数', 'Print camera and exposure below the photo')}</span></label>
      ${info ? `<div class="dc-sub">
        <label class="dc-field"><span>${t('品牌图标', 'Brand Icon')}</span><select id="brandIconOpt" name="brandIconOpt">${iconOptions}</select></label>
        <label class="dc-field"><span>${t('机型文字', 'Camera Model')}</span><input id="cameraLabelOpt" name="cameraLabelOpt" type="text" maxlength="64" value="${esc(cameraLabel)}" placeholder="${esc(modelPlaceholder)}"></label>
      </div>` : ''}
    </div>
    <div class="dc-group dc-opts">
      <label class="dc-opt"><input type="checkbox" id="wmEnabledOpt" name="wmEnabledOpt"${wmEnabled ? ' checked' : ''}><span>${t('叠加摄影标识水印（默认关闭）', 'Overlay signature watermark (off by default)')}</span></label>
      ${btn('uploadWatermark', t('上传 PNG / SVG', 'Upload PNG / SVG'))}
      ${wmEnabled ? `<div class="dc-sub">
        <div class="dc-row">
          <select id="wmIdOpt" name="wmIdOpt" aria-label="${esc(t('选择摄影标识水印', 'Signature watermark'))}"${wmList.length ? '' : ' disabled'}>${wmOptions}</select>
          ${wmId ? btn('deleteWatermark', t('删除', 'Delete'), 'danger', `data-value="${esc(wmId)}"`) : ''}
        </div>
        <div class="dc-row dc-grid3">
          <label class="dc-field"><span>${t('位置', 'Position')}</span><select id="wmPosOpt" name="wmPosOpt">${posOptions}</select></label>
          <label class="dc-field"><span>${t('大小', 'Size')} ${wmScale}%</span><input id="wmScaleOpt" name="wmScaleOpt" type="range" min="6" max="40" step="1" value="${wmScale}"></label>
          <label class="dc-field"><span>${t('不透明度', 'Opacity')} ${wmOpacity}%</span><input id="wmOpacityOpt" name="wmOpacityOpt" type="range" min="10" max="100" step="5" value="${wmOpacity}"></label>
        </div>
      </div>` : ''}
    </div>
    <ul class="dc-notes">
      <li>${t('尺寸仅缩小不放大，原图不足目标长边时保持原尺寸。', 'No upscaling. Frames smaller than target keep original size.')}</li>
      <li>${t('独立目录、匿名编号，移除 GPS、作者及 EXIF/XMP/IPTC。', 'Anonymous numbered files in an isolated folder. GPS, author and EXIF/XMP/IPTC removed.')}</li>
      <li>${t('画面已有文字仍会保留；勾选拍摄参数或标识水印时将显式印入成片。', 'Existing in-frame text remains; camera info and signature watermark are imprinted only when enabled.')}</li>
    </ul>
    <div class="dc-foot">
      <span class="dc-est">${esc(estText)}</span>
      ${btn('delivery', t('生成交付批次', 'Deliver Batch'), 'primary', disabled ? 'disabled' : '')}
    </div>
  </div>
  <div class="dc-right">
    <div class="dc-stage">${previewHtml}</div>
    <div class="dc-cap">${t('首张就绪照片 · 边框与水印预览', 'Live preview · first ready photo')}</div>
  </div>
</section>`;
}
