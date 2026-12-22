// Zero-dependency Lightroom Classic / Camera Raw XMP <-> ShibaRAW recipe converter.
// Shared by browser Color Studio and Node.js CLI/tests (no DOM or fs calls).
import { settings, limits } from './color.js';

// Only ShibaRAW interprets this extension. Keep Camera Raw fields interoperable.
const studioNamespace='urn:shibaraw:grade:1';
const framing=['straighten','cropAspect','cropZoom','cropX','cropY'];
const fadeCode=v=>Math.max(1,Math.min(64,Math.round(v*0.0028*255)));

import { genres } from './genres.js';
export const GENRES = [...Object.keys(genres), 'sunset', 'film', 'mono'];
export const DENOISERS = ['original', 'local', 'refine', 'chroma', 'median', 'drunet', 'scunet_onnx', 'guided', 'scunet', 'waifu2x'];

const BAND_MAP = [
  ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['green', 'Green'],
  ['cyan', 'Aqua'], ['blue', 'Blue'], ['purple', 'Purple'], ['magenta', 'Magenta']
];
const cap = s => s[0].toUpperCase() + s.slice(1);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const cleanText = (v, max = 120) => {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
};
const xmlEsc = s => String(s).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
}[c]));
const xmlUnesc = s => String(s).replace(/&(amp|lt|gt|quot|apos);/g, (_, k) => ({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"
}[k]));

function deterministicUuid(seedText) {
  let h1 = 0x811c9dc5, h2 = 0x01000193, h3 = 0x9e3779b1, h4 = 0x85ebca77;
  for (let i = 0; i < seedText.length; i++) {
    const c = seedText.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 2246822519) >>> 0;
    h3 = Math.imul(h3 ^ (c * 31), 3266489917) >>> 0;
    h4 = Math.imul(h4 ^ (c ^ 0x5a), 668265263) >>> 0;
  }
  const hex = (n, len = 8) => n.toString(16).toUpperCase().padStart(len, '0');
  const full = hex(h1) + hex(h2) + hex(h3) + hex(h4);
  return full.slice(0, 32);
}

const signed = n => (n > 0 ? '+' : '') + n;

