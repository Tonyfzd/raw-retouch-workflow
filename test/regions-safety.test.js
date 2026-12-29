import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  REGION_SCHEMA, REGION_DEMO_SCHEMA, exportRegionNotes, parseRegionNotes, parseRegionNotesWithMeta,
  normalizeRegionList, applyRegionEdits, hasActiveRegionEdits
} from '../studio/ui/regions.js';
import {
  REGION_DRAFT_SCHEMA, normalizeGeometry, normalizeBinding, bindingsEqual,
  classifyImportBinding, planRegionImport, createRevisionState, bumpEditorEpoch, syncRevisionState,
  nextRequestSnapshot, validateResultSnapshot, appendStaleHistory, pickFirstPendingObjectId, resolveDraftRecovery
} from '../studio/ui/region-safety.js';
import {
  mergeRegionReviews, quarantineStaleReview, markReviewsStale, acceptObjectReview, rejectObjectReview,
  recordAcceptedParamsRev, previewRegionsWithPending, reviewStatusBadge, renderObjectReviewCard
} from '../studio/ui/region-review.js';
import { Book, isSupportedRegionSchema } from '../studio/book.js';
import { serve } from '../studio/server.js';
import { hash } from '../studio/process.js';
import { learnTaste } from '../studio/taste.js';
import { planLightroomSync } from '../studio/sidecar.js';

const binding = {
  projectId: 'project', frameId: 1, baseVersion: 'original', baseSha256: 'a'.repeat(64),
  orientation: 1, canvas: { width: 240, height: 160 }, geometry: normalizeGeometry()
};
const rect = (left, right) => [[left, 0], [right, 0], [right, 1], [left, 1]];
const object = (id, type = 'adjust') => ({
  id, name: 'Object ' + id, polygons: [rect(0, 0.5)], notes: [{ type, text: '提亮阴影' }],
  feather: 0, params: {}, enabled: true
});
const regions = [object(1), object(3), object(7, 'lock')];
const draft = { schema: REGION_DRAFT_SCHEMA, binding, objects: regions, draftRev: 3 };
const meta = parseRegionNotesWithMeta(draft);
const classify = incomingMeta => classifyImportBinding({ incomingMeta, currentBinding: binding });
const state = () => createRevisionState({ ...binding, regions });
const proposal = id => ({ id, status: 'pending', proposedParams: { shadows: 20 }, beforeParams: {} });
const reason = (snapshot, rev, mode) => validateResultSnapshot(snapshot, rev, { mode }).reason;

test('portable documents whitelist nested fields, never inherit local identity, reject malformed/future documents', () => {
  const privateFields = { binding, projectId: 'private', baseSha256: binding.baseSha256, draftRev: 9,
    previous: draft, reviews: [proposal(1)], file: 'C:/private/image.raw' };
  const doc = exportRegionNotes([{ ...object(1), ...privateFields, notes: [{ ...object(1).notes[0], ...privateFields }] }], [240, 160]);
  assert.deepEqual(doc.objects, [object(1)]);
  assert.doesNotMatch(JSON.stringify(doc), /binding|projectId|baseSha256|draftRev|previous|reviews|private/);
  const bytesB64 = Buffer.alloc(64, 255).toString('base64');
  const clickMask = { width: 8, height: 8, seed: [0.5, 0.5], source: 'click-local', confidence: 1, coverage: 100,
    bytesB64: bytesB64 + privateFields.file, ...privateFields };
  const portable = exportRegionNotes([{ ...object(1), clickMask }]);
  assert.equal(portable.objects[0].clickMask.bytesB64, bytesB64);
  assert.doesNotMatch(JSON.stringify(portable), /binding|projectId|previous|private/);
  for (const schema of [REGION_SCHEMA, REGION_DEMO_SCHEMA]) {
    const legacy = parseRegionNotesWithMeta({ ...doc, ...privateFields, schema });
    assert.equal(legacy.hasLocalIdentity, false);
    assert.equal(legacy.rawBinding, null);
    assert.deepEqual(classify(legacy), { status: 'unverified', reasons: ['missing_identity'], canvasDiff: null, geometryDiff: [] });
  }
  assert.equal(parseRegionNotesWithMeta(exportRegionNotes([])).dimensions, null);
  assert.equal(meta.hasLocalIdentity, true);
  assert.deepEqual(meta.dimensions, [240, 160]);
  assert.deepEqual(parseRegionNotes(draft), regions);
  assert.equal(classify(meta).status, 'verified');
  assert.equal(classify(parseRegionNotesWithMeta({ ...draft, binding: null })).status, 'unverified');
  for (const schema of ['shibaraw-region-draft/9', 'shibaraw-region-notes/9']) {
    assert.throws(() => parseRegionNotes({ ...doc, schema }), /不支持.*Unsupported/);
  }
  for (const dimensions of [null, [1], [0, 1], [1, 1.5], [1, '2'], [1, 2, 3]]) {
    assert.throws(() => parseRegionNotesWithMeta({ ...doc, dimensions }), /dimensions/);
  }
  for (const bad of [null, [], Object.create(doc), { ...doc, coordinates: 'raw' },
    { ...draft, binding: {} }, { ...draft, draftRev: -1 }, { ...draft, objects: null }]) {
    assert.throws(() => parseRegionNotesWithMeta(bad));
  }
});

