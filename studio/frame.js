import sharp from 'sharp';
import { parseCamera, resolveCameraDisplay } from './ui/brands.js';

export { parseCamera, resolveCameraDisplay };

const escXml = (s) =>
  String(s)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtNum = (n) => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? String(Number(v.toFixed(1))) : '';
};

const rawSpec = ({ width, height, channels }) => ({ width, height, channels });

function formatExif(exif) {
  if (!exif || typeof exif !== 'object') return '';
  const parts = [];
  const focal = fmtNum(exif.focal);
  if (focal) parts.push(`${focal}mm`);
  const ap = fmtNum(exif.aperture);
  if (ap) parts.push(`F${ap}`);
  const sh = Number(exif.shutter);
  if (Number.isFinite(sh) && sh > 0) {
    if (sh >= 1) parts.push(`${fmtNum(sh)}s`);
    else {
      const denom = Math.round(1 / sh);
      parts.push(denom > 1 ? `1/${denom}s` : `${fmtNum(sh)}s`);
    }
  }
  const iso = Number(exif.iso);
  if (Number.isFinite(iso) && iso > 0) parts.push(`ISO${Math.round(iso)}`);
  return parts.join('\u00A0\u00A0');
}

const SANS = "Inter, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";

const WORDMARK_STYLE = {
  nikon: { font: SANS, weight: '900', italic: true, scale: 1.2, track: '0' },
  canon: { font: SERIF, weight: '700', italic: false, scale: 1.18, track: '0.02em' },
  sony: { font: SERIF, weight: '700', italic: false, scale: 1.12, track: '0.12em' },
  fujifilm: { font: SANS, weight: '900', italic: false, scale: 1.08, track: '0.06em' },
  'om-system': { font: SANS, weight: '700', italic: false, scale: 1.02, track: '0.08em' },
  olympus: { font: SANS, weight: '800', italic: false, scale: 1.08, track: '0.08em' },
  panasonic: { font: SANS, weight: '900', italic: false, scale: 1.12, track: '0.06em' },
  ricoh: { font: SANS, weight: '900', italic: false, scale: 1.1, track: '0.05em' },
  pentax: { font: SANS, weight: '800', italic: false, scale: 1.08, track: '0.07em' },
  sigma: { font: SANS, weight: '700', italic: false, scale: 1.06, track: '0.14em' },
  dji: { font: SANS, weight: '900', italic: true, scale: 1.2, track: '0.02em' },
  huawei: { font: SANS, weight: '700', italic: false, scale: 1.05, track: '0.1em' },
  vivo: { font: SANS, weight: '800', italic: false, scale: 1.14, track: '0.04em' },
  oppo: { font: SANS, weight: '800', italic: false, scale: 1.1, track: '0.08em' },
  insta360: { font: SANS, weight: '800', italic: false, scale: 1.08, track: '0.02em' },
};

