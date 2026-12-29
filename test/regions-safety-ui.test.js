import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang, dict } from '../studio/ui/i18n.js';
import { REGION_DRAFT_SCHEMA, REGION_SCHEMA } from '../studio/ui/regions.js';
import {
  planRegionImport, createRevisionState, syncRevisionState, nextRequestSnapshot
} from '../studio/ui/region-safety.js';

if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
}

const {
  regionToolbarHtml,
  regionPanelHtml,
  buildImportPreflightHtml,
  buildImportOverlaySvg,
  handleRegionCommand,
  handleRegionInput
} = await import('../studio/ui/region-editor.js');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const btn = (op, label, cls = '', extra = '') => `<button class="${cls}" data-do="${op}" ${extra}>${label}</button>`;
const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
const sampleBinding = (sha = 'a'.repeat(64)) => ({
  projectId: 'p1', frameId: 1, baseVersion: 'original', baseSha256: sha, orientation: 1,
  canvas: { width: 1200, height: 800 },
  geometry: { cropAspect: 0, cropZoom: 0, cropX: 0, cropY: 0, straighten: 0, rotationVersion: 0 }
});

test('v2.6.1 UI i18n parity covers all region keys in zh and en', () => {
  const zhKeys = Object.keys(dict.zh);
  const enKeys = Object.keys(dict.en);
  assert.equal(zhKeys.length, enKeys.length, 'zh and en dictionary key counts must match');
  for (const k of zhKeys) assert.ok(Object.hasOwn(dict.en, k), `Missing en key: ${k}`);
  for (const k of enKeys) assert.ok(Object.hasOwn(dict.zh, k), `Missing zh key: ${k}`);
});

test('v2.6.1 import preflight gates unverified/mismatch, merge overflow, and escapes XSS', () => {
  setLang('zh');
  const current = [{
    id: 1, name: 'Plane', polygons: [box(0.1, 0.2, 0.5, 0.6)],
    notes: [{ type: 'adjust', text: 'lift shadows' }], params: {}, feather: 8, enabled: true
  }];
  const incomingMeta = {
    schema: REGION_SCHEMA,
    dimensions: [1200, 800],
    hasLocalIdentity: false,
    rawBinding: null,
    objects: [{
      id: 2, name: '<script>alert(1)</script>', polygons: [box(0.6, 0.1, 0.9, 0.4)],
      notes: [{ type: 'lock', text: 'keep' }], params: {}, feather: 0, enabled: true
    }]
  };

  // Unverified: Replace & Merge start disabled until alignment confirmed
  const repUnv = planRegionImport({ currentRegions: current, incomingMeta, currentBinding: sampleBinding(), mode: 'replace' });
  const mrgUnv = planRegionImport({ currentRegions: current, incomingMeta, currentBinding: sampleBinding(), mode: 'merge-copy' });
  const htmlUnv = buildImportPreflightHtml(repUnv, mrgUnv, incomingMeta, btn, esc, false);
  assert.match(htmlUnv, /data-import-status="unverified"/);
  assert.match(htmlUnv, /id="regImportAlignChk"/);
  assert.match(htmlUnv, /data-import-action="replace" disabled/);
  assert.match(htmlUnv, /data-import-action="merge" disabled/);
  assert.ok(!htmlUnv.includes('<script>alert(1)'));

  const htmlAligned = buildImportPreflightHtml(repUnv, mrgUnv, incomingMeta, btn, esc, true);
  assert.ok(!htmlAligned.includes('data-import-action="replace" disabled'));
  assert.ok(!htmlAligned.includes('data-import-action="merge" disabled'));

  // Mismatch (same dims, different SHA-256): hard blocked even if aligned=true
  const badMeta = { ...incomingMeta, schema: REGION_DRAFT_SCHEMA, hasLocalIdentity: true, rawBinding: sampleBinding('b'.repeat(64)) };
  const repBad = planRegionImport({ currentRegions: current, incomingMeta: badMeta, currentBinding: sampleBinding('a'.repeat(64)), mode: 'replace' });
  const mrgBad = planRegionImport({ currentRegions: current, incomingMeta: badMeta, currentBinding: sampleBinding('a'.repeat(64)), mode: 'merge-copy' });
  const htmlBad = buildImportPreflightHtml(repBad, mrgBad, badMeta, btn, esc, true);
  assert.match(htmlBad, /data-import-status="mismatch"/);
  assert.match(htmlBad, /data-import-action="replace" disabled/);
  assert.match(htmlBad, /data-import-action="merge" disabled/);
  assert.match(htmlBad, /底图文件指纹不一致/);

  // SVG overlay preview escapes ids/attributes
  const svg = buildImportOverlaySvg(incomingMeta.objects, [1200, 800]);
  assert.match(svg, /^<svg /);
  assert.match(svg, /stroke-dasharray="6 3"/);
});

