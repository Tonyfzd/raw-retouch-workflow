// v2.6 Pure per-object AI review state machine & XSS-safe UI card renderer.
// Shared between browser UI and Node tests so accept / reject / redo isolation
// and per-note traceability are strictly verified.
import { sparseLocalParams, isLockedObject } from './regions.js';
import { formatControl as fmt } from './assistant.js';
import { t } from './i18n.js';

export function mergeRegionReviews(existingMap, incomingResults, engine = null) {
  const next = { ...(existingMap || {}) };
  for (const res of incomingResults || []) {
    if (!res || !Number.isInteger(res.id)) continue;
    next[res.id] = { ...res, ...(engine && { engine }) };
  }
  return next;
}

// Accept ONLY the single target object's pending AI proposal.
// Guarantees every sibling object remains byte-for-byte untouched.
export function acceptObjectReview(regions, reviewMap, objectId) {
  const id = Number(objectId);
  const review = reviewMap?.[id];
  if (!review || review.status !== 'pending' || review.conflict || review.lowConfidence) {
    return { regions, reviewMap, changed: false };
  }
  const idx = (regions || []).findIndex(r => r.id === id);
  if (idx < 0 || isLockedObject(regions[idx])) {
    return { regions, reviewMap, changed: false };
  }
  const nextParams = sparseLocalParams(review.proposedParams || {});
  const nextRegions = regions.map((r, i) => (i === idx ? { ...structuredClone(r), params: nextParams } : r));
  const nextMap = { ...reviewMap, [id]: { ...review, status: 'accepted' } };
  return { regions: nextRegions, reviewMap: nextMap, changed: true, object: nextRegions[idx] };
}

// Reject or revert ONLY the single target object's AI proposal back to beforeParams.
// Guarantees every sibling object remains byte-for-byte untouched.
export function rejectObjectReview(regions, reviewMap, objectId) {
  const id = Number(objectId);
  const review = reviewMap?.[id];
  if (!review || !['pending', 'accepted'].includes(review.status)) {
    return { regions, reviewMap, changed: false };
  }
  const idx = (regions || []).findIndex(r => r.id === id);
  if (idx < 0) return { regions, reviewMap, changed: false };
  const restoreParams = sparseLocalParams(review.beforeParams || {});
  const nextRegions = review.status === 'accepted'
    ? regions.map((r, i) => (i === idx ? { ...structuredClone(r), params: restoreParams } : r))
    : regions;
  const nextMap = { ...reviewMap, [id]: { ...review, status: 'rejected' } };
  return { regions: nextRegions, reviewMap: nextMap, changed: true, object: nextRegions[idx] };
}

// Non-destructive preview overlay: temporarily shows pending proposal for one object
// without mutating committed region parameters.
export function previewRegionsWithPending(regions, reviewMap, previewObjectId) {
  if (!previewObjectId || !Array.isArray(regions)) return regions;
  const id = Number(previewObjectId);
  const review = reviewMap?.[id];
  if (!review || review.status !== 'pending' || !review.proposedParams) return regions;
  return regions.map(r => (r.id === id && !isLockedObject(r)
    ? { ...r, params: sparseLocalParams(review.proposedParams) }
    : r));
}

export function reviewStatusBadge(review) {
  if (!review) return null;
  const map = {
    pending: { cls: 'reg-badge-pending', key: 'regRevStatus_pending' },
    accepted: { cls: 'reg-badge-ok', key: 'regRevStatus_accepted' },
    rejected: { cls: 'reg-badge-muted', key: 'regRevStatus_rejected' },
    failed: { cls: 'reg-badge-warn', key: 'regRevStatus_failed' },
    locked: { cls: 'reg-badge-lock', key: 'regKind_lock' },
    checked: { cls: 'reg-badge-muted', key: 'regKind_check' }
  };
  return map[review.status] || null;
}