function buildEmblemSvg(iconId, h) {
  const s = Math.max(12, Math.round(h));
  if (iconId === 'leica') {
    const r = s / 2;
    const fs = Math.max(7, Math.round(s * 0.34));
    return {
      w: s,
      h: s,
      svg: Buffer.from(
        `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" xmlns="http://www.w3.org/2000/svg">` +
        `<circle cx="${r}" cy="${r}" r="${(r - 0.5).toFixed(1)}" fill="#d8232a"/>` +
        `<text x="${r}" y="${(r + fs * 0.34).toFixed(1)}" text-anchor="middle" font-family="${SERIF}" font-style="italic" font-weight="700" font-size="${fs}" fill="#ffffff">Leica</text>` +
        `</svg>`
      ),
    };
  }
  if (iconId === 'hasselblad') {
    const w = s;
    const sw = Math.max(1.6, s * 0.11).toFixed(1);
    return {
      w,
      h: s,
      svg: Buffer.from(
        `<svg width="${w}" height="${s}" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">` +
        `<g fill="none" stroke="rgba(0,0,0,0.45)" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" transform="translate(0,0.8)">` +
        `<path d="M5 4v16M19 4v16M5 12h14M9 4l3 4 3-4"/></g>` +
        `<g fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">` +
        `<path d="M5 4v16M19 4v16M5 12h14M9 4l3 4 3-4"/></g></svg>`
      ),
    };
  }
  if (iconId === 'xiaomi') {
    const r = Math.max(3, Math.round(s * 0.24));
    const fs = Math.max(7, Math.round(s * 0.5));
    return {
      w: s,
      h: s,
      svg: Buffer.from(
        `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" xmlns="http://www.w3.org/2000/svg">` +
        `<rect x="0.5" y="0.5" width="${s - 1}" height="${s - 1}" rx="${r}" ry="${r}" fill="#ff6900"/>` +
        `<text x="${s / 2}" y="${(s * 0.68).toFixed(1)}" text-anchor="middle" font-family="${SANS}" font-weight="800" font-size="${fs}" fill="#ffffff">mi</text>` +
        `</svg>`
      ),
    };
  }
  if (iconId === 'gopro') {
    const w = Math.round(s * 1.45);
    const cell = Math.max(2, Math.round(s * 0.24));
    const gap = Math.max(1, Math.round(cell * 0.35));
    const total = cell * 4 + gap * 3;
    const x0 = Math.round((w - total) / 2);
    const y0 = Math.round((s - cell) / 2);
    const fills = ['#ffffff', '#39b4e6', '#0072c6', '#ffffff'];
    const rects = fills.map((c, i) => `<rect x="${x0 + i * (cell + gap)}" y="${y0}" width="${cell}" height="${cell}" rx="1" fill="${c}"/>`).join('');
    return {
      w,
      h: s,
      svg: Buffer.from(`<svg width="${w}" height="${s}" xmlns="http://www.w3.org/2000/svg">${rects}</svg>`),
    };
  }
  if (iconId === 'apple') {
    const w = s;
    return {
      w,
      h: s,
      svg: Buffer.from(
        `<svg width="${w}" height="${s}" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">` +
        `<g fill="none" stroke="rgba(0,0,0,0.45)" stroke-width="1.9" transform="translate(0,0.7)">` +
        `<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.6"/></g>` +
        `<g fill="none" stroke="#ffffff" stroke-width="1.9">` +
        `<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.6"/></g></svg>`
      ),
    };
  }
  if (iconId === 'camera') {
    const w = Math.round(s * 1.24);
    return {
      w,
      h: s,
      svg: Buffer.from(
        `<svg width="${w}" height="${s}" viewBox="0 0 28 22" xmlns="http://www.w3.org/2000/svg">` +
        `<g fill="none" stroke="rgba(0,0,0,0.48)" stroke-width="2" stroke-linejoin="round" transform="translate(0,0.7)">` +
        `<path d="M3 6.5h4.2l1.8-2.8h10l1.8 2.8H25a1.5 1.5 0 0 1 1.5 1.5v10A1.5 1.5 0 0 1 25 19.5H3A1.5 1.5 0 0 1 1.5 18V8A1.5 1.5 0 0 1 3 6.5Z"/>` +
        `<circle cx="14" cy="13" r="4"/></g>` +
        `<g fill="none" stroke="#ffffff" stroke-width="2" stroke-linejoin="round">` +
        `<path d="M3 6.5h4.2l1.8-2.8h10l1.8 2.8H25a1.5 1.5 0 0 1 1.5 1.5v10A1.5 1.5 0 0 1 25 19.5H3A1.5 1.5 0 0 1 1.5 18V8A1.5 1.5 0 0 1 3 6.5Z"/>` +
        `<circle cx="14" cy="13" r="4"/></g></svg>`
      ),
    };
  }
  return null;
}

// Sample the actual footer after the shadow has been composited, before enlarging.
function captionPalette({ data, info: { width, height, channels } }, bottomRatio) {
  const top = Math.floor(height * (1 - bottomRatio * 0.78));
  const dx = Math.max(1, Math.floor(width / 60));
  const dy = Math.max(1, Math.floor((height - top) / 12));
  const linear = c => c <= 10 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4;
  let sum = 0, count = 0;
  for (let y = top; y < height; y += dy) {
    for (let x = Math.floor(width * 0.26); x < width * 0.74; x += dx) {
      const i = (y * width + x) * channels;
      sum += 0.2126 * linear(data[i]) + 0.7152 * linear(data[i + 1]) + 0.0722 * linear(data[i + 2]);
      count++;
    }
  }
  return sum / count > 0.20
    ? { ink: '#111827', sub: '#1c2430', shadow: 'rgba(255,255,255,0.35)' }
    : { ink: '#ffffff', sub: 'rgba(255,255,255,0.95)', shadow: 'rgba(0,0,0,0.48)' };
}