test('v2.6.1 panel renders draft status, recovery bar, unsupported read-only guard, summary jump & stale history', () => {
  setLang('zh');
  const regions = [
    { id: 1, name: 'Plane', polygons: [box(0.1, 0.1, 0.4, 0.4)], notes: [{ type: 'adjust', text: 'lift' }], params: {}, feather: 8, enabled: true },
    { id: 2, name: 'Sky', polygons: [box(0.5, 0.1, 0.9, 0.4)], notes: [{ type: 'adjust', text: 'cool' }], params: {}, feather: 8, enabled: true }
  ];
  const d = {
    regionMode: true, regionTool: 'rect', regionShow: true, activeRegionId: 1,
    regions, regionsDirty: true, regionDraftRev: 2, regionBindingStatus: 'verified',
    localRecoveryOffer: { objects: [regions[0]] },
    regionReviews: {
      1: { id: 1, status: 'stale', staleReason: '选区/蒙版/羽化已变更', proposedParams: { shadows: 12 }, noteTrace: [] },
      2: { id: 2, status: 'pending', proposedParams: { temperature: -8 }, noteTrace: [] }
    },
    regionStaleHistory: [{ id: 1, name: '<img src=x onerror=alert(1)>', reason: 'mask_changed', attempt: 2 }]
  };
  const f = { id: 1, regions: { draftRev: 2, previous: { objects: [regions[0]] } } };
  const html = regionPanelHtml(d, f, { regionAssist: {} }, btn, esc);
  assert.match(html, /reg-badge-unsaved/);
  assert.match(html, /data-do="reg-restorePrev"/);
  assert.match(html, /data-do="reg-useLocalRecovery"/);
  assert.match(html, /data-do="reg-jumpPending" data-value="2"/);
  assert.match(html, /reg-badge-stale/);
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('data-do="reg-acceptRev" data-value="1"'), 'Stale review must not offer accept');

  // Unsupported future schema locks toolbar and panel read-only
  const future = { ...d, regionUnsupportedSchema: 'shibaraw-region-draft/9', regions: [], localRecoveryOffer: null };
  const tb = regionToolbarHtml(future, btn);
  assert.match(tb, /data-do="reg-importJson"[^>]*disabled/);
  const fp = regionPanelHtml(future, { id: 1, regions: { unsupportedSchema: true, schema: 'shibaraw-region-draft/9', objects: [] } }, { regionAssist: {} }, btn, esc);
  assert.match(fp, /region-unsupported-banner/);
  assert.match(fp, /shibaraw-region-draft\/9/);
});