export function toXmp(inputParams, meta = {}) {
  const s = settings(inputParams);
  const name = cleanText(meta.name || 'ShibaRAW Look', 80) || 'ShibaRAW Look';
  const group = cleanText(meta.group || 'ShibaRAW', 60) || 'ShibaRAW';
  const uuid = deterministicUuid(name + '|' + JSON.stringify(s));
  const attrs = [
    '   crs:PresetType="Normal"',
    '   crs:Cluster=""',
    `   crs:UUID="${uuid}"`,
    '   crs:SupportsAmount2="True"',
    '   crs:SupportsAmount="True"',
    '   crs:SupportsColor="True"',
    '   crs:SupportsMonochrome="True"',
    '   crs:SupportsHighDynamicRange="True"',
    '   crs:SupportsNormalDynamicRange="True"',
    '   crs:SupportsSceneReferred="True"',
    '   crs:SupportsOutputReferred="True"',
    '   crs:RequiresRGBTables="False"',
    '   crs:ProcessVersion="15.4"',
    '   crs:HasSettings="True"'
  ];
  if (s.exposure) attrs.push(`   crs:Exposure2012="${(s.exposure > 0 ? '+' : '') + (s.exposure / 100).toFixed(2)}"`);
  if (s.contrast) attrs.push(`   crs:Contrast2012="${signed(s.contrast)}"`);
  if (s.highlights) attrs.push(`   crs:Highlights2012="${signed(s.highlights)}"`);
  if (s.shadows) attrs.push(`   crs:Shadows2012="${signed(s.shadows)}"`);
  if (s.whites) attrs.push(`   crs:Whites2012="${signed(s.whites)}"`);
  if (s.blacks) attrs.push(`   crs:Blacks2012="${signed(s.blacks)}"`);
  if (s.curveShadows) attrs.push(`   crs:ParametricShadows="${signed(s.curveShadows)}"`);
  if (s.curveDarks) attrs.push(`   crs:ParametricDarks="${signed(s.curveDarks)}"`);
  if (s.curveLights) attrs.push(`   crs:ParametricLights="${signed(s.curveLights)}"`);
  if (s.curveHighlights) attrs.push(`   crs:ParametricHighlights="${signed(s.curveHighlights)}"`);
  if (s.temperature) attrs.push(`   crs:IncrementalTemperature="${signed(s.temperature)}"`);
  if (s.tint) attrs.push(`   crs:IncrementalTint="${signed(s.tint)}"`);
  if (s.vibrance) attrs.push(`   crs:Vibrance="${signed(s.vibrance)}"`);
  if (s.saturation) attrs.push(`   crs:Saturation="${signed(s.saturation)}"`);
  if (s.shadowSat || s.shadowHue) {
    attrs.push(`   crs:SplitToningShadowHue="${s.shadowHue}"`);
    attrs.push(`   crs:SplitToningShadowSaturation="${s.shadowSat}"`);
  }
  if (s.highlightSat || s.highlightHue) {
    attrs.push(`   crs:SplitToningHighlightHue="${s.highlightHue}"`);
    attrs.push(`   crs:SplitToningHighlightSaturation="${s.highlightSat}"`);
  }
  if (s.colorBalance) attrs.push(`   crs:SplitToningBalance="${signed(s.colorBalance)}"`);
  if (s.mono >= 50) attrs.push('   crs:ConvertToGrayscale="True"');
  for (const [key, crsColor] of BAND_MAP) {
    const hueKey = 'hue' + cap(key);
    const lumKey = 'lum' + cap(key);
    if (s[hueKey]) attrs.push(`   crs:HueAdjustment${crsColor}="${signed(s[hueKey])}"`);
    if (s[key]) attrs.push(`   crs:SaturationAdjustment${crsColor}="${signed(s[key])}"`);
    if (s[lumKey]) attrs.push(`   crs:LuminanceAdjustment${crsColor}="${signed(s[lumKey])}"`);
  }

  if (s.mono > 0 && s.mono < 50) attrs.push('   crs:ConvertToGrayscale="False"');
  const extraKeys=framing.filter(k=>s[k]);
  if(s.mono>0&&s.mono<100)extraKeys.push('mono');
  if(s.fade)extraKeys.push('fade');
  if(extraKeys.length){
    attrs.push(`   xmlns:shiba="${studioNamespace}"`);
    for(const k of extraKeys)attrs.push(`   shiba:${k}="${s[k]}"`);
  }
  const extras = [];
  if (s.fade > 0) {
    const liftPx = fadeCode(s.fade);
    extras.push(
      '   <crs:ToneCurvePV2012>',
      '    <rdf:Seq>',
      `     <rdf:li>0, ${liftPx}</rdf:li>`,
      '     <rdf:li>255, 255</rdf:li>',
      '    </rdf:Seq>',
      '   </crs:ToneCurvePV2012>'
    );
  }
  return [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="ShibaRAW">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about=""',
    '    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
    ...attrs,
    '  >',
    '   <crs:Name>',
    '    <rdf:Alt>',
    `     <rdf:li xml:lang="x-default">${xmlEsc(name)}</rdf:li>`,
    '    </rdf:Alt>',
    '   </crs:Name>',
    '   <crs:Group>',
    '    <rdf:Alt>',
    `     <rdf:li xml:lang="x-default">${xmlEsc(group)}</rdf:li>`,
    '    </rdf:Alt>',
    '   </crs:Group>',
    ...extras,
    '  </rdf:Description>',
    ' </rdf:RDF>',
    '</x:xmpmeta>',
    ''
  ].join('\n');
}