async function buildInfoLayers(W, botH, yOffset, frame, { brandIcon, cameraLabel, ink, sub, shadow }) {
  if (W < 16 || botH < 12) return [];
  const { iconId, brand, model } = resolveCameraDisplay(frame, { brandIcon, cameraLabel });
  const line2 = formatExif(frame?.exif);
  const emblem = iconId !== 'none' ? buildEmblemSvg(iconId, Math.max(12, Math.round(botH * 0.27))) : null;
  const showBrandWord = Boolean(brand && (!emblem || iconId === 'hasselblad' || iconId === 'gopro'));
  const has1 = Boolean(emblem || showBrandWord || model);
  const has2 = Boolean(line2);
  if (!has1 && !has2) return [];

  const fitSize = (textLen, base) => {
    const maxW = W * 0.86;
    const est = Math.max(1, textLen) * base * 0.62;
    return Math.max(6, Math.round(est > maxW ? base * (maxW / est) : base));
  };

  const line1Len = (emblem ? 3 : 0) + (showBrandWord ? brand.length + 1 : 0) + model.length;
  const fs1 = fitSize(line1Len, Math.max(8, Math.round(botH * 0.21)));
  const fs2 = fitSize(line2.length, Math.max(7, Math.round(botH * 0.165)));
  const y1 = has2 ? Math.round(botH * 0.49) : Math.round(botH * 0.56);
  const y2 = has1 ? Math.round(botH * 0.80) : Math.round(botH * 0.56);
  const dy1 = Math.max(1, Math.round(fs1 * 0.06));
  const dy2 = Math.max(1, Math.round(fs2 * 0.08));
  const gap = Math.max(5, Math.round(fs1 * 0.46));

  const layers = [];

  if (emblem) {
    const emH = Math.max(12, Math.round(fs1 * (iconId === 'leica' ? 1.42 : iconId === 'camera' ? 1.05 : 1.24)));
    const badge = buildEmblemSvg(iconId, emH);
    const labelText = [showBrandWord ? brand : '', model].filter(Boolean).join('\u00A0\u00A0');
    let textImg = null;
    let textW = 0;
    if (labelText) {
      const padX = 8;
      const tmpW = Math.min(W, Math.max(64, Math.round(labelText.length * fs1 * 1.15) + padX * 2));
      const tmpH = Math.max(24, Math.round(fs1 * 1.8));
      const baseY = Math.round(tmpH * 0.72);
      const tSvg = Buffer.from(
        `<svg width="${tmpW}" height="${tmpH}" xmlns="http://www.w3.org/2000/svg">` +
        `<text x="${padX}" y="${baseY + dy1}" font-family="${SANS}" font-weight="500" font-size="${fs1}" fill="${shadow}">${escXml(labelText)}</text>` +
        `<text x="${padX}" y="${baseY}" font-family="${SANS}" font-weight="500" font-size="${fs1}" fill="${ink}">${escXml(labelText)}</text>` +
        `</svg>`
      );
      const trimmed = await sharp(tSvg).trim().raw().toBuffer({ resolveWithObject: true });
      textImg = trimmed;
      textW = trimmed.info.width;
    }
    const totalW = badge.w + (textW ? gap + textW : 0);
    const startX = Math.max(0, Math.round((W - totalW) / 2));
    const rowCenterY = yOffset + Math.round(y1 - fs1 * 0.34);
    layers.push({
      input: badge.svg,
      left: startX,
      top: Math.max(yOffset, Math.round(rowCenterY - badge.h / 2)),
    });
    if (textImg) {
      layers.push({
        input: textImg.data,
        raw: rawSpec(textImg.info),
        left: Math.min(W - textImg.info.width, startX + badge.w + gap),
        top: Math.max(yOffset, Math.round(rowCenterY - textImg.info.height / 2)),
      });
    }
  } else if (has1) {
    const st = WORDMARK_STYLE[iconId] ?? { font: SANS, weight: '800', italic: false, scale: 1.12, track: '0.02em' };
    const spans1 = [
      showBrandWord
        ? `<tspan font-family="${st.font}" font-weight="${st.weight}" font-size="${Math.round(fs1 * st.scale)}"${st.italic ? ' font-style="italic"' : ''}${st.track !== '0' ? ` letter-spacing="${st.track}"` : ''}>${escXml(brand)}</tspan>`
        : '',
      model
        ? `<tspan font-family="${SANS}" font-weight="500" font-style="normal"${showBrandWord ? ` dx="${gap}"` : ''}>${escXml(model)}</tspan>`
        : '',
    ].join('');
    const row1Svg = Buffer.from(
      `<svg width="${W}" height="${botH}" xmlns="http://www.w3.org/2000/svg">` +
      `<text x="${W / 2}" y="${y1 + dy1}" text-anchor="middle" font-family="${SANS}" font-size="${fs1}" fill="${shadow}">${spans1}</text>` +
      `<text x="${W / 2}" y="${y1}" text-anchor="middle" font-family="${SANS}" font-size="${fs1}" fill="${ink}">${spans1}</text>` +
      `</svg>`
    );
    layers.push({ input: row1Svg, left: 0, top: yOffset });
  }

  if (has2) {
    const row2Svg = Buffer.from(
      `<svg width="${W}" height="${botH}" xmlns="http://www.w3.org/2000/svg">` +
      `<text x="${W / 2}" y="${y2 + dy2}" text-anchor="middle" font-family="${SANS}" font-size="${fs2}" letter-spacing="0.03em" fill="${shadow}">${escXml(line2)}</text>` +
      `<text x="${W / 2}" y="${y2}" text-anchor="middle" font-family="${SANS}" font-size="${fs2}" letter-spacing="0.03em" fill="${sub}">${escXml(line2)}</text>` +
      `</svg>`
    );
    layers.push({ input: row2Svg, left: 0, top: yOffset });
  }

  return layers;
}