test('same canvas cannot prove identity, orientation, file hash or grading geometry', () => {
  assert.deepEqual(binding.geometry, { cropZoom: 0, cropX: 0, cropY: 0, cropAspect: 0, straighten: 0, rotationVersion: 0 });
  assert.equal(normalizeGeometry({ straighten: 5 }).rotationVersion, 2);
  assert.equal(normalizeGeometry({ rotationVersion: 2 }).rotationVersion, 2);
  assert.deepEqual(normalizeBinding({ ...binding, path: 'hidden' }), binding);
  assert.ok(bindingsEqual(binding, structuredClone(binding)));
  assert.equal(bindingsEqual(null, null), false);
  for (const bad of [{ baseSha256: 'fake' }, { frameId: 0 }, { orientation: 9 }, { projectId: '' },
    { canvas: { width: -1, height: 2 } }, { geometry: { cropX: NaN } }]) {
    assert.equal(normalizeBinding({ ...binding, ...bad }), null);
  }
  for (const [patch, code] of [
    [{ projectId: 'other' }, 'project_mismatch'], [{ frameId: 2 }, 'frame_mismatch'],
    [{ baseVersion: 'v2' }, 'base_version_mismatch'], [{ baseSha256: 'b'.repeat(64) }, 'base_hash_mismatch'],
    [{ orientation: 2 }, 'orientation_mismatch'], [{ canvas: { width: 480, height: 320 } }, 'canvas_mismatch'],
    [{ geometry: { rotationVersion: 2 } }, 'geometry_mismatch']
  ]) {
    const incoming = { ...binding, ...patch };
    const result = classify({ rawBinding: incoming });
    assert.equal(result.status, 'mismatch');
    assert.deepEqual(result.reasons, [code]);
    assert.equal(bindingsEqual(incoming, binding), false);
  }
  const geometry = { cropAspect: 4, cropX: 2, cropY: -3, cropZoom: 5, straighten: 7 };
  const diff = classify({ rawBinding: { ...binding, geometry } });
  assert.deepEqual(diff.geometryDiff.sort(), Object.keys(binding.geometry).sort());
  const flipped = classify({ dimensions: [160, 240] });
  assert.deepEqual(flipped.canvasDiff, { from: [160, 240], to: [240, 160] });
  assert.deepEqual(flipped.reasons, ['canvas_mismatch', 'orientation_mismatch']);
  assert.deepEqual(classify({ dimensions: [240, 200] }).reasons, ['canvas_mismatch']);
});