export function fromXmp(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim() || xmlText.length > 262144)
    throw Error('XMP 文件无效或过大');
  if (/<!DOCTYPE|<!ENTITY/i.test(xmlText)) throw Error('不允许包含 DTD/实体声明的 XMP');
  if (!/camera-raw-settings\/1\.0\/|crs:/i.test(xmlText)) throw Error('未检测到 Camera Raw / Lightroom 设置');

  const readField = tag => {
    const attrRe = new RegExp(`\\bcrs:${tag}\\s*=\\s*(["'])(.*?)\\1`, 'i');
    const am = attrRe.exec(xmlText);
    if (am) return xmlUnesc(am[2]).trim();
    const elemRe = new RegExp(`<crs:${tag}[^>]*>([^<]*)</crs:${tag}>`, 'i');
    const em = elemRe.exec(xmlText);
    return em ? xmlUnesc(em[1]).trim() : null;
  };
  const readNum = (tag, lo, hi, scale = 1) => {
    const raw = readField(tag);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.round(clamp(n * scale, lo, hi));
  };

  const out = {};
  const exp = readNum('Exposure2012', -200, 200, 100);
  if (exp !== null) out.exposure = exp;
  for (const [key, tag] of [
    ['contrast', 'Contrast2012'], ['highlights', 'Highlights2012'],
    ['shadows', 'Shadows2012'], ['whites', 'Whites2012'], ['blacks', 'Blacks2012'],
    ['curveShadows', 'ParametricShadows'], ['curveDarks', 'ParametricDarks'],
    ['curveLights', 'ParametricLights'], ['curveHighlights', 'ParametricHighlights'],
    ['vibrance', 'Vibrance'], ['saturation', 'Saturation'],
    ['colorBalance', 'SplitToningBalance']
  ]) {
    const v = readNum(tag, -100, 100);
    if (v !== null) out[key] = v;
  }
  const incTemp = readNum('IncrementalTemperature', -100, 100);
  if (incTemp !== null) out.temperature = incTemp;
  const incTint = readNum('IncrementalTint', -100, 100);
  if (incTint !== null) out.tint = incTint;
  const shHue = readNum('SplitToningShadowHue', 0, 360);
  const shSat = readNum('SplitToningShadowSaturation', 0, 100);
  if (shHue !== null) out.shadowHue = shHue;
  if (shSat !== null) out.shadowSat = shSat;
  const hiHue = readNum('SplitToningHighlightHue', 0, 360);
  const hiSat = readNum('SplitToningHighlightSaturation', 0, 100);
  if (hiHue !== null) out.highlightHue = hiHue;
  if (hiSat !== null) out.highlightSat = hiSat;

  const gray = readField('ConvertToGrayscale');
  if (/^(true|false)$/i.test(gray)) out.mono = gray.toLowerCase() === 'true' ? 100 : 0;
  for (const [key, crsColor] of BAND_MAP) {
    const hv = readNum('HueAdjustment' + crsColor, -100, 100);
    if (hv !== null) out['hue' + cap(key)] = hv;
    const sv = readNum('SaturationAdjustment' + crsColor, -100, 100);
    if (sv !== null) out[key] = sv;
    const lv = readNum('LuminanceAdjustment' + crsColor, -100, 100);
    if (lv !== null) out['lum' + cap(key)] = lv;
  }

  const curveBlock = /<crs:ToneCurvePV2012>[\s\S]*?<rdf:li[^>]*>\s*0\s*,\s*(\d+)\s*<\/rdf:li>/i.exec(xmlText);
  if (curveBlock) {
    const liftPx = Number(curveBlock[1]);
    if (Number.isFinite(liftPx) && liftPx > 0) {
      out.fade = Math.round(clamp(liftPx / (0.0028 * 255), 1, 60));
    }
  }

  // Only restore finer precision when the corresponding Adobe value was not changed.
  const desc=/<rdf:Description\b[^>]*>/i.exec(xmlText)?.[0]||'';
  if(desc.includes(`xmlns:shiba="${studioNamespace}"`)){
    for(const k of [...framing,'mono','fade']){
      const match=new RegExp('\\sshiba:'+k+'="(-?[0-9]{1,3})"').exec(desc);
      if(!match)continue;
      const n=Number(match[1]),[lo,hi]=limits(k);
      if(n<lo||n>hi)continue;
      if(k==='mono'&&out.mono!==(n>=50?100:0))continue;
      if(k==='fade'&&(!n||Number(curveBlock?.[1])!==fadeCode(n)))continue;
      out[k]=n;
    }
  }
  if (!Object.keys(out).length) throw Error('XMP 未包含支持的调色参数');
  const nameMatch = /<crs:Name>[\s\S]*?<rdf:li[^>]*>([^<]+)<\/rdf:li>/i.exec(xmlText);
  const name = nameMatch ? cleanText(xmlUnesc(nameMatch[1]), 80) : '';
  return { name, params: settings(out) };
}