test('v2.6.1 handleRegionCommand enforces stale-response quarantine, conflict toast, and input-driven invalidation', async () => {
  setLang('zh');
  const regions = [
    { id: 1, name: 'Plane', polygons: [box(0.1, 0.1, 0.4, 0.4)], notes: [{ type: 'adjust', text: 'lift shadows' }], params: {}, feather: 8, enabled: true },
    { id: 2, name: 'Sky', polygons: [box(0.5, 0.1, 0.9, 0.4)], notes: [{ type: 'adjust', text: 'cool highlights' }], params: {}, feather: 8, enabled: true }
  ];
  const rev0 = createRevisionState({
    projectId: 'p1', frameId: 1, baseVersion: 'original', baseSha256: 'a'.repeat(64), geometry: {}, regions
  });
  const toasts = [];
  const d = {
    base: 'original', activeRegionId: 1, regions, regionsDirty: false, regionDraftRev: 3,
    regionBinding: sampleBinding('a'.repeat(64)), regionRevState: rev0,
    regionReviews: {}, regionStaleHistory: []
  };
  const editor = {
    id: 'p1', f: { id: 1, regions: { draftRev: 3 } }, d,
    state: { genre: 'general' },
    toast: msg => toasts.push(msg),
    render: () => {},
    ask: async () => true,
    action: async op => {
      if (op === 'saveRegions') throw Error('DRAFT_REV_CONFLICT: conflict');
      return {};
    }
  };
  const helpers = {
    commitRegions: (next, _undo, opts = {}) => {
      const prev = opts.prevRegions || structuredClone(d.regions);
      d.regions = next;
      d.regionRevState = syncRevisionState(d.regionRevState, prev, next, opts);
      d.regionsDirty = true;
    },
    recordUndoOnce: () => {},
    repaint: () => {},
    persistDraft: () => {}
  };

  // Conflict error preserves unsaved state and shows localized message
  await handleRegionCommand('save', '', editor, helpers);
  assert.equal(d.regionsDirty, true);
  assert.match(toasts.at(-1), /冲突/);

  // Editing text note in-place passes prevRegions so revision advances cleanly
  const beforeNotesRev = d.regionRevState.objectState[1].notesRev;
  handleRegionInput({ dataset: { regNoteText: '0' }, value: 'brighten fuselage shadows' }, editor, helpers);
  assert.equal(d.regionRevState.objectState[1].notesRev, beforeNotesRev + 1);

  // Batch stale vs valid sibling: mutate object 1 mid-flight, keep object 2 untouched
  const origFetch = globalThis.fetch;
  const origDocQuery = globalThis.document.querySelector;
  globalThis.document.querySelector = sel => (sel === '#regionPanel' ? { isConnected: true } : null);
  globalThis.fetch = async () => {
    // Simulate user editing object 1 BEFORE response arrives
    const prev = structuredClone(d.regions);
    const mutated = structuredClone(d.regions);
    mutated[0].feather = 16;
    d.regions = mutated;
    d.regionRevState = syncRevisionState(d.regionRevState, prev, mutated);
    return {
      ok: true,
      json: async () => ({
        binding: sampleBinding('a'.repeat(64)),
        engine: { editor: 'local', reviewer: 'local', rounds: 2 },
        summary: { proposed: 2, rejected: 0, failed: 0 },
        results: [
          { id: 1, name: 'Plane', status: 'pending', attempt: 1, beforeParams: {}, proposedParams: { shadows: 20 }, noteTrace: [] },
          { id: 2, name: 'Sky', status: 'pending', attempt: 1, beforeParams: {}, proposedParams: { temperature: -6 }, noteTrace: [] }
        ]
      })
    };
  };
  try {
    await handleRegionCommand('agentAll', '', editor, helpers);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document.querySelector = origDocQuery;
  }

  assert.equal(d.regionReviews[1].status, 'stale', 'Mutated object 1 response must be quarantined as stale');
  assert.equal(d.regionReviews[2].status, 'pending', 'Untouched sibling object 2 must remain valid pending');
  assert.equal(d.regionStaleHistory.length, 1);

  // Attempting to accept stale object 1 is blocked; jumpPending picks object 2
  await handleRegionCommand('acceptRev', '1', editor, helpers);
  assert.deepEqual(d.regions[0].params, {});
  await handleRegionCommand('jumpPending', '', editor, helpers);
  assert.equal(d.activeRegionId, 2);

  // Attempting to preview/accept superseded snapshot fails cleanly
  const reqCheck = nextRequestSnapshot(d.regionRevState, 'review', 2);
  d.regionRevState = reqCheck.nextState;
  await handleRegionCommand('acceptRev', '2', editor, helpers);
  assert.deepEqual(d.regions[1].params, {}, 'Superseded review must be rejected on accept');
});

