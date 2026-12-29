// v2.8 Modal dialog UI for Burst Group Local Region Reuse.
// Exports pure HTML builder `renderBurstDialogHtml` (DOM-free for Node tests)
// and interactive controller `openBurstDialog`.
import { t } from './i18n.js';
import { computeBurstSummary, canApplyFrameAuto } from './region-burst.js';

const COLORS = ['#ffbd75', '#a8f6cc', '#aac5ff', '#ffb2dc', '#ebee8e', '#9de5f0'];

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function reasonText(code) {
  const safe = String(code ?? '').trim();
  if (!safe) return '';
  const key = 'regBurstReason_' + safe;
  const translated = t(key);
  return translated !== key ? translated : safe;
}

function pickLatestBatch(batches, anchorFrameId, selectedTemplateId) {
  if (!Array.isArray(batches) || !batches.length) return null;
  const sortNewest = list => [...list].sort((a, b) => {
    const ta = Date.parse(a?.createdAt || '') || 0;
    const tb = Date.parse(b?.createdAt || '') || 0;
    return tb - ta;
  });
  const anchorMatches = batches.filter(b => Number(b?.anchorFrameId) === Number(anchorFrameId));
  if (selectedTemplateId) {
    const exact = anchorMatches.filter(b => b?.templateId === selectedTemplateId);
    if (exact.length) return sortNewest(exact)[0];
  }
  if (anchorMatches.length) return sortNewest(anchorMatches)[0];
  return null;
}

function renderPreviewSvg(previewPolygons) {
  const items = Array.isArray(previewPolygons) ? previewPolygons : [];
  const shapes = items.map((item, idx) => {
    const colorIdx = Math.max(0, (Number(item?.id) || idx + 1) - 1);
    const color = COLORS[colorIdx % COLORS.length];
    const locked = Boolean(item?.locked);
    const dash = locked ? '3 2' : 'none';
    const fillOpacity = locked ? '0.12' : '0.20';
    const polys = Array.isArray(item?.polygons) ? item.polygons : [];
    const paths = polys.map(poly => {
      if (!Array.isArray(poly) || poly.length < 3) return '';
      const pts = poly
        .filter(pt => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])))
        .map(([u, v]) => `${(clamp01(u) * 100).toFixed(1)},${(clamp01(v) * 100).toFixed(1)}`);
      if (pts.length < 3) return '';
      return `<path d="M${pts.join(' L')} Z" stroke="${esc(color)}" fill="${esc(color)}" fill-opacity="${fillOpacity}" stroke-width="1.5" stroke-dasharray="${dash}" vector-effect="non-scaling-stroke"/>`;
    }).filter(Boolean).join('');
    if (!paths) return '';
    const title = item?.name ? `<title>${esc(item.name)}</title>` : '';
    return `<g data-poly-id="${esc(item?.id ?? idx + 1)}" data-locked="${locked ? '1' : '0'}">${title}${paths}</g>`;
  }).filter(Boolean).join('');
  return `<svg class="reg-burst-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${shapes}</svg>`;
}