test('import plans isolate replace, renumber every copy and block overflow atomically', () => {
  const plan = (mode, incomingMeta = meta, maxObjects) => planRegionImport({
    currentRegions: regions, currentBinding: binding, incomingMeta, mode, maxObjects
  });
  const replace = plan('replace');
  assert.deepEqual(replace.previewObjects, regions);
  assert.notEqual(replace.previewObjects[0].polygons, meta.objects[0].polygons);
  assert.equal(replace.bindingAction, 'keep');
  const merge = plan('merge-copy');
  assert.deepEqual(merge.previewObjects.map(r => r.id), [1, 3, 7, 8, 9, 10]);
  assert.equal(merge.previewObjects[0], regions[0]);
  assert.equal(plan('replace', { objects: regions }).bindingAction, 'confirm_bind');
  assert.equal(plan('replace', { objects: regions, dimensions: [1, 2] }).bindingAction, 'blocked');
  const incoming = { ...meta, objects: Array.from({ length: 10 }, (_, i) => object(i + 1)) };
  assert.deepEqual(plan('merge-copy', incoming), {
    ok: false, status: 'verified', reasons: [], oldCount: 3, newCount: 10, resultCount: 13,
    errorCode: 'max_objects', previewObjects: [], bindingAction: 'blocked'
  });
  assert.equal(plan('merge-copy', meta, 5).ok, false);
  assert.deepEqual(regions.map(r => r.id), [1, 3, 7]);
});

test('request sequences isolate object and kind, editor and geometry counters survive undo, replace and reuse', () => {
  const initial = state();
  const first = nextRequestSnapshot(initial, 'review', 1, { contextKey: 'round one' });
  const second = nextRequestSnapshot(first.nextState, 'review', 1);
  const other = nextRequestSnapshot(second.nextState, 'review', 3);
  const segment = nextRequestSnapshot(other.nextState, 'segment', null);
  assert.deepEqual(initial.seqs, {});
  assert.equal(first.snapshot.contextKey, 'round one');
  assert.equal(reason(first.snapshot, segment.nextState), 'superseded');
  assert.equal(reason(second.snapshot, segment.nextState), '');
  assert.equal(segment.nextState.seqs['segment:all'], 1);
  const deleted = syncRevisionState(segment.nextState, regions, regions.slice(1));
  const recreated = syncRevisionState(deleted, regions.slice(1), regions, { isUndoRedo: true });
  assert.equal(reason(second.snapshot, recreated), 'object_replaced');
  assert.equal(reason(other.snapshot, recreated), '');
  assert.ok(recreated.objectState[1].objectEpoch > initial.nextObjectEpoch);
  const cropped = syncRevisionState(recreated, regions, regions, { geometry: { cropX: 1 } });
  const undone = syncRevisionState(cropped, regions, regions, { isUndoRedo: true, geometry: {} });
  assert.equal(undone.geometryRev, 3);
  assert.equal(reason(other.snapshot, undone), 'geometry_changed');
  const replaced = syncRevisionState(undone, regions, regions, { isReplace: true });
  assert.equal(reason(segment.snapshot, replaced, 'segment'), 'editor_changed');
  for (const r of regions) assert.ok(replaced.objectState[r.id].objectEpoch > undone.nextObjectEpoch);
  const bumped = bumpEditorEpoch(replaced, { geometry: { straighten: 4 }, editorEpoch: 0, seqs: {} });
  assert.equal(bumped.geometryRev, 4);
  assert.equal(bumped.editorEpoch, 3);
  assert.equal(bumped.lockRev, replaced.lockRev + 1);
  assert.equal(nextRequestSnapshot(bumped, 'review', 1).snapshot.requestSeq, 3);
  assert.equal(reason(second.snapshot, { ...second.nextState, baseSha256: 'changed' }), 'base_changed');
  assert.equal(reason(second.snapshot, { ...second.nextState, frameId: 2 }), 'editor_changed');
});