test('v2.6.1 cross-review regressions: cross-photo guard, dirty-during-save, stale redo baseline, mismatch block & export dims', async () => {
  setLang('zh');
  const regionsA = [
    { id: 1, name: 'Boat', polygons: [box(0.1, 0.1, 0.4, 0.4)], notes: [{ type: 'adjust', text: 'lift shadows' }], params: { shadows: 5 }, feather: 8, enabled: true }
  ];
  const regionsB = [
    { id: 1, name: 'Mountain', polygons: [box(0.2, 0.2, 0.6, 0.6)], notes: [{ type: 'adjust', text: 'darken sky' }], params: { exposure: -10 }, feather: 8, enabled: true }
  ];
  const revA = createRevisionState({ projectId: 'p1', frameId: 1, baseVersion: 'original', baseSha256: 'a'.repeat(64), geometry: {}, regions: regionsA });
  const dA = {
    base: 'original', activeRegionId: 1, regions: structuredClone(regionsA), regionsDirty: true, regionDraftRev: 1,
    regionBinding: sampleBinding('a'.repeat(64)), regionBindingStatus: 'verified', regionRevState: revA,
    regionReviews: { 1: { id: 1, status: 'stale', beforeParams: { shadows: 5 }, proposedParams: { shadows: 20 }, attempt: 1, noteTrace: [] } },
    regionStaleHistory: [], regionPreviewPendingId: null
  };
  const dB = { base: 'original', activeRegionId: 1, regions: structuredClone(regionsB), regionsDirty: false, regionDraftRev: 1, regionRevState: createRevisionState({ projectId: 'p1', frameId: 2, baseVersion: 'original', baseSha256: 'b'.repeat(64), geometry: {}, regions: regionsB }) };
  const toasts = [];
  const editor = {
    key: 'ShibaRAW:p1:1', id: 'p1', f: { id: 1, regions: { draftRev: 1 } }, d: dA,
    input: { width: 1200, height: 800 },
    state: { genre: 'general' },
    toasts,
    toast: msg => toasts.push(msg),
    render: () => {},
    ask: async () => true,
    action: async op => {
      if (op === 'clearRegions') {
        // Simulate switching from photo A to photo B while clearRegions is awaiting!
        editor.key = 'ShibaRAW:p1:2';
        editor.f = { id: 2, regions: { draftRev: 1 } };
        editor.d = dB;
        return { regions: { draftRev: 2, objects: [] } };
      }
      if (op === 'saveRegions') {
        // Simulate editing shadows while saveRegions is in flight on photo A
        const prev = structuredClone(dA.regions);
        dA.regions[0].params.shadows = 27;
        dA.regionRevState = syncRevisionState(dA.regionRevState, prev, dA.regions);
        return { regions: { draftRev: 2, binding: sampleBinding('a'.repeat(64)), objects: prev } };
      }
      return {};
    }
  };
  const helpers = {
    isCurrent: (sk, sf, sb, se) => editor.key === sk && editor.f?.id === sf && editor.d?.base === sb && (editor.d?.regionRevState?.editorEpoch ?? 0) === se,
    commitRegions: (next, _u, opts = {}) => {
      const prev = opts.prevRegions || structuredClone(editor.d.regions);
      editor.d.regions = next;
      editor.d.regionRevState = syncRevisionState(editor.d.regionRevState, prev, next, opts);
    },
    persistDraft: () => {},
    repaint: () => {},
    clearLocalRecovery: () => {}
  };

  // 1. P0: clearRegions returning after switching to photo B must NOT clear B
  await handleRegionCommand('clearAll', '', editor, helpers);
  assert.equal(dB.regions.length, 1);
  assert.equal(dB.regions[0].name, 'Mountain');

  // Switch back to photo A for remaining checks
  editor.key = 'ShibaRAW:p1:1';
  editor.f = { id: 1, regions: { draftRev: 1 } };
  editor.d = dA;

  // 2. P1: edit during saveRegions must keep regionsDirty === true
  await handleRegionCommand('save', '', editor, helpers);
  assert.equal(dA.regionsDirty, true, 'Concurrent edit during save must remain unsaved');
  assert.equal(dA.regions[0].params.shadows, 27);

  // 3. P1: mismatch binding blocks save / restorePrev / clearAll
  dA.regionBindingStatus = 'mismatch';
  let called = false;
  editor.action = async () => { called = true; return {}; };
  await handleRegionCommand('save', '', editor, helpers);
  await handleRegionCommand('restorePrev', '', editor, helpers);
  await handleRegionCommand('clearAll', '', editor, helpers);
  assert.equal(called, false, 'Mismatch binding must block save, restorePrev, and clearAll');
  dA.regionBindingStatus = 'verified';

  // 4. P1: redoing a STALE review must NOT reuse old beforeParams (shadows: 5)
  let sentBefore = null;
  const origFetch = globalThis.fetch;
  const origDocQ = globalThis.document.querySelector;
  globalThis.document.querySelector = sel => (sel === '#regionPanel' ? { isConnected: true } : null);
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBefore = body.beforeParamsById;
    return {
      ok: true,
      json: async () => ({
        binding: sampleBinding('a'.repeat(64)),
        engine: { editor: 'local', reviewer: 'local', rounds: 2 },
        summary: { proposed: 1, rejected: 0, failed: 0 },
        results: [{ id: 1, name: 'Boat', status: 'pending', attempt: 2, beforeParams: { shadows: 27 }, proposedParams: { shadows: 35 }, noteTrace: [] }]
      })
    };
  };
  try {
    dA.regionPreviewPendingId = 99;
    await handleRegionCommand('redoRev', '1', editor, helpers);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document.querySelector = origDocQ;
  }
  assert.deepEqual(sentBefore, {}, 'Stale redo must start from current object params instead of old beforeParams');

  // 5. P2: exportJson uses binding.canvas dimensions rather than downscaled preview dimensions
  dA.regionBinding = { ...sampleBinding('a'.repeat(64)), canvas: { width: 6000, height: 4000 } };
  let exportedText = '';
  const origBlob = globalThis.Blob;
  const origCreateObj = globalThis.URL.createObjectURL;
  const origRevoke = globalThis.URL.revokeObjectURL;
  const origCreateEl = globalThis.document.createElement;
  globalThis.Blob = class FakeBlob { constructor(parts) { exportedText = parts.join(''); } };
  globalThis.URL.createObjectURL = () => 'blob:fake';
  globalThis.URL.revokeObjectURL = () => {};
  globalThis.document.createElement = () => ({ click() {} });
  try {
    await handleRegionCommand('exportJson', '', editor, helpers);
  } finally {
    globalThis.Blob = origBlob;
    globalThis.URL.createObjectURL = origCreateObj;
    globalThis.URL.revokeObjectURL = origRevoke;
    globalThis.document.createElement = origCreateEl;
  }
  assert.deepEqual(JSON.parse(exportedText).dimensions, [6000, 4000]);
});