function renderFrameCard(entry, { projectId, pilotSet, busy }) {
  const fid = Number(entry?.frameId);
  const frameName = entry?.frameName || `#${fid}`;
  const isPilot = pilotSet.has(fid);
  const isSkipped = Boolean(entry?.userSkipped);
  const isFailed = Boolean(entry?.failed);
  const isCorrected = Boolean(entry?.corrected);
  const isApplied = Boolean(entry?.applied);
  const confPct = Math.round(clamp01(entry?.confidence) * 100);
  const elapsedMs = Math.max(0, Math.round(Number(entry?.elapsedMs) || 0));
  const autoEligible = entry?.status === 'matched' && !isSkipped && Boolean(canApplyFrameAuto(entry));
  const imgUrl = `/photo?id=${encodeURIComponent(String(projectId ?? ''))}&f=${encodeURIComponent(String(fid))}&type=thumb`;

  const cardClasses = [
    'reg-burst-card',
    isSkipped ? 'is-skipped' : '',
    isFailed ? 'is-failed' : '',
    isCorrected ? 'is-corrected' : '',
    isApplied ? 'is-applied' : ''
  ].filter(Boolean).join(' ');

  const badges = [
    `<span class="reg-burst-tag is-source">${esc(entry?.maskSource || 'manual')}</span>`,
    isPilot ? `<span class="reg-burst-tag is-pilot">${esc(t('regBurstTagPilot'))}</span>` : '',
    isApplied ? `<span class="reg-burst-tag is-applied">${esc(t('regBurstTagApplied'))}</span>` : '',
    isCorrected ? `<span class="reg-burst-tag is-corrected">${esc(t('regBurstTagCorrected'))}</span>` : '',
    isSkipped ? `<span class="reg-burst-tag is-skipped">${esc(t('regBurstTagSkipped'))}</span>` : '',
    isFailed ? `<span class="reg-burst-tag is-failed">${esc(t('regBurstTagFailed'))}</span>` : ''
  ].filter(Boolean).join('');

  const reasons = Array.isArray(entry?.reasons)
    ? entry.reasons.filter(Boolean).map(r => `<span class="reg-burst-reason">${esc(reasonText(r))}</span>`).join('')
    : '';

  const dis = busy ? ' disabled' : '';

  return `<article class="${cardClasses}" data-burst-card="${esc(fid)}" data-auto-eligible="${autoEligible ? '1' : '0'}">
    <div class="reg-burst-thumb">
      <img src="${esc(imgUrl)}" alt="${esc(frameName)}" loading="lazy">
      ${renderPreviewSvg(entry?.previewPolygons)}
    </div>
    <div class="reg-burst-card-head">
      <b title="${esc(frameName)}">${esc(frameName)}</b>
      <span>${esc(confPct)}%</span>
    </div>
    <div class="reg-burst-badges">${badges}</div>
    ${reasons ? `<div class="reg-burst-reasons">${reasons}</div>` : ''}
    ${(isFailed && (entry?.error || entry?.applyError)) ? `<div class="reg-burst-error">${esc(entry.error || entry.applyError)}</div>` : ''}
    <div class="reg-burst-card-meta">${esc(elapsedMs)} ms</div>
    <div class="reg-burst-card-actions">
      <button type="button" data-burst-do="correctFrame" data-frame="${esc(fid)}"${dis}>${esc(t('regBurstFixFrame'))}</button>
      <button type="button" data-burst-do="skipFrame" data-frame="${esc(fid)}" data-skip="${isSkipped ? '0' : '1'}"${dis}>${esc(t(isSkipped ? 'regBurstUnskipFrame' : 'regBurstSkipFrame'))}</button>
    </div>
  </article>`;
}

