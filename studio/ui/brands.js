// Shared camera brand recognition & icon catalog for ShibaRAW delivery frames.
export const BRANDS = [
  { id: 'nikon', label: 'Nikon', match: /^nikon(?:\s+corporation)?\b/i, style: 'nikon' },
  { id: 'canon', label: 'Canon', match: /^canon(?:\s+inc\.?)?\b/i, style: 'canon' },
  { id: 'sony', label: 'SONY', match: /^sony(?:\s+corporation)?\b/i, style: 'sony' },
  { id: 'fujifilm', label: 'FUJIFILM', match: /^fujifilm(?:\s+corporation)?\b/i, style: 'fujifilm' },
  { id: 'leica', label: 'Leica', match: /^leica(?:\s+camera\s+ag)?\b/i, style: 'leica' },
  { id: 'hasselblad', label: 'Hasselblad', match: /^hasselblad\b/i, style: 'hasselblad' },
  { id: 'om-system', label: 'OM System', match: /^(?:om\s+digital\s+solutions|om\s+system)\b/i, style: 'om' },
  { id: 'olympus', label: 'Olympus', match: /^olympus(?:\s+(?:imaging\s+)?corp(?:oration)?\.?)?\b/i, style: 'olympus' },
  { id: 'panasonic', label: 'LUMIX', match: /^(?:panasonic(?:\s+corporation)?|lumix)\b/i, style: 'lumix' },
  { id: 'ricoh', label: 'RICOH', match: /^ricoh(?:\s+imaging\s+company,\s*ltd\.?)?\b/i, style: 'ricoh' },
  { id: 'pentax', label: 'PENTAX', match: /^pentax(?:\s+corporation)?\b/i, style: 'pentax' },
  { id: 'sigma', label: 'SIGMA', match: /^sigma(?:\s+corporation)?\b/i, style: 'sigma' },
  { id: 'apple', label: 'Apple', match: /^apple(?:\s+inc\.?)?\b/i, style: 'apple' },
  { id: 'dji', label: 'DJI', match: /^dji\b/i, style: 'dji' },
  { id: 'xiaomi', label: 'Xiaomi', match: /^(?:xiaomi|redmi)\b/i, style: 'xiaomi' },
  { id: 'huawei', label: 'HUAWEI', match: /^huawei\b/i, style: 'huawei' },
  { id: 'vivo', label: 'vivo', match: /^vivo\b/i, style: 'vivo' },
  { id: 'oppo', label: 'OPPO', match: /^(?:oppo|oneplus)\b/i, style: 'oppo' },
  { id: 'gopro', label: 'GoPro', match: /^gopro\b/i, style: 'gopro' },
  { id: 'insta360', label: 'Insta360', match: /^(?:insta360|arashi\s+vision)\b/i, style: 'insta360' },
];

export const BRAND_MAP = Object.fromEntries(BRANDS.map((b) => [b.id, b]));
export const BRAND_IDS = ['auto', 'none', 'camera', ...BRANDS.map((b) => b.id)];

export function cleanLabel(raw, max = 64) {
  return String(raw ?? '')
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function parseCamera(raw) {
  const s = cleanLabel(raw, 96);
  if (!s) return { id: 'none', brand: '', model: '', recognized: false };
  for (const entry of BRANDS) {
    if (entry.match.test(s)) {
      let rest = s.replace(entry.match, '').trim();
      while (rest && entry.match.test(rest)) {
        rest = rest.replace(entry.match, '').trim();
      }
      return { id: entry.id, brand: entry.label, model: rest, recognized: true };
    }
  }
  return { id: 'camera', brand: '', model: s, recognized: false };
}

export function resolveCameraDisplay(frame, { brandIcon = 'auto', cameraLabel = '' } = {}) {
  const detected = parseCamera(frame?.camera);
  const custom = cleanLabel(cameraLabel, 64);
  const iconChoice = BRAND_IDS.includes(brandIcon) ? brandIcon : 'auto';

  if (custom) {
    const customParsed = parseCamera(custom);
    if (iconChoice === 'auto') {
      if (customParsed.recognized) {
        return { iconId: customParsed.id, brand: customParsed.brand, model: customParsed.model };
      }
      if (detected.recognized) {
        return { iconId: detected.id, brand: detected.brand, model: custom };
      }
      return { iconId: 'camera', brand: '', model: custom };
    }
    if (iconChoice === 'none') {
      return { iconId: 'none', brand: '', model: custom };
    }
    if (iconChoice === 'camera') {
      return { iconId: 'camera', brand: '', model: custom };
    }
    const chosen = BRAND_MAP[iconChoice];
    let model = custom;
    if (chosen && chosen.match.test(model)) {
      let rest = model.replace(chosen.match, '').trim();
      while (rest && chosen.match.test(rest)) rest = rest.replace(chosen.match, '').trim();
      model = rest;
    }
    return { iconId: iconChoice, brand: chosen?.label ?? '', model };
  }

  if (iconChoice === 'auto') {
    return { iconId: detected.id, brand: detected.brand, model: detected.model };
  }
  if (iconChoice === 'none') {
    return { iconId: 'none', brand: '', model: detected.model || detected.brand };
  }
  if (iconChoice === 'camera') {
    return { iconId: 'camera', brand: '', model: detected.model || detected.brand };
  }
  const chosen = BRAND_MAP[iconChoice];
  return { iconId: iconChoice, brand: chosen?.label ?? '', model: detected.model };
}