test('v2.6.1 real editor integration: action->refresh->gradePage->grade, clearAll undo, localStorage crop, rejected redo & unknown schema undo', async () => {
  setLang('zh');
  const store = new Map();
  const prevLS = globalThis.localStorage;
  const prevQuery = globalThis.document.querySelector;
  const prevQueryAll = globalThis.document.querySelectorAll;
  const prevFetch = globalThis.fetch;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k)
  };
  const els = new Map();
  globalThis.document.querySelector = sel => els.get(sel) || null;
  globalThis.document.querySelectorAll = () => [];
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ binding: sampleBinding('a'.repeat(64)) })
  });

  try {
    const { gradePage, toneCommand, toneInput } = await import('../studio/ui/editor.js');
    const regions = [
      { id: 1, name: 'Plane', polygons: [box(0.1, 0.1, 0.4, 0.4)], notes: [{ type: 'adjust', text: 'lift shadows' }], params: { shadows: 5 }, feather: 8, enabled: true }
    ];
    const binding = sampleBinding('a'.repeat(64));
    const frame = {
      id: 1, name: 'plane.tif', analysis: { width: 1200, height: 800 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 1200, height: 800 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    const commonOpts = {
      id: 'proj-int', engines: { original: 'Original' }, btn, icon: () => '', esc,
      photo: () => '/photo', selected: 1, force: null,
      state: { rev: 1, genre: 'general', jobs: [], regionAssist: {} },
      toast: () => {}, render: () => {}, ask: async () => true
    };
    const calledOps = [];
    const action = async (op, payload) => {
      calledOps.push({ op, payload: structuredClone(payload) });
      if (op === 'saveRegions') {
        frame.regions = {
          schema: REGION_DRAFT_SCHEMA, binding, draftRev: frame.regions.draftRev + 1,
          updated: 2, objects: structuredClone(payload.objects), previous: { ...frame.regions, previous: null }
        };
        // Simulate app.js forced refresh rebuilding editor object reference!
        gradePage({ ...commonOpts, f: frame, action });
        return { regions: frame.regions };
      }
      if (op === 'clearRegions') {
        const prevSnap = { ...frame.regions, previous: null };
        frame.regions = {
          schema: REGION_DRAFT_SCHEMA, binding, draftRev: frame.regions.draftRev + 1,
          updated: 3, objects: [], previous: prevSnap
        };
        gradePage({ ...commonOpts, f: frame, action });
        return { regions: frame.regions };
      }
      return { ok: true };
    };

    // 1. P0 regression: tone-save with regions MUST still call grade after saveRegions triggers refresh -> gradePage!
    gradePage({ ...commonOpts, f: frame, action });
    await toneCommand('save');
    assert.deepEqual(calledOps.map(c => c.op), ['saveRegions', 'grade'], 'grade must run after saveRegions refresh');
    assert.equal(calledOps[1].payload.regions.length, 1);

    // 2. P1-7: clearAll on saved draft preserves undo so undo restores prior object!
    calledOps.length = 0;
    await toneCommand('reg:clearAll');
    assert.deepEqual(calledOps.map(c => c.op), ['clearRegions']);
    await toneCommand('undo');
    const htmlAfterUndo = gradePage({ ...commonOpts, f: frame, action });
    assert.match(htmlAfterUndo, /Plane/, 'Undo after clearAll must restore previous region object');

    // 3. P1-1: localStorage cropZoom: 20 restored on load then moved to 0 must invalidate geometryRev!
    const keyCrop = 'ShibaRAW:proj-crop:2';
    const frameCrop = {
      id: 2, name: 'crop.tif', analysis: { width: 1200, height: 800 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 1200, height: 800 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 2 }, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    store.set(keyCrop, JSON.stringify({
      base: 'original',
      params: { cropZoom: 20 },
      regionsDraft: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 2 }, objects: [{ ...regions[0], params: { shadows: 30 } }] }
    }));
    const cropOpts = { ...commonOpts, id: 'proj-crop', f: frameCrop, action: async () => ({}) };
    const cropHtml = gradePage(cropOpts);
    assert.match(cropHtml, /reg-useLocalRecovery/, 'Matching local recovery copy must be offered');
    // Toggling regionMode twice (off -> on) before deciding must NOT overwrite localStorage recovery copy!
    await toneCommand('regionMode');
    await toneCommand('regionMode');
    const persistedRaw = JSON.parse(store.get(keyCrop));
    assert.equal(persistedRaw.regionsDraft.objects[0].params.shadows, 30, 'Local recovery copy must survive persist()');

    // Create a pending review, then slide cropZoom back to 0 -> must flip review to stale!
    globalThis.document.querySelector = sel => (sel === '#regionPanel' ? { isConnected: true } : null);
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        binding: { ...binding, frameId: 2 },
        engine: { editor: 'local', reviewer: 'local', rounds: 2 },
        summary: { proposed: 1, rejected: 0, failed: 0 },
        results: [{ id: 1, name: 'Plane', status: 'pending', attempt: 1, beforeParams: { shadows: 5 }, proposedParams: { shadows: 18 }, noteTrace: [] }]
      })
    });
    await toneCommand('reg:agentOne');
    const fakeSlider = {
      id: '', dataset: { tone: 'cropZoom' }, value: '0',
      previousElementSibling: { querySelector: () => ({ textContent: '' }) }
    };
    toneInput(fakeSlider);
    const afterCropHtml = gradePage(cropOpts);
    assert.match(afterCropHtml, /data-status="stale"/, 'Sliding localStorage cropZoom from 20 to 0 must invalidate pending review');

    // 4. P1-2: rejected review redo after manual edit must NOT reuse old beforeParams (5)
    let sentRedoBefore = null;
    await toneCommand('reg:rejectRev', '1');
    const fakeToneSlider = { dataset: { regTone: 'shadows' }, value: '35', previousElementSibling: { querySelector: () => ({ textContent: '' }) } };
    toneInput(fakeToneSlider);
    globalThis.fetch = async (_u, init) => {
      sentRedoBefore = JSON.parse(init.body).beforeParamsById;
      return { ok: true, json: async () => ({ binding: { ...binding, frameId: 2 }, engine: { editor: 'local', reviewer: 'local', rounds: 2 }, summary: {}, results: [] }) };
    };
    await toneCommand('reg:redoRev', '1');
    assert.deepEqual(sentRedoBefore, {}, 'Rejected redo after manual edit must start from current params');

    // 5. P2-3: runtime switch to unknown future schema prevents undo from resurrecting old regions
    const frameFuture = { ...frameCrop, regions: { unsupportedSchema: true, schema: 'shibaraw-region-draft/9', objects: [] } };
    const futHtml = gradePage({ ...cropOpts, f: frameFuture });
    assert.match(futHtml, /shibaraw-region-draft\/9/);
    await toneCommand('undo');
    const futAfterUndo = gradePage({ ...cropOpts, f: frameFuture });
    assert.ok(!futAfterUndo.includes('data-do="reg-save" >'), 'Unknown schema must stay read-only');
    assert.equal(JSON.parse(store.get(keyCrop)).regionsDraft, undefined, 'persist must omit regionsDraft for unknown schema');

    // 6. P2-1: exportJson without binding omits dimensions instead of exporting downscaled preview dims
    let exportedNoBind = '';
    const origBlob = globalThis.Blob, origCO = globalThis.URL.createObjectURL, origRO = globalThis.URL.revokeObjectURL, origCE = globalThis.document.createElement;
    globalThis.Blob = class FakeBlob { constructor(parts) { exportedNoBind = parts.join(''); } };
    globalThis.URL.createObjectURL = () => 'blob:x';
    globalThis.URL.revokeObjectURL = () => {};
    globalThis.document.createElement = () => ({ click() {} });
    globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: 'offline' }) });
    const frameNoBind = {
      id: 3, name: 'nobind.tif', analysis: { width: 6000, height: 4000 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 6000, height: 4000 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding: null, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    try {
      gradePage({ ...commonOpts, id: 'proj-nb', f: frameNoBind, action: async () => ({}) });
      await toneCommand('reg:exportJson');
    } finally {
      globalThis.Blob = origBlob; globalThis.URL.createObjectURL = origCO; globalThis.URL.revokeObjectURL = origRO; globalThis.document.createElement = origCE;
    }
    assert.equal(JSON.parse(exportedNoBind).dimensions, undefined, 'Must omit dimensions when authoritative binding is unavailable');

    // 7. Identical local recovery copy must be cleared so subsequent edits persist properly
    const keySame = 'ShibaRAW:proj-same:4';
    const frameSame = {
      id: 4, name: 'same.tif', analysis: { width: 1200, height: 800 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 1200, height: 800 }, other: { width: 1200, height: 800 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 4 }, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    store.set(keySame, JSON.stringify({
      base: 'original', params: {},
      regionsDraft: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 4 }, objects: structuredClone(regions) }
    }));
    gradePage({ ...commonOpts, id: 'proj-same', f: frameSame, action: async () => ({}) });
    toneInput({ dataset: { regTone: 'shadows' }, value: '35', previousElementSibling: { querySelector: () => ({ textContent: '' }) } });
    assert.equal(JSON.parse(store.get(keySame)).regionsDraft.objects[0].params.shadows, 35, 'Subsequent edit must persist once identical candidate is cleared');

    // 8. First load with local base != server binding base must report mismatch and NOT offer recovery
    const keyDiff = 'ShibaRAW:proj-diff:5';
    const frameDiff = {
      id: 5, name: 'diff.tif', analysis: { width: 1200, height: 800 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 1200, height: 800 }, other: { width: 1200, height: 800 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 5, baseVersion: 'original' }, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    store.set(keyDiff, JSON.stringify({
      base: 'other', params: {},
      regionsDraft: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 5, baseVersion: 'original' }, objects: [{ ...regions[0], params: { shadows: 40 } }] }
    }));
    const diffHtml = gradePage({ ...commonOpts, id: 'proj-diff', f: frameDiff, action: async () => ({}) });
    assert.ok(!diffHtml.includes('reg-useLocalRecovery'), 'Mismatched base must never offer local recovery');
    assert.match(diffHtml, /底图不匹配/, 'Initial mismatched base must display mismatch badge');

    // 9. Late tone-save response after switching base must NOT write old binding back
    const frameLate = {
      id: 6, name: 'late.tif', analysis: { width: 1200, height: 800 }, mark: 'edit', choice: 'original',
      versions: { original: { width: 1200, height: 800 }, other: { width: 1200, height: 800 } },
      regions: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 6, baseVersion: 'original' }, draftRev: 1, updated: 1, objects: structuredClone(regions), previous: null }
    };
    const lateOps = [];
    const lateAction = async op => {
      lateOps.push(op);
      if (op === 'saveRegions') {
        // User switches base to 'other' while saveRegions is in flight!
        toneInput({ id: 'base', value: 'other', dataset: {} });
        return { regions: { schema: REGION_DRAFT_SCHEMA, binding: { ...binding, frameId: 6, baseVersion: 'original' }, draftRev: 2, objects: regions } };
      }
      return {};
    };
    gradePage({ ...commonOpts, id: 'proj-late', f: frameLate, action: lateAction });
    await toneCommand('save');
    const afterLateHtml = gradePage({ ...commonOpts, id: 'proj-late', f: frameLate, action: lateAction });
    assert.deepEqual(lateOps, ['saveRegions'], 'Late save after base switch must not queue grade');
    assert.ok(!afterLateHtml.includes('reg-badge-ok">已校验底图'), 'Old base binding must not mark new base verified');
  } finally {
    globalThis.localStorage = prevLS;
    globalThis.document.querySelector = prevQuery;
    globalThis.document.querySelectorAll = prevQueryAll;
    globalThis.fetch = prevFetch;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});