export function renderBurstDialogHtml(opts = {}) {
  const {
    templates = [],
    selectedTemplateId = '',
    activeBatch = null,
    frames = [],
    anchorFrameId = null,
    selectedFrameIds = [],
    busy = false,
    error = '',
    projectId = ''
  } = opts || {};

  const tplList = Array.isArray(templates) ? templates : [];
  const effectiveTemplateId = selectedTemplateId && tplList.some(tp => tp?.id === selectedTemplateId)
    ? selectedTemplateId
    : (tplList[0]?.id || '');

  const tplOptions = tplList.length
    ? tplList.map(tp => {
      const roleCount = Array.isArray(tp?.objects) ? tp.objects.length : 0;
      const label = `${tp?.name || tp?.id} · v${tp?.templateVersion ?? 1} (${roleCount})`;
      const sel = tp?.id === effectiveTemplateId ? ' selected' : '';
      return `<option value="${esc(tp?.id)}"${sel}>${esc(label)}</option>`;
    }).join('')
    : `<option value="">${esc(t('regBurstNoTemplates'))}</option>`;

  const candidateFrames = (Array.isArray(frames) ? frames : [])
    .filter(fr => fr && Number(fr.id) !== Number(anchorFrameId));
  const selectedSet = new Set((Array.isArray(selectedFrameIds) ? selectedFrameIds : []).map(Number));

  const frameChecksHtml = candidateFrames.map(fr => {
    const fid = Number(fr.id);
    const fname = fr.name || fr.frameName || `#${fid}`;
    const chk = selectedSet.has(fid) ? ' checked' : '';
    const dis = busy ? ' disabled' : '';
    return `<label class="reg-burst-frame-opt">
      <input type="checkbox" data-burst-frame="${esc(fid)}"${chk}${dis}>
      <span title="${esc(fname)}">${esc(fname)}</span>
    </label>`;
  }).join('');

  let batchHtml = '';
  if (activeBatch) {
    const summary = computeBurstSummary(activeBatch);
    const pilotIds = Array.isArray(activeBatch.pilotFrameIds) ? activeBatch.pilotFrameIds.map(Number) : [];
    const repIds = Array.isArray(activeBatch.representativeFrameIds) ? activeBatch.representativeFrameIds : [];
    const pilotSet = new Set(pilotIds);
    const pilotConfirmed = activeBatch.pilotConfirmed === true;
    const tplName = activeBatch.templateName
      || tplList.find(tp => tp?.id === activeBatch.templateId)?.name
      || activeBatch.templateId
      || '—';
    const metaLine = t('regBurstMetaLine', {
      name: tplName,
      version: activeBatch.templateVersion ?? 1,
      model: activeBatch.model || '—'
    });
    const summaryLine = t('regBurstSummaryBar', {
      total: summary.total ?? 0,
      matched: summary.matched ?? 0,
      review: summary.review ?? 0,
      unmatched: summary.unmatched ?? 0,
      skipped: summary.skipped ?? 0,
      applied: summary.applied ?? 0,
      failed: summary.failed ?? 0,
      corrected: summary.corrected ?? 0,
      avgMs: summary.avgFrameMs ?? 0
    });

    const canPilot = !busy && repIds.length > 0;
    const canConfirmPilot = !busy && pilotIds.length > 0 && !pilotConfirmed;
    const canApplyRemaining = !busy && pilotConfirmed;
    const canRetryFailed = !busy && (summary.failed ?? 0) > 0;

    const batchFrames = Array.isArray(activeBatch.frames) ? activeBatch.frames : [];
    const buckets = { matched: [], review: [], unmatched: [] };
    for (const entry of batchFrames) {
      if (entry?.status === 'matched') buckets.matched.push(entry);
      else if (entry?.status === 'review') buckets.review.push(entry);
      else buckets.unmatched.push(entry);
    }

    const colDefs = [
      ['matched', t('regBurstColMatched')],
      ['review', t('regBurstColReview')],
      ['unmatched', t('regBurstColUnmatched')]
    ];

    const colsHtml = colDefs.map(([key, label]) => {
      const items = buckets[key];
      const body = items.length
        ? items.map(entry => renderFrameCard(entry, { projectId, pilotSet, busy })).join('')
        : `<p class="reg-burst-col-empty">${esc(t('regBurstColEmpty'))}</p>`;
      return `<section class="reg-burst-col" data-burst-col="${esc(key)}">
        <div class="reg-burst-col-head">
          <span>${esc(label)}</span>
          <small>${esc(items.length)}</small>
        </div>
        ${body}
      </section>`;
    }).join('');

    batchHtml = `
      <div class="reg-burst-meta">
        <span>${esc(metaLine)}</span>
        <span class="reg-badge ${pilotConfirmed ? 'reg-badge-ok' : 'reg-badge-warn'}">${esc(t(pilotConfirmed ? 'regBurstPilotConfirmed' : 'regBurstPilotPending'))}</span>
      </div>
      <div class="reg-burst-summary" role="status"
        data-total="${esc(summary.total ?? 0)}"
        data-matched="${esc(summary.matched ?? 0)}"
        data-review="${esc(summary.review ?? 0)}"
        data-unmatched="${esc(summary.unmatched ?? 0)}"
        data-skipped="${esc(summary.skipped ?? 0)}"
        data-applied="${esc(summary.applied ?? 0)}"
        data-failed="${esc(summary.failed ?? 0)}"
        data-corrected="${esc(summary.corrected ?? 0)}"
        data-avg-ms="${esc(summary.avgFrameMs ?? 0)}">
        <span>${esc(summaryLine)}</span>
        <span class="reg-burst-stat is-applied">${esc(t('regBurstTagApplied'))} ${esc(summary.applied ?? 0)}</span>
        <span class="reg-burst-stat is-corrected">${esc(t('regBurstTagCorrected'))} ${esc(summary.corrected ?? 0)}</span>
        <span class="reg-burst-stat is-review">${esc(t('regBurstColReview'))} ${esc(summary.review ?? 0)}</span>
        <span class="reg-burst-stat is-unmatched">${esc(t('regBurstColUnmatched'))} ${esc(summary.unmatched ?? 0)}</span>
        <span class="reg-burst-stat is-skipped">${esc(t('regBurstTagSkipped'))} ${esc(summary.skipped ?? 0)}</span>
        <span class="reg-burst-stat is-failed">${esc(t('regBurstTagFailed'))} ${esc(summary.failed ?? 0)}</span>
      </div>
      <div class="reg-burst-actions">
        <button type="button" data-burst-do="pilot"${canPilot ? '' : ' disabled'}>${esc(t('regBurstPilotBtn'))}</button>
        <button type="button" data-burst-do="confirmPilot"${canConfirmPilot ? '' : ' disabled'}>${esc(t('regBurstConfirmPilotBtn'))}</button>
        <button type="button" class="primary" data-burst-do="remaining"${canApplyRemaining ? '' : ' disabled'}>${esc(t('regBurstApplyRemainingBtn'))}</button>
        <button type="button" data-burst-do="retryFailed"${canRetryFailed ? '' : ' disabled'}>${esc(t('regBurstRetryFailedBtn'))}</button>
        <button type="button" class="danger" data-burst-do="rollback"${busy ? ' disabled' : ''}>${esc(t('regBurstRollbackBtn'))}</button>
      </div>
      <div class="reg-burst-cols">${colsHtml}</div>
    `;
  }

  return `<div class="reg-burst-wrap">
    <div class="reg-burst-head">
      <div>
        <h2>${esc(t('regBurstTitle'))}</h2>
        <p class="reg-burst-privacy">${esc(t('regBurstPrivacyNote'))}</p>
      </div>
      <button type="button" class="reg-burst-close" data-burst-do="close">${esc(t('regBurstClose'))}</button>
    </div>
    <div class="reg-burst-controls">
      <label class="reg-burst-field" for="regBurstTemplate">
        <span>${esc(t('regBurstTemplateLabel'))}</span>
        <select id="regBurstTemplate"${!tplList.length || busy ? ' disabled' : ''}>${tplOptions}</select>
      </label>
      <button type="button" class="primary" data-burst-do="plan"${!tplList.length || busy ? ' disabled' : ''}>${esc(t(busy ? 'regBurstPlanning' : 'regBurstPlanBtn'))}</button>
    </div>
    <details class="reg-burst-frames-box"${activeBatch ? '' : ' open'}>
      <summary>${esc(t('regBurstFramesLabel'))} (${esc(selectedSet.size)} / ${esc(candidateFrames.length)})</summary>
      <div class="reg-burst-frame-grid">${frameChecksHtml}</div>
    </details>
    ${error ? `<div class="reg-burst-error" role="alert">${esc(error)}</div>` : ''}
    ${batchHtml}
  </div>`;
}

