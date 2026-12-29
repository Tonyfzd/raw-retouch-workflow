// v2.6 Pure per-object AI review state machine & XSS-safe UI card renderer.
// Shared between browser UI and Node tests so accept / reject / redo isolation
// and per-note traceability are strictly verified.
import { sparseLocalParams, isLockedObject } from './regions.js';
import { appendStaleHistory, validateResultSnapshot } from './region-safety.js';
import { formatControl as fmt } from './assistant.js';
import { t } from './i18n.js';

export function mergeRegionReviews(existingMap, incomingResults, engine = null, snapshotById = null) {
  const next = { ...(existingMap || {}) };
  for (const res of incomingResults || []) {
    if (!res || !Number.isInteger(res.id)) continue;
    const snapshot = snapshotById instanceof Map ? snapshotById.get(res.id) : snapshotById?.[res.id];
    next[res.id] = { ...res, ...(engine && { engine }), ...(snapshot && { snapshot }) };
  }
  return next;
}

function invalidReason(review, id, revState) {
  if (!revState) return '';
  const accepted = review.status === 'accepted';
  if (accepted && review.acceptedParamsRev != null &&
      review.acceptedParamsRev !== revState.objectState[id]?.paramsRev) return 'params_changed';
  if (!review.snapshot) return '';
  if (review.snapshot.objectId != null && review.snapshot.objectId !== id) return 'object_replaced';
  return validateResultSnapshot(review.snapshot, revState, { ignoreParams: accepted }).reason;
}

function logStaleReview(staleHistory, entry, reason) {
  const { id, name, attempt, proposedParams, snapshot } = entry;
  return appendStaleHistory(staleHistory, { id, name, reason, at: Date.now(), attempt, proposedParams, snapshot });
}

export function quarantineStaleReview(reviewMap, staleHistory, entry, reason) {
  const { id } = entry;
  const current = reviewMap?.[id];
  const keep = current && current.status !== 'stale';
  return {
    reviewMap: keep ? reviewMap : { ...reviewMap, [id]: { ...entry, status: 'stale', staleReason: reason } },
    staleHistory: logStaleReview(staleHistory, entry, reason)
  };
}

export function markReviewsStale(reviewMap, staleHistory, revState, { onlyIds = null, reason = '' } = {}) {
  const filter = onlyIds && new Set(Array.from(onlyIds, Number));
  let next = reviewMap;
  let history = staleHistory;
  for (const [key, review] of Object.entries(reviewMap ?? {})) {
    const id = Number(key);
    if (!review?.snapshot || !['pending', 'accepted'].includes(review.status) || (filter && !filter.has(id))) continue;
    const cause = invalidReason(review, id, revState);
    if (!cause) continue;
    const entry = { ...review, id, status: 'stale', staleReason: reason || cause };
    next = { ...next, [id]: entry };
    history = logStaleReview(history, entry, entry.staleReason);
  }
  return { reviewMap: next, staleHistory: history };
}

export function recordAcceptedParamsRev(reviewMap, objectId, nextRevState) {
  const review = reviewMap?.[objectId];
  const acceptedParamsRev = nextRevState?.objectState[objectId]?.paramsRev;
  if (review?.status !== 'accepted' || acceptedParamsRev == null) return reviewMap;
  return { ...reviewMap, [objectId]: { ...review, acceptedParamsRev } };
}

// Accept ONLY the single target object's pending AI proposal.
// Guarantees every sibling object remains byte-for-byte untouched.
export function acceptObjectReview(regions, reviewMap, objectId, revState = null) {
  const id = Number(objectId);
  const review = reviewMap?.[id];
  if (!review || review.status !== 'pending' || review.conflict || review.lowConfidence || invalidReason(review, id, revState)) {
    return { regions, reviewMap, changed: false };
  }
  const idx = (regions || []).findIndex(r => r.id === id);
  if (idx < 0 || isLockedObject(regions[idx])) {
    return { regions, reviewMap, changed: false };
  }
  const nextParams = sparseLocalParams(review.proposedParams || {});
  const nextRegions = regions.map((r, i) => (i === idx ? { ...structuredClone(r), params: nextParams } : r));
  const accepted = { ...review, status: 'accepted' };
  const current = revState?.objectState[id];
  if (current) accepted.acceptedParamsRev = current.paramsRev + Number(JSON.stringify(regions[idx].params) !== JSON.stringify(nextParams));
  const nextMap = { ...reviewMap, [id]: accepted };
  return { regions: nextRegions, reviewMap: nextMap, changed: true, object: nextRegions[idx] };
}

