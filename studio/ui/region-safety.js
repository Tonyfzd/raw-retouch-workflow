// Shared by the editor and the server. No file access or browser globals.
import {
  REGION_DRAFT_SCHEMA, MAX_REGION_OBJECTS, normalizeBinding, normalizeGeometry,
  normalizeRegionList, isLockedObject
} from './regions.js';

export { REGION_DRAFT_SCHEMA, normalizeBinding, normalizeGeometry };

const identityFields = {
  projectId: 'project_mismatch', frameId: 'frame_mismatch',
  baseVersion: 'base_version_mismatch', baseSha256: 'base_hash_mismatch',
  orientation: 'orientation_mismatch'
};
const geometryFields = Object.keys(normalizeGeometry());
const size = canvas => canvas ? [canvas.width, canvas.height] : null;

export function classifyImportBinding({ incomingMeta, currentBinding }) {
  const raw = incomingMeta.rawBinding;
  const incoming = normalizeBinding(raw);
  const current = normalizeBinding(currentBinding);
  const reasons = [];
  const geometryDiff = [];
  if (raw != null) {
    if (!incoming || !current) reasons.push('invalid_binding');
    else {
      for (const [key, code] of Object.entries(identityFields)) {
        if (incoming[key] !== current[key]) reasons.push(code);
      }
      for (const key of geometryFields) {
        if (incoming.geometry[key] !== current.geometry[key]) geometryDiff.push(key);
      }
      if (geometryDiff.length) reasons.push('geometry_mismatch');
    }
  }
  const from = size(raw?.canvas) ?? incomingMeta.dimensions;
  const to = size(currentBinding?.canvas);
  let canvasDiff = null;
  if (from && to && (from[0] !== to[0] || from[1] !== to[1])) {
    canvasDiff = { from: [...from], to };
    reasons.push('canvas_mismatch');
    if (raw == null && from[0] === to[1] && from[1] === to[0]) reasons.push('orientation_mismatch');
  }
  const status = reasons.length ? 'mismatch' : raw == null ? 'unverified' : 'verified';
  if (status === 'unverified') reasons.push('missing_identity');
  return { status, reasons, canvasDiff, geometryDiff };
}

export function bindingsEqual(a, b) {
  return classifyImportBinding({ incomingMeta: { rawBinding: a }, currentBinding: b }).status === 'verified';
}

export function planRegionImport({ currentRegions = [], incomingMeta, currentBinding, mode = 'replace', maxObjects = MAX_REGION_OBJECTS }) {
  if (!['replace', 'merge-copy'].includes(mode)) throw Error('无效的导入方式 / Invalid import mode');
  const comparison = classifyImportBinding({ incomingMeta, currentBinding });
  const oldCount = currentRegions.length;
  const newCount = incomingMeta.objects.length;
  const merge = mode === 'merge-copy';
  const resultCount = newCount + (merge ? oldCount : 0);
  const counts = { oldCount, newCount, resultCount };
  if (resultCount > Math.min(MAX_REGION_OBJECTS, maxObjects)) {
    const { status, reasons } = comparison;
    return { ok: false, errorCode: 'max_objects', status, reasons, ...counts, previewObjects: [], bindingAction: 'blocked' };
  }
  const lastId = merge ? Math.max(0, ...currentRegions.map(r => r.id)) : 0;
  const incoming = normalizeRegionList(merge
    ? incomingMeta.objects.map((r, i) => ({ ...r, id: lastId + i + 1 }))
    : incomingMeta.objects);
  const previewObjects = merge ? [...currentRegions, ...incoming] : incoming;
  const bindingAction = { mismatch: 'blocked', verified: 'keep', unverified: 'confirm_bind' }[comparison.status];
  return { ok: true, ...comparison, ...counts, previewObjects, bindingAction };
}

const freshObject = objectEpoch => ({ objectEpoch, maskRev: 1, notesRev: 1, paramsRev: 1 });
const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
const mask = r => [r.polygons, r.strokes, r.clickMask, r.feather];
const locks = regions => regions.filter(isLockedObject).map(r => [r.id, mask(r)]).sort(([a], [b]) => a - b);

export function createRevisionState({ projectId, frameId, baseVersion, baseSha256, geometry, regions = [] }) {
  const objectState = {};
  let nextObjectEpoch = 0;
  for (const { id } of regions) objectState[id] = freshObject(++nextObjectEpoch);
  return { projectId, frameId, baseVersion, baseSha256, geometry: normalizeGeometry(geometry),
    geometryRev: 1, editorEpoch: 1, lockRev: 1, nextObjectEpoch, objectState, seqs: {} };
}

export function bumpEditorEpoch(state, patch = {}) {
  const next = { ...state, editorEpoch: state.editorEpoch + 1, lockRev: state.lockRev + 1 };
  for (const key of ['projectId', 'frameId', 'baseVersion', 'baseSha256']) {
    if (Object.hasOwn(patch, key)) next[key] = patch[key];
  }
  if (Object.hasOwn(patch, 'geometry')) {
    next.geometry = normalizeGeometry(patch.geometry);
    if (changed(state.geometry, next.geometry)) next.geometryRev++;
  }
  return next;
}