export function openBurstDialog({ id, f, d, state, getState, toast, render, jumpToFrame, refreshState }) {
  let dlg = document.querySelector('#regBurstDialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'regBurstDialog';
    dlg.className = 'reg-burst-dialog';
    document.body.appendChild(dlg);
  }
  const sessionToken = String(Date.now()) + ':' + Math.random().toString(36).slice(2, 8);
  dlg.dataset.burstSession = sessionToken;
  const isLive = () => dlg.isConnected && dlg.open && dlg.dataset.burstSession === sessionToken;
  const liveState = () => (typeof getState === 'function' ? getState() : state) || {};

  const initialState = liveState();
  const allFrames = (Array.isArray(initialState.items) ? initialState.items : [])
    .filter(fr => fr && Number(fr.id) !== Number(f?.id) && Boolean(fr.analysis));

  const sameGroup = f?.group != null && (f.group !== 0 || f.similar > 1)
    ? allFrames.filter(fr => fr.group === f.group)
    : [];

  const view = {
    templates: Array.isArray(initialState.regionTemplates) ? initialState.regionTemplates : [],
    selectedTemplateId: '',
    activeBatch: null,
    selectedFrameIds: (sameGroup.length >= 1 ? sameGroup : allFrames).map(fr => Number(fr.id)),
    busy: false,
    error: ''
  };

  view.selectedTemplateId = view.templates[0]?.id || '';
  view.activeBatch = pickLatestBatch(initialState.burstBatches, f?.id, view.selectedTemplateId);
  if (view.activeBatch?.templateId && view.templates.some(tp => tp?.id === view.activeBatch.templateId)) {
    view.selectedTemplateId = view.activeBatch.templateId;
  }

  const paint = () => {
    dlg.innerHTML = renderBurstDialogHtml({
      templates: view.templates,
      selectedTemplateId: view.selectedTemplateId,
      activeBatch: view.activeBatch,
      frames: allFrames,
      anchorFrameId: f?.id ?? null,
      selectedFrameIds: view.selectedFrameIds,
      busy: view.busy,
      error: view.error,
      projectId: id
    });
  };

  const syncFromState = (preferredBatchId = '') => {
    const cur = liveState();
    if (Array.isArray(cur.regionTemplates)) view.templates = cur.regionTemplates;
    const batches = Array.isArray(cur.burstBatches) ? cur.burstBatches : [];
    if (preferredBatchId) {
      const exact = batches.find(b => b?.id === preferredBatchId);
      if (exact) {
        view.activeBatch = exact;
        return;
      }
    }
    if (view.activeBatch?.id) {
      const refreshed = batches.find(b => b?.id === view.activeBatch.id);
      if (refreshed) {
        view.activeBatch = refreshed;
        return;
      }
    }
    view.activeBatch = pickLatestBatch(batches, f?.id, view.selectedTemplateId);
  };

  const postJson = async (endpoint, payload) => {
    const res = await fetch(`${endpoint}?id=${encodeURIComponent(String(id))}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio': 'local' },
      body: JSON.stringify(payload)
    });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) throw Error(data?.error || t('reqFailed'));
    return data || {};
  };

  dlg.onchange = ev => {
    const target = ev.target;
    if (!target || dlg.dataset.burstSession !== sessionToken) return;
    if (target.id === 'regBurstTemplate') {
      view.selectedTemplateId = target.value;
      view.activeBatch = pickLatestBatch(liveState().burstBatches, f?.id, view.selectedTemplateId);
      paint();
      return;
    }
    if (target.dataset?.burstFrame != null) {
      const fid = Number(target.dataset.burstFrame);
      const nextSet = new Set(view.selectedFrameIds);
      if (target.checked) nextSet.add(fid);
      else nextSet.delete(fid);
      view.selectedFrameIds = [...nextSet];
      const summary = dlg.querySelector('.reg-burst-frames-box summary');
      if (summary) summary.textContent = `${t('regBurstFramesLabel')} (${view.selectedFrameIds.length} / ${allFrames.length})`;
    }
  };

  dlg.onclick = async ev => {
    if (dlg.dataset.burstSession !== sessionToken) return;
    const btn = ev.target?.closest?.('[data-burst-do]');
    if (!btn || btn.disabled) return;
    const op = btn.dataset.burstDo;

    if (op === 'close') {
      dlg.close();
      return;
    }

    if (op === 'correctFrame') {
      const fid = Number(btn.dataset.frame);
      dlg.close();
      jumpToFrame?.(fid);
      return;
    }

    if (view.busy) return;

    if (op === 'plan') {
      if (!view.templates.length) return;
      if (!view.selectedFrameIds.length) {
        view.error = t('regBurstSelectFramesFirst');
        paint();
        return;
      }
      view.busy = true;
      view.error = '';
      paint();
      try {
        const data = await postJson('/region-burst-plan', {
          templateId: view.selectedTemplateId,
          anchorFrame: f?.id,
          anchorVersion: d?.base,
          targetFrames: view.selectedFrameIds
        });
        if (!isLive()) return;
        view.activeBatch = data.batch || view.activeBatch;
        if (refreshState) await refreshState();
        if (!isLive()) return;
        syncFromState(data.batch?.id);
        render?.();
      } catch (err) {
        if (!isLive()) return;
        view.error = String(err?.message || t('reqFailed'));
        toast?.(view.error);
      } finally {
        if (isLive()) {
          view.busy = false;
          paint();
        }
      }
      return;
    }

    if (!view.activeBatch?.id) return;
    if (op === 'remaining' && view.activeBatch.pilotConfirmed !== true) return;
    if (op === 'rollback' && typeof confirm === 'function' && !confirm(t('regBurstRollbackConfirm'))) return;

    const payload = { op, batchId: view.activeBatch.id };
    if (op === 'skipFrame') {
      payload.frameId = Number(btn.dataset.frame);
      payload.skip = btn.dataset.skip === '1';
    }

    view.busy = true;
    view.error = '';
    paint();
    try {
      const data = await postJson('/region-burst-apply', payload);
      if (!isLive()) return;
      if (data.batch) view.activeBatch = data.batch;
      if (refreshState) await refreshState();
      if (!isLive()) return;
      syncFromState(data.batch?.id);
      render?.();
      if (op === 'rollback') {
        const restored = data.restoredCount ?? data.restored ?? 0;
        const suffix = data.conflictCount > 0 ? ` (${data.conflictCount} conflict)` : '';
        toast?.(t('regBurstRolledBackToast', { n: restored }) + suffix);
      } else if (op === 'pilot' || op === 'remaining' || op === 'retryFailed') {
        toast?.(t('regBurstDoneToast', {
          applied: data.appliedCount ?? data.applied ?? 0,
          failed: data.failedCount ?? data.failed ?? 0,
          skipped: data.skippedCount ?? data.skipped ?? 0
        }));
      } else if (op === 'confirmPilot') {
        toast?.(t('regBurstPilotConfirmed'));
      }
    } catch (err) {
      if (!isLive()) return;
      view.error = String(err?.message || t('reqFailed'));
      toast?.(view.error);
    } finally {
      if (isLive()) {
        view.busy = false;
        paint();
      }
    }
  };

  paint();
  if (!dlg.open) dlg.showModal();
  return dlg;
}