test('edits during flight invalidate the right scope, even after undo and redo', () => {
  const a = nextRequestSnapshot(state(), 'assist', 1);
  const b = nextRequestSnapshot(a.nextState, 'review', 3);
  const all = nextRequestSnapshot(b.nextState, 'assist', null);
  for (const [patch, code, counter] of [
    [{ feather: 5 }, 'mask_changed', 'maskRev'], [{ polygons: [rect(0, 1)] }, 'mask_changed', 'maskRev'],
    [{ strokes: [{ op: 'add', center: [0.2, 0.2], radius: 0.1 }] }, 'mask_changed', 'maskRev'],
    [{ clickMask: { bytesB64: 'different' } }, 'mask_changed', 'maskRev'],
    [{ name: 'updated' }, 'notes_changed', 'notesRev'], [{ notes: [{ type: 'check', text: '' }] }, 'notes_changed', 'notesRev'],
    [{ params: { shadows: 5 } }, 'params_changed', 'paramsRev'], [{ enabled: false }, 'params_changed', 'paramsRev']
  ]) {
    const edited = [{ ...regions[0], ...patch }, ...regions.slice(1)];
    const next = syncRevisionState(all.nextState, regions, edited);
    assert.equal(reason(all.snapshot, next, 'assist'), code);
    assert.equal(reason(a.snapshot, next, 'assist'), code);
    assert.equal(reason(a.snapshot, next, 'segment'), code === 'mask_changed' ? code : '');
    assert.equal(reason(b.snapshot, next), '');
    const undo = syncRevisionState(next, edited, regions, { isUndoRedo: true });
    const redo = syncRevisionState(undo, regions, edited, { isUndoRedo: true });
    assert.equal(redo.objectState[1][counter], 4);
    assert.equal(reason(a.snapshot, undo), code);
  }
  for (const patch of [{ feather: 6 }, { enabled: false }, { id: 4 }, { notes: [{ type: 'adjust' }] }]) {
    const next = syncRevisionState(b.nextState, regions, [...regions.slice(0, 2), { ...regions[2], ...patch }]);
    assert.equal(reason(b.snapshot, next), 'lock_changed');
    assert.equal(reason(a.snapshot, next, 'assist'), 'lock_changed');
    assert.equal(reason(a.snapshot, next, 'segment'), '');
  }
});

test('late reviews cannot replace a current proposal, stale entries cannot preview, accept or revert', () => {
  const a = nextRequestSnapshot(state(), 'review', 1);
  const b = nextRequestSnapshot(a.nextState, 'review', 3);
  const reviews = mergeRegionReviews({ 8: proposal(8) }, [proposal(1), proposal(3)], null, { 1: a.snapshot, 3: b.snapshot });
  const late = quarantineStaleReview(reviews, [], { ...proposal(1), attempt: 2 }, 'superseded');
  assert.equal(late.reviewMap[1], reviews[1]);
  assert.equal(late.staleHistory[0].reason, 'superseded');
  const edited = [{ ...regions[0], name: 'new' }, ...regions.slice(1)];
  const rev = syncRevisionState(b.nextState, regions, edited);
  assert.equal(acceptObjectReview(edited, reviews, 1, rev).changed, false);
  assert.equal(previewRegionsWithPending(edited, reviews, 1, rev), edited);
  assert.equal(markReviewsStale(reviews, [], rev, { onlyIds: [3] }).reviewMap[1], reviews[1]);
  const out = markReviewsStale(reviews, late.staleHistory, rev);
  const stale = out.reviewMap[1];
  assert.equal(stale.status, 'stale');
  assert.equal(stale.staleReason, 'notes_changed');
  assert.equal(out.reviewMap[3], reviews[3]);
  assert.equal(out.reviewMap[8], reviews[8]);
  assert.equal(out.staleHistory.length, 2);
  assert.equal(markReviewsStale(out.reviewMap, out.staleHistory, rev).staleHistory.length, 2);
  assert.equal(acceptObjectReview(edited, out.reviewMap, 1).changed, false);
  assert.equal(rejectObjectReview(edited, out.reviewMap, 1).changed, false);
  assert.equal(previewRegionsWithPending(edited, out.reviewMap, 1), edited);
  assert.equal(pickFirstPendingObjectId(edited, out.reviewMap), 3);
  assert.equal(pickFirstPendingObjectId(regions, {
    1: { ...proposal(1), conflict: true }, 3: { ...proposal(3), lowConfidence: true }, 7: proposal(7)
  }), null);
  assert.equal(acceptObjectReview(regions, { 7: proposal(7) }, 7).changed, false);
  const history = Array.from({ length: 30 }, (_, i) => i);
  assert.deepEqual(appendStaleHistory(history, 30), [...history.slice(1), 30]);
  assert.deepEqual(appendStaleHistory(history, 30, 0), []);
});