export function renderObjectReviewCard(review, btn, esc, previewActive = false) {
  if (!review) return '';
  const badge = reviewStatusBadge(review);
  const isWarn = review.status === 'failed' || review.conflict || review.lowConfidence;
  const paramEntries = Object.entries(review.proposedParams || {});
  const paramChips = paramEntries
    .map(([k, v]) => `<span class="reg-param-chip">${esc(t('tone_' + k))} ${esc(fmt(k, v))}</span>`)
    .join('');

  const traceHtml = (review.noteTrace || []).map(tr => {
    const controls = Object.entries(tr.appliedParams || {})
      .map(([k, v]) => `${esc(t('tone_' + k))} ${esc(fmt(k, v))}`)
      .join(' · ');
    const stKey = 'regTrace_' + tr.status;
    return `<li data-note-index="${tr.noteIndex}" class="reg-trace-item is-${esc(tr.status)}">
      <div class="row">
        <span class="reg-badge reg-trace-badge">${esc(t(stKey))}</span>
        <span class="ellipsis">${esc(tr.text || t('regKind_' + tr.type))}</span>
      </div>
      ${controls ? `<small class="reg-trace-params">${controls}</small>` : ''}
      ${tr.evidence ? `<small class="reg-trace-ev">${esc(tr.evidence)}</small>` : ''}
    </li>`;
  }).join('');

  const historyHtml = (review.history || []).length
    ? `<details class="reg-rev-log"><summary>${esc(t('regRevRoundsSummary', { kept: review.keptRound || 0, total: review.roundsRun || 0 }))}</summary>
        ${review.history.map(line => `<p>${esc(line)}</p>`).join('')}
      </details>`
    : '';

  const canAccept = review.status === 'pending' && !review.conflict && !review.lowConfidence && paramEntries.length > 0;
  const canReject = review.status === 'pending' || review.status === 'accepted';
  const canRedo = !['locked', 'checked'].includes(review.status);

  const actions = [
    canAccept ? btn('reg-acceptRev', t('regRevAccept'), 'primary', `data-value="${review.id}"`) : '',
    review.status === 'pending' && paramEntries.length
      ? btn('reg-previewRev', t(previewActive ? 'regRevPreviewOff' : 'regRevPreviewOn'), previewActive ? 'active' : '', `data-value="${review.id}"`)
      : '',
    canReject ? btn('reg-rejectRev', t(review.status === 'accepted' ? 'regRevRevert' : 'regRevReject'), '', `data-value="${review.id}"`) : '',
    canRedo ? btn('reg-redoRev', t('regRevRedo'), '', `data-value="${review.id}"`) : ''
  ].filter(Boolean).join('');

  const engLabel = review.engine
    ? `${review.engine.editor} → ${review.engine.reviewer} · #${review.attempt || 1}`
    : `#${review.attempt || 1}`;

  return `<div class="region-review-card ${isWarn ? 'is-warn' : ''}" id="regionReviewCard" data-review-id="${review.id}" data-status="${esc(review.status)}">
    <div class="row">
      <strong>${esc(t('regRevTitle'))}</strong>
      ${badge ? `<span class="reg-badge ${badge.cls}">${esc(t(badge.key))}</span>` : ''}
    </div>
    <small class="reg-roi-line">${esc(engLabel)}${review.outsideMaxDiff === 0 ? ' · ' + esc(t('regRevIsolatedOk')) : ''}</small>
    ${review.reason ? `<p class="reg-rev-reason">${esc(review.reason)}</p>` : ''}
    ${paramChips ? `<div class="reg-param-chips">${paramChips}</div>` : ''}
    ${traceHtml ? `<div class="reg-trace-block"><small>${esc(t('regRevTraceTitle'))}</small><ul class="reg-trace-list">${traceHtml}</ul></div>` : ''}
    ${historyHtml}
    ${actions ? `<div class="row reg-rev-actions">${actions}</div>` : ''}
  </div>`;
}