export function syncRevisionState(prev, prevRegions, nextRegions, { isReplace = false, geometry = null } = {}) {
  // Undo and redo are ordinary forward edits. Never restore counters from an undo entry.
  const next = isReplace ? bumpEditorEpoch(prev) : { ...prev };
  if (geometry !== null) {
    next.geometry = normalizeGeometry(geometry);
    if (changed(prev.geometry, next.geometry)) next.geometryRev++;
  }
  if (!isReplace && changed(locks(prevRegions), locks(nextRegions))) next.lockRev++;
  const oldById = new Map(prevRegions.map(r => [r.id, r]));
  next.objectState = {};
  for (const r of nextRegions) {
    const old = oldById.get(r.id);
    const state = prev.objectState[r.id];
    if (isReplace || !old || !state) {
      next.objectState[r.id] = freshObject(++next.nextObjectEpoch);
      continue;
    }
    next.objectState[r.id] = {
      objectEpoch: state.objectEpoch,
      maskRev: state.maskRev + Number(changed(mask(old), mask(r))),
      notesRev: state.notesRev + Number(old.name !== r.name || changed(old.notes, r.notes)),
      paramsRev: state.paramsRev + Number(old.enabled !== r.enabled || changed(old.params, r.params))
    };
  }
  return next;
}

const requestKey = (kind, id) => `${kind}:${id ?? 'all'}`;

// A whole-list assist/review has no single object ID. Preserve each counter
// separately so an intervening edit still reports the correct reason.
function requestRevisions(state, objectId) {
  if (objectId != null) return state.objectState[objectId];
  const entries = Object.entries(state.objectState);
  const revisions = key => entries.map(([id, obj]) => id + ':' + obj[key]).join(',');
  return {
    objectEpoch: revisions('objectEpoch'), maskRev: revisions('maskRev'),
    notesRev: revisions('notesRev'), paramsRev: revisions('paramsRev')
  };
}

export function nextRequestSnapshot(state, kind, objectId = null, { contextKey = '' } = {}) {
  const key = requestKey(kind, objectId);
  const requestSeq = (state.seqs[key] ?? 0) + 1;
  const nextState = { ...state, seqs: { ...state.seqs, [key]: requestSeq } };
  const { projectId, frameId, baseVersion, baseSha256, geometryRev, editorEpoch, lockRev } = state;
  const { objectEpoch = null, maskRev = null, notesRev = null, paramsRev = null } = requestRevisions(state, objectId) ?? {};
  const snapshot = { projectId, frameId, baseVersion, baseSha256, geometryRev, editorEpoch,
    objectId, objectEpoch, maskRev, notesRev, paramsRev, lockRev, kind, requestSeq, contextKey };
  return { nextState, snapshot };
}

export function validateResultSnapshot(snapshot, state, { mode = 'review', ignoreParams = false } = {}) {
  const invalid = reason => ({ valid: false, reason });
  if (!snapshot || !state || snapshot.projectId !== state.projectId || snapshot.frameId !== state.frameId ||
      snapshot.editorEpoch !== state.editorEpoch) return invalid('editor_changed');
  if (snapshot.baseVersion !== state.baseVersion || snapshot.baseSha256 !== state.baseSha256) return invalid('base_changed');
  if (snapshot.geometryRev !== state.geometryRev) return invalid('geometry_changed');
  const { objectId, kind, requestSeq } = snapshot;
  if (!Number.isSafeInteger(requestSeq) || requestSeq < (state.seqs[requestKey(kind, objectId)] ?? 0)) return invalid('superseded');
  if (objectId != null || mode !== 'segment') {
    const obj = requestRevisions(state, objectId);
    if (!obj || obj.objectEpoch !== snapshot.objectEpoch) return invalid('object_replaced');
    if (obj.maskRev !== snapshot.maskRev) return invalid('mask_changed');
    if (mode !== 'segment') {
      if (obj.notesRev !== snapshot.notesRev) return invalid('notes_changed');
      if (!ignoreParams && obj.paramsRev !== snapshot.paramsRev) return invalid('params_changed');
    }
  }
  if (mode !== 'segment' && snapshot.lockRev !== state.lockRev) return invalid('lock_changed');
  return { valid: true, reason: '' };
}

export function appendStaleHistory(history, entry, max = 30) {
  return max > 0 ? [...(history ?? []), entry].slice(-max) : [];
}

export function pickFirstPendingObjectId(regions, reviewMap) {
  return regions.find(r => {
    const review = reviewMap?.[r.id];
    return r.enabled !== false && !isLockedObject(r) && review?.status === 'pending' &&
      !review.conflict && !review.lowConfidence && !review.stale;
  })?.id ?? null;
}

export function resolveDraftRecovery({ serverDraft, localDraft, currentBinding }) {
  const activeDraft = serverDraft ?? null;
  let canOfferLocalRecovery = false;
  if (!serverDraft?.unsupportedSchema && (!localDraft?.schema || localDraft.schema === REGION_DRAFT_SCHEMA) &&
      Array.isArray(localDraft?.objects) && bindingsEqual(localDraft.binding, currentBinding)) {
    try {
      canOfferLocalRecovery = changed(normalizeRegionList(localDraft.objects), normalizeRegionList(serverDraft?.objects ?? []));
    } catch {
      // A corrupt local copy must never prevent loading the server draft.
    }
  }
  return { activeDraft, canOfferLocalRecovery };
}
