// Synchronized 2-up / 2x2 quad comparison helpers for ShibaRAW Denoise Lab.
// Pure DOM-free module so slot selection, drag-pan math, and markup are unit-tested directly.

export function pickQuadVersions(versionIds, activeVariant, customSlots) {
  const available = Array.isArray(versionIds) ? versionIds.filter(Boolean) : [];
  if (!available.length) return [];
  const validSet = new Set(available);
  const limit = Math.min(4, available.length);
  const out = [];
  const push = v => {
    if (v && validSet.has(v) && !out.includes(v) && out.length < limit) out.push(v);
  };
  if (Array.isArray(customSlots) && customSlots.length) {
    for (const s of customSlots) push(s);
  }
  push('original');
  push(activeVariant);
  // Prefer the most recently generated versions to fill remaining panes.
  for (let i = available.length - 1; i >= 0 && out.length < limit; i--) {
    push(available[i]);
  }
  return out;
}

export function swapQuadSlot(slots, slot, nextVersion) {
  const out = Array.isArray(slots) ? [...slots] : [];
  if (!nextVersion || slot < 0 || slot >= out.length) return out;
  const existing = out.indexOf(nextVersion);
  if (existing !== -1 && existing !== slot) {
    out[existing] = out[slot];
  }
  out[slot] = nextVersion;
  return out;
}

export function panPoint(point, dx, dy, width, height, zoom) {
  const [px, py] = Array.isArray(point) && point.length === 2 ? point : [0.5, 0.5];
  if (!width || !height || !zoom || zoom <= 0) return [px, py];
  const clamp = v => Math.max(0.02, Math.min(0.98, v));
  const nx = clamp(px - dx / (width * zoom));
  const ny = clamp(py - dy / (height * zoom));
  return [+nx.toFixed(4), +ny.toFixed(4)];
}

export function quadGridHtml({
  frame, slots, allVersions, activeVariant, blind, zoom, pt,
  labelOf, photoUrl, reviewQaFn, genre, baseQa, t, esc
}) {
  const base = frame.versions?.original || baseQa;
  const count = slots.length;
  const cropW = Math.min(base.width, 850) * (zoom || 1);
  const cropH = Math.min(base.height, 650) * (zoom || 1);
  const imgStyle = zoom ? `width:${cropW}px;height:${cropH}px` : '';

  const panes = slots.map((ver, idx) => {
    const qa = frame.versions[ver];
    const linked = zoom && !qa?.cropped;
    const isActive = ver === activeVariant;
    const isChoice = ver === frame.choice && frame.mark === 'edit';
    const review = ver !== 'original' && qa && base ? reviewQaFn(genre, qa, base) : null;
    const miniQa = qa?.cropped ? `<span class="quad-qa" title="${esc(t('cropGrid'))}">${esc(t('cropFit'))}</span>` : ver !== 'original' && qa
      ? `<span class="quad-qa${review?.flags?.length ? ' warn' : ''}">${esc(t('quadQaMini', {
          noise: qa.shadow?.noise ?? '—',
          edge: qa.retained == null ? '—' : qa.retained + '%'
        }))}</span>`
      : '';
    const head = blind || allVersions.length <= 2
      ? `<span class="quad-title">${esc(labelOf(ver))}${isChoice ? ' ✓' : ''}</span>`
      : `<select class="quad-pick" name="quad-slot-${idx}" data-slot="${idx}" aria-label="${esc(labelOf(ver))}">${allVersions.map(v =>
          `<option value="${esc(v)}" ${v === ver ? 'selected' : ''}>${esc(labelOf(v))}${v === frame.choice && frame.mark === 'edit' ? ' ✓' : ''}</option>`
        ).join('')}</select>`;

    return `<div class="quad-pane${isActive ? ' active' : ''}" data-pane-slot="${idx}" data-pane-version="${esc(ver)}">` +
      `<div class="quad-head">${head}${miniQa}</div>` +
      `<div class="quad-stage${linked ? ' pannable' : ''}" data-pane-version="${esc(ver)}" data-zoom="${linked?zoom:0}">` +
      `<img class="proof quad-img" draggable="false" style="${linked?imgStyle:''}" src="${photoUrl(frame, linked ? 'crop' : 'view', ver, linked?pt:null)}" alt="${esc(labelOf(ver))}">` +
      `</div></div>`;
  }).join('');

  return `<div class="quad-grid" id="quadGrid" data-count="${count}">${panes}</div>`;
}

export function baselineBadges(frame, t) {
  const base = frame?.versions?.original;
  if (!base) return [];
  const badges = [];
  if (base.colorMatch?.applied) {
    badges.push(base.colorMatch.monochrome ? t('rawColorMono') : t('rawColorMatched'));
  }
  const method = frame.recovery;
  if (method === 'auto-adobe') badges.push(t('rawAutoBridged'));
  else if (method === 'libraw-cli') badges.push(t('rawCliBridged'));
  else if (method === 'adobe' || method === 'manual') badges.push(t('rawManualRecovered'));
  return badges;
}