async function prepareWatermarkLayer(targetW, targetH, wm) {
  if (!wm?.file || targetW < 16 || targetH < 12) return null;
  const scale = Math.min(40, Math.max(6, Number(wm.scale ?? 18)));
  const opacity = Math.min(100, Math.max(10, Number(wm.opacity ?? 80))) / 100;
  const maxW = Math.min(targetW, Math.max(16, Math.round(targetW * (scale / 100))));
  const maxH = Math.min(targetH, Math.max(12, Math.round(targetH * 0.32)));
  const raw = await sharp(wm.file, { failOn: 'error', density: 300 })
    .resize(maxW, maxH, { fit: 'inside', withoutEnlargement: false })
    .ensureAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const data = Buffer.from(raw.data);
  if (opacity < 1) {
    for (let i = 3; i < data.length; i += 4) {
      data[i] = Math.round(data[i] * opacity);
    }
  }
  const wmW = raw.info.width;
  const wmH = raw.info.height;
  if (wmW > targetW || wmH > targetH) return null;
  const pad = Math.max(6, Math.round(Math.min(targetW, targetH) * 0.04));
  const pos = wm.position || 'bottom-right';
  let left = targetW - wmW - pad;
  let top = targetH - wmH - pad;
  if (pos === 'bottom-left') { left = pad; top = targetH - wmH - pad; }
  else if (pos === 'top-right') { left = targetW - wmW - pad; top = pad; }
  else if (pos === 'top-left') { left = pad; top = pad; }
  else if (pos === 'bottom-center') { left = Math.round((targetW - wmW) / 2); top = targetH - wmH - pad; }

  return {
    input: data,
    raw: rawSpec(raw.info),
    left: Math.max(0, Math.min(targetW - wmW, left)),
    top: Math.max(0, Math.min(targetH - wmH, top)),
  };
}