// Reject or revert ONLY the single target object's AI proposal back to beforeParams.
// Guarantees every sibling object remains byte-for-byte untouched.
export function rejectObjectReview(regions, reviewMap, objectId, revState = null) {
  const id = Number(objectId);
  const review = reviewMap?.[id];
  if (!review || !['pending', 'accepted'].includes(review.status)) {
    return { regions, reviewMap, changed: false };
  }
  const staleReason = invalidReason(review, id, revState);
  if (staleReason) return { regions, reviewMap, changed: false, staleReason };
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
export function previewRegionsWithPending(regions, reviewMap, previewObjectId, revState = null) {
  if (!previewObjectId || !Array.isArray(regions)) return regions;
  const id = Number(previewObjectId);
  const review = reviewMap?.[id];
  if (!review || review.status !== 'pending' || !review.proposedParams || invalidReason(review, id, revState)) return regions;
  return regions.map(r => (r.id === id && !isLockedObject(r)
    ? { ...r, params: sparseLocalParams(review.proposedParams) }
    : r));
}

export function reviewStatusBadge(review) {
  if (!review) return null;
  const map = {
    pending: { cls: 'reg-badge-pending', key: 'regRevStatus_pending' },
    stale: { cls: 'reg-badge-stale', key: 'regRevStatus_stale' },
    accepted: { cls: 'reg-badge-ok', key: 'regRevStatus_accepted' },
    rejected: { cls: 'reg-badge-muted', key: 'regRevStatus_rejected' },
    failed: { cls: 'reg-badge-warn', key: 'regRevStatus_failed' },
    locked: { cls: 'reg-badge-lock', key: 'regKind_lock' },
    checked: { cls: 'reg-badge-muted', key: 'regKind_check' }
  };
  return Object.hasOwn(map, review.status) ? map[review.status] : null;
}

export function renderObjectReviewCard(review, btn, esc, previewActive = false) {
  if (!review) return '';
  const badge = reviewStatusBadge(review);
  const isWarn = review.status === 'failed' || review.status === 'stale' || review.conflict || review.lowConfidence;
  const paramEntries = Object.entries(review.proposedParams || {});
  const paramChips = paramEntries
    .map(([k, v]) => `<span class="reg-param-chip">${esc(t('tone_' + k))} ${esc(fmt(k, v))}</span>`)
    .join('');

  const traceHtml = (review.noteTrace || []).map(tr => {
    const controls = Object.entries(tr.appliedParams || {})
      .map(([k, v]) => `${esc(t('tone_' + k))} ${esc(fmt(k, v))}`)
      .join(' · ');
    const stKey = 'regTrace_' + tr.status;
    return `<li data-note-index="${esc(tr.noteIndex)}" class="reg-trace-item is-${esc(tr.status)}">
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

  const attr = `data-value="${esc(review.id)}"`;
  const actions = [
    canAccept ? btn('reg-acceptRev', esc(t('regRevAccept')), 'primary', attr) : '',
    review.status === 'pending' && paramEntries.length
      ? btn('reg-previewRev', esc(t(previewActive ? 'regRevPreviewOff' : 'regRevPreviewOn')), previewActive ? 'active' : '', attr)
      : '',
    canReject ? btn('reg-rejectRev', esc(t(review.status === 'accepted' ? 'regRevRevert' : 'regRevReject')), '', attr) : '',
    canRedo ? btn('reg-redoRev', esc(t('regRevRedo')), '', attr) : ''
  ].filter(Boolean).join('');

  const engLabel = review.engine
    ? `${review.engine.editor} → ${review.engine.reviewer} · #${review.attempt || 1}`
    : `#${review.attempt || 1}`;

  return `<div class="region-review-card ${isWarn ? 'is-warn' : ''}" id="regionReviewCard" data-review-id="${esc(review.id)}" data-status="${esc(review.status)}">
    <div class="row">
      <strong>${esc(t('regRevTitle'))}</strong>
      ${badge ? `<span class="reg-badge ${badge.cls}">${esc(t(badge.key))}</span>` : ''}
    </div>
    <small class="reg-roi-line">${esc(engLabel)}${review.outsideMaxDiff === 0 ? ' · ' + esc(t('regRevIsolatedOk')) : ''}</small>
    ${review.status === 'stale' && review.staleReason ? `<p class="reg-rev-reason">${esc(review.staleReason)}</p>` : ''}
    ${review.reason ? `<p class="reg-rev-reason">${esc(review.reason)}</p>` : ''}
    ${paramChips ? `<div class="reg-param-chips">${paramChips}</div>` : ''}
    ${traceHtml ? `<div class="reg-trace-block"><small>${esc(t('regRevTraceTitle'))}</small><ul class="reg-trace-list">${traceHtml}</ul></div>` : ''}
    ${historyHtml}
    ${actions ? `<div class="row reg-rev-actions">${actions}</div>` : ''}
  </div>`;
}