export function normalizeQa(qa) {
  if (!qa || typeof qa !== 'object' || Array.isArray(qa)) return null;
  const out = {};
  if (Number.isFinite(qa.maxDelta)) out.maxDelta = clamp(Math.round(qa.maxDelta * 10) / 10, 1, 15);
  if (Number.isFinite(qa.minEdge)) out.minEdge = clamp(Math.round(qa.minEdge), 40, 100);
  if (Number.isFinite(qa.maxEdge)) out.maxEdge = clamp(Math.round(qa.maxEdge), 100, 180);
  if (Number.isFinite(qa.maxChromaDelta)) out.maxChromaDelta = clamp(Math.round(qa.maxChromaDelta * 10) / 10, 0.3, 10);
  return Object.keys(out).length ? out : null;
}

export function exportRecipe(input) {
  const params = settings(input.params);
  const name = cleanText(input.name || 'ShibaRAW Recipe', 80) || 'ShibaRAW Recipe';
  const author = cleanText(input.author || '', 60);
  const license = cleanText(input.license, 40);
  const genre = GENRES.includes(input.genre) ? input.genre : 'general';
  const cameraNotes = cleanText(input.cameraNotes || input.notes || '', 240);
  const denoiser = DENOISERS.includes(input.denoiser) ? input.denoiser : undefined;
  const qa = normalizeQa(input.qa);
  return {
    format: 'ShibaRAW-recipe',
    schemaVersion: 2,
    name,
    ...(author && { author }),
    ...(license && { license }),
    genre,
    ...(cameraNotes && { cameraNotes }),
    ...(denoiser && { denoiser }),
    ...(qa && { qa }),
    params
  };
}

export function parseRecipe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('配方格式无效');
  const keys = Object.keys(raw);
  if (!raw.params || !Object.keys(raw.params).length) throw Error('配方缺少调色参数');
  if (raw.format === 'ShibaRAW-color' && raw.version === 1) {
    if (keys.some(k => !['format','version','name','params'].includes(k))) throw Error('配方包含未允许的字段');
    return {
      format: 'ShibaRAW-color',
      schemaVersion: 1,
      name: cleanText(raw.name || '', 80),
      genre: 'general',
      params: settings(raw.params)
    };
  }
  if (raw.format !== 'ShibaRAW-recipe' || raw.schemaVersion !== 2)
    throw Error('请选择 ShibaRAW 导出的调色配方');
  const allowed = new Set(['format', 'schemaVersion', 'name', 'author', 'license', 'genre', 'cameraNotes', 'denoiser', 'qa', 'params']);
  if (keys.some(k => !allowed.has(k))) throw Error('社区配方包含未允许的字段');
  for (const field of ['name', 'author', 'license', 'cameraNotes']) {
    if (raw[field] !== undefined && (typeof raw[field] !== 'string' || /https?:\/\/|javascript:|data:/i.test(raw[field])))
      throw Error('社区配方文本字段不合法');
  }
  if ((raw.denoiser !== undefined && !DENOISERS.includes(raw.denoiser)) ||
      (raw.genre !== undefined && !GENRES.includes(raw.genre))) throw Error('未知配方类型或降噪引擎');
  if (raw.qa !== undefined) {
    const normalized = normalizeQa(raw.qa);
    if (!normalized || Object.keys(raw.qa).some(k => !Object.hasOwn(normalized,k)))
      throw Error('配方画质阈值无效');
  }
  return exportRecipe(raw);
}