export async function renderJpeg(
  input,
  output,
  frame,
  { longEdge = 0, border = false, info = false, brandIcon = 'auto', cameraLabel = '', watermark = null } = {}
) {
  const meta = await sharp(input, { failOn: 'error' }).metadata();
  const srcW = meta.autoOrient?.width ?? meta.width;
  const srcH = meta.autoOrient?.height ?? meta.height;
  if (!srcW || !srcH) throw new Error('unreadable source image');

  const srcLong = Math.max(srcW, srcH);
  const scale = longEdge > 0 && longEdge < srcLong ? longEdge / srcLong : 1;
  const W = Math.max(1, Math.round(srcW * scale));
  const H = Math.max(1, Math.round(srcH * scale));
  const jpegOpts = { quality: 96, chromaSubsampling: '4:4:4' };

  if (!border) {
    let pipe = sharp(input, { failOn: 'error' }).autoOrient().removeAlpha().toColourspace('srgb');
    if (W !== srcW || H !== srcH) pipe = pipe.resize(W, H, { fit: 'fill', kernel: 'lanczos3' });
    const wmLayer = await prepareWatermarkLayer(W, H, watermark);
    if (wmLayer) pipe = pipe.composite([wmLayer]);
    pipe = pipe.withIccProfile('srgb').jpeg(jpegOpts);
    return output ? pipe.toFile(output) : pipe.toBuffer();
  }

  const S = Math.min(W, H);
  const camDisplay = resolveCameraDisplay(frame, { brandIcon, cameraLabel });
  const hasCamText = Boolean(camDisplay.brand || camDisplay.model || (camDisplay.iconId !== 'none' && camDisplay.iconId !== 'auto'));
  const showInfo = Boolean(info && S >= 180 && (hasCamText || formatExif(frame?.exif)));
  const side = Math.round(S * 0.06);
  const top = Math.round(S * 0.06);
  const bottom = showInfo ? Math.round(S * 0.12) : top;
  const availW = Math.max(1, W - side * 2);
  const availH = Math.max(1, H - top - bottom);
  const fit = Math.min(availW / W, availH / H);
  const w = Math.max(1, Math.min(availW, Math.round(W * fit)));
  const h = Math.max(1, Math.min(availH, Math.round(H * fit)));
  const x = Math.round((W - w) / 2);
  const y = top + Math.round((availH - h) / 2);
  const r = Math.min(Math.round(S * 0.026), Math.floor(Math.min(w, h) / 2));

  const bgScale = Math.min(1, 600 / Math.max(W, H));
  const bgW = Math.max(1, Math.round(W * bgScale));
  const bgH = Math.max(1, Math.round(H * bgScale));
  const bgSigma = Math.max(0.3, Math.min(32, Math.min(bgW, bgH) * 0.06));

  const bgPromise = sharp(input, { failOn: 'error' })
    .autoOrient()
    .removeAlpha()
    .toColourspace('srgb')
    .resize(bgW, bgH, { fit: 'fill' })
    .blur(bgSigma)
    .modulate({ brightness: 0.96 })
    .withIccProfile('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const mainPromise = (async () => {
    const wmLayer = await prepareWatermarkLayer(w, h, watermark);
    const mainPipe = sharp(input, { failOn: 'error' })
      .autoOrient()
      .resize(w, h, { fit: 'fill', kernel: 'lanczos3' })
      .toColourspace('srgb')
      .ensureAlpha();
    const ops = [];
    if (wmLayer) ops.push(wmLayer);
    if (r > 0) {
      const mask = Buffer.from(
        `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect width="${w}" height="${h}" rx="${r}" ry="${r}" fill="#fff"/></svg>`
      );
      ops.push({ input: mask, blend: 'dest-in' });
    }
    if (ops.length) mainPipe.composite(ops);
    return mainPipe.withIccProfile('srgb').raw().toBuffer({ resolveWithObject: true });
  })();

  const shadowPromise = (async () => {
    if (W < 8 || H < 8) return null;
    const shScale = bgScale;
    const sw = Math.max(1, Math.round(W * shScale));
    const sh = Math.max(1, Math.round(H * shScale));
    const sx = (x * shScale).toFixed(2);
    const sy = ((y + S * 0.014) * shScale).toFixed(2);
    const srw = Math.max(1, w * shScale).toFixed(2);
    const srh = Math.max(1, h * shScale).toFixed(2);
    const sr = Math.min(r * shScale, Math.min(w, h) * shScale * 0.5).toFixed(2);
    const shSigma = Math.max(0.3, Math.min(28, S * 0.028 * shScale));
    const svg = Buffer.from(
      `<svg width="${sw}" height="${sh}" xmlns="http://www.w3.org/2000/svg"><rect x="${sx}" y="${sy}" width="${srw}" height="${srh}" rx="${sr}" ry="${sr}" fill="#ffffff"/></svg>`
    );
    const alpha = await sharp(svg).extractChannel(3).blur(shSigma).raw().toBuffer({ resolveWithObject: true });
    const rgba = Buffer.alloc(alpha.info.width * alpha.info.height * 4);
    for (let i = 0, p = 0; i < alpha.data.length; i++, p += 4) {
      rgba[p] = 10;
      rgba[p + 1] = 12;
      rgba[p + 2] = 16;
      rgba[p + 3] = Math.round(alpha.data[i] * 0.60);
    }
    return { data: rgba, info: { width: alpha.info.width, height: alpha.info.height, channels: 4 } };
  })();

  const [bg, main, shadow] = await Promise.all([bgPromise, mainPromise, shadowPromise]);
  const bgLayers = [];
  if (shadow) bgLayers.push({ input: shadow.data, raw: rawSpec(shadow.info), left: 0, top: 0 });
  // Blur on the small canvas first. Sharp applies just one resize per pipeline.
  const backdrop = await sharp(bg.data, { raw: rawSpec(bg.info) })
    .composite(bgLayers)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const layers = [{ input: main.data, raw: rawSpec(main.info), left: x, top: y }];

  if (showInfo) {
    const botH = H - (y + h);
    const infoLayers = await buildInfoLayers(W, botH, y + h, frame, {
      brandIcon, cameraLabel, ...captionPalette(backdrop, botH / H),
    });
    layers.push(...infoLayers);
  }

  const out = sharp(backdrop.data, { raw: rawSpec(backdrop.info) })
    .resize(W, H, { fit: 'fill', kernel: 'cubic' })
    .composite(layers)
    .toColourspace('srgb')
    .withIccProfile('srgb')
    .jpeg(jpegOpts);
  return output ? out.toFile(output) : out.toBuffer();
}