test('accepted parameters can be reverted exactly until a manual edit changes paramsRev', () => {
  const { nextState, snapshot } = nextRequestSnapshot(state(), 'review', 1);
  const reviews = mergeRegionReviews({}, [proposal(1)], null, new Map([[1, snapshot]]));
  const accepted = acceptObjectReview(regions, reviews, 1, nextState);
  const after = syncRevisionState(nextState, regions, accepted.regions);
  const recorded = recordAcceptedParamsRev(accepted.reviewMap, 1, after);
  assert.equal(recorded[1].acceptedParamsRev, 2);
  assert.equal(markReviewsStale(recorded, [], after).reviewMap[1].status, 'accepted');
  assert.deepEqual(rejectObjectReview(accepted.regions, recorded, 1, after).regions, regions);
  const edited = structuredClone(accepted.regions);
  edited[0].params.shadows = 9;
  const manual = syncRevisionState(after, accepted.regions, edited);
  assert.deepEqual(rejectObjectReview(edited, recorded, 1, manual), {
    regions: edited, reviewMap: recorded, changed: false, staleReason: 'params_changed'
  });
  assert.equal(markReviewsStale(recorded, [], manual).reviewMap[1].status, 'stale');
  assert.equal(edited[0].params.shadows, 9);
});

test('stale review card escapes text and attribute values and offers only redo', () => {
  const payload = '"><img src=x>';
  const stale = { ...proposal(1), id: payload, status: 'stale', staleReason: payload,
    noteTrace: [{ noteIndex: payload, text: payload, status: payload }] };
  const esc = s => String(s).replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const btn = (op, title, cls, attr) => `<button data-do="${op}" ${attr}>${title}</button>`;
  assert.deepEqual(reviewStatusBadge(stale), { cls: 'reg-badge-stale', key: 'regRevStatus_stale' });
  const html = renderObjectReviewCard(stale, btn, esc);
  assert.match(html, /is-warn/);
  assert.match(html, /reg-badge-stale/);
  assert.match(html, /reg-rev-reason.*&lt;img/);
  assert.match(html, /reg-redoRev/);
  assert.doesNotMatch(html, /<img|reg-(accept|preview|reject)Rev/);
});

test('server draft stays active, recovery requires a valid, different, identity-matched local copy', () => {
  const recover = localDraft => resolveDraftRecovery({ serverDraft: draft, localDraft, currentBinding: binding });
  const local = { ...draft, objects: [object(10)] };
  assert.equal(recover(local).activeDraft, draft);
  assert.equal(recover(local).canOfferLocalRecovery, true);
  for (const other of [null, structuredClone(draft), { ...local, binding: null }, { ...local, objects: [{}] },
    { ...local, binding: { ...binding, frameId: 3 } }, { ...local, schema: 'shibaraw-region-draft/9' }]) {
    assert.equal(recover(other).canOfferLocalRecovery, false);
  }
});

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function frameFor(book, dir) {
  const p = book.create('Safety');
  const f = { id: 1, name: 'test.png', source: join(dir, 'test.png'), mark: 'edit',
    versions: {}, choice: 'original', analysis: {} };
  p.items.push(f);
  return { p, f, action: (op, fields) => book.action(p, { op, frame: f.id, ...fields }).regions };
}

async function assertNoActiveDraft(book, p) {
  const visible = book.view(p).items[0].regions;
  assert.deepEqual(visible.objects, []);
  assert.equal(hasActiveRegionEdits(visible.objects), false);
  assert.throws(() => book.action(p, { op: 'grade', frame: 1, base: 'original', params: {}, regions: visible.objects }), /请先调整/);
  assert.equal(book.inventory(p)[0].grade, undefined);
  assert.equal(learnTaste([p], []).samples, 0);
  const plan = await planLightroomSync(p, { checkAdjacent: false });
  assert.equal(plan.items[0].localGradeScope, undefined);
  await book.clearCache(p);
}

test('book draft CAS, single-level backup, clear, reload and reversible restore', async t => {
  const dir = await tempDir(t);
  const book = new Book(dir);
  const { p, f, action } = frameFor(book, dir);
  assert.throws(() => action('restoreRegions'), /No previous/);
  const saved = action('saveRegions', { objects: regions, binding, expectedDraftRev: 0 });
  assert.equal(saved.schema, REGION_DRAFT_SCHEMA);
  assert.equal(saved.draftRev, 1);
  assert.equal(saved.previous, null);
  const rev = book.data.rev;
  for (const op of ['saveRegions', 'clearRegions', 'restoreRegions']) {
    assert.throws(() => action(op, { expectedDraftRev: 0 }), /DRAFT_REV_CONFLICT/);
    assert.equal(f.regions, saved);
    assert.equal(book.data.rev, rev);
  }
  const cleared = action('clearRegions', { expectedDraftRev: 1 });
  assert.equal(cleared.draftRev, 2);
  assert.deepEqual(cleared.previous.objects, saved.objects);
  assert.deepEqual(cleared.previous.binding, binding);
  assert.ok(!Object.hasOwn(cleared.previous, 'previous'));
  await assertNoActiveDraft(book, p);
  const reloaded = new Book(dir);
  const project = reloaded.project(p.id);
  assert.deepEqual(project.items[0].regions, cleared);
  const restore = expectedDraftRev => reloaded.action(project, { op: 'restoreRegions', frame: 1, expectedDraftRev }).regions;
  const restored = restore(2);
  assert.equal(restored.draftRev, 3);
  assert.deepEqual(restored.objects, regions);
  assert.deepEqual(restored.binding, binding);
  assert.deepEqual(restored.previous.objects, []);
  const again = restore(3);
  assert.equal(again.draftRev, 4);
  assert.deepEqual(again.objects, []);
  assert.deepEqual(again.previous.objects, regions);
  assert.ok(!Object.hasOwn(again.previous, 'previous'));
});

test('book refuses unknown schema writes without exposing or dropping future data', async t => {
  const dir = await tempDir(t);
  const book = new Book(dir);
  const { p, f, action } = frameFor(book, dir);
  for (const schema of [REGION_SCHEMA, REGION_DEMO_SCHEMA, REGION_DRAFT_SCHEMA]) assert.ok(isSupportedRegionSchema(schema));
  const future = { schema: 'shibaraw-region-draft/9', objects: { opaque: true }, extra: 'preserve' };
  f.regions = structuredClone(future);
  book.save();
  assert.equal(isSupportedRegionSchema(future.schema), false);
  assert.deepEqual(book.view(p).items[0].regions, { unsupportedSchema: true, schema: future.schema, objects: [] });
  for (const op of ['saveRegions', 'clearRegions', 'restoreRegions']) assert.throws(() => action(op), /Unsupported/);
  await assertNoActiveDraft(book, p);
  assert.deepEqual(f.regions, future);
  assert.deepEqual(new Book(dir).project(p.id).items[0].regions, future);
});

test('failed atomic write restores both memory and disk, including absence of a first draft', async t => {
  for (const first of [false, true]) {
    const dir = await tempDir(t);
    const book = new Book(dir);
    const { f, action } = frameFor(book, dir);
    if (!first) action('saveRegions', { objects: regions });
    const rev = book.data.rev, prior = f.regions, disk = await readFile(book.path, 'utf8');
    await mkdir(book.path + '.tmp');
    for (const op of ['saveRegions', 'clearRegions']) {
      assert.throws(() => action(op, { objects: [object(2)] }), /EISDIR|EPERM|EACCES/);
      assert.equal(book.data.rev, rev);
      assert.equal(f.regions, prior);
      assert.equal(Object.hasOwn(f, 'regions'), !first);
      assert.equal(await readFile(book.path, 'utf8'), disk);
    }
  }
});

test('HTTP version and hash checks, upright binding, context echoes and authoritative action binding', async t => {
  const dir = await tempDir(t);
  const { book, server, url } = await serve(dir, { port: 0 });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(done => server.close(done));
  });
  const { p, f } = frameFor(book, dir);
  const makeImage = (width, color) => sharp({ create: { width, height: 160, channels: 3, background: color } })
    .withMetadata({ orientation: 6 }).png().toFile(f.source);
  await makeImage(240, '#4a6677');
  f.versions.original = { file: f.source, qa: {} };
  f.versions.crop = { file: f.source, qa: { grade: { params: { cropZoom: 8, straighten: 4 }, rotationVersion: 2 } } };
  const path = route => url + '/' + route + '?id=' + p.id;
  const post = (route, body) => fetch(path(route), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio': 'local', Origin: url },
    body: JSON.stringify({ frame: 1, ...body })
  });
  const expectError = async (response, pattern) => {
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, pattern);
  };
  const get = suffix => fetch(path('region-binding') + '&f=1' + suffix);
  assert.equal((await fetch(url + '/region-safety.js')).status, 200);
  for (const suffix of ['', '&v=bogus', '&v=__proto__']) await expectError(await get(suffix), /Invalid base version/);
  const { binding: actual } = await (await get('&v=original')).json();
  assert.deepEqual(actual, { ...binding, projectId: p.id, baseSha256: await hash(f.source), orientation: 6,
    canvas: { width: 160, height: 240 } });
  const crop = await (await get('&v=crop')).json();
  assert.deepEqual(crop.binding.geometry, normalizeGeometry({ cropZoom: 8, straighten: 4 }));
  const context = { requestContext: { run: 12 }, snapshot: { requestSeq: 4 } };
  for (const route of ['region-segment', 'region-assist', 'region-grade-agent']) {
    for (const version of [undefined, 0, 'constructor', 'bad']) {
      await expectError(await post(route, { version }), /Invalid base version/);
    }
    await expectError(await post(route, { version: 'original', expectedBaseSha256: 'wrong' }), /BASE_HASH_MISMATCH/);
    const res = await post(route, { version: 'original', expectedBaseSha256: actual.baseSha256, ...context,
      objects: [object(1)], point: [0.5, 0.5], useModel: false, editor: 'local', reviewer: 'local' });
    const data = await res.json();
    assert.equal(res.status, 200, data.error);
    assert.deepEqual(data.binding, actual);
    if (route !== 'region-segment') {
      assert.deepEqual(data.requestContext, context.requestContext);
      assert.deepEqual(data.snapshot, context.snapshot);
      assert.equal(data.baseSha256, actual.baseSha256);
    }
  }
  const action = fields => post('action', { binding, objects: regions, ...fields });
  await expectError(await action({ op: 'saveRegions', baseVersion: 'bad' }), /Invalid base version/);
  const saved = await (await action({ op: 'saveRegions', baseVersion: 'original', expectedDraftRev: 0 })).json();
  assert.deepEqual(saved.regions.binding, actual);
  const cleared = await (await action({ op: 'clearRegions', baseVersion: 'crop', expectedDraftRev: 1 })).json();
  assert.deepEqual(cleared.regions.binding, crop.binding);
  book.action(p, { op: 'mark', frame: 1, choice: 'crop' });
  book.action(p, { op: 'mark', frame: 1, choice: 'original' });
  assert.equal(f.choice, 'original');
  assert.deepEqual(new Book(dir).project(p.id).items[0].regions, cleared.regions);
  assert.equal(await hash(f.source), actual.baseSha256);
  const restored = await (await action({ op: 'restoreRegions', expectedDraftRev: 2 })).json();
  assert.deepEqual(restored.regions.binding, actual);
  const unbound = await (await action({ op: 'saveRegions', expectedDraftRev: 3 })).json();
  assert.equal(unbound.regions.binding, null);
  await makeImage(300, '#222222');
  await expectError(await post('region-assist', { version: 'original', expectedBaseSha256: actual.baseSha256 }), /BASE_HASH_MISMATCH/);
  assert.equal((await (await get('&v=original')).json()).binding.baseSha256, await hash(f.source));
});

test('16-bit changes preserve every locked and untouched sample at maxAbsDiff zero', () => {
  const width = 96, height = 64;
  const pixels = Uint16Array.from({ length: width * height * 3 }, (_, i) => 9000 + (i * 29) % 30000);
  const before = pixels.slice();
  const objects = normalizeRegionList([
    { ...object(1), params: { exposure: 50 } },
    { ...object(2, 'lock'), polygons: [rect(0.25, 0.5)] }
  ]);
  applyRegionEdits(pixels, width, height, 3, parseRegionNotes({ ...draft, objects }));
  const maxAbsDiff = [0, 0, 0];
  for (let i = 0; i < pixels.length; i++) {
    const x = Math.floor(i / 3) % width;
    const zone = x < width / 4 ? 0 : x < width / 2 ? 1 : 2;
    maxAbsDiff[zone] = Math.max(maxAbsDiff[zone], Math.abs(pixels[i] - before[i]));
  }
  assert.ok(maxAbsDiff[0] > 0);
  assert.equal(maxAbsDiff[1], 0);
  assert.equal(maxAbsDiff[2], 0);
});
