import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  SUBJECT_CHECKSUM_MISMATCH,
  SUBJECT_INVALID_OUTPUT,
  SUBJECT_SETUP_MISSING,
  SUBJECT_UNCERTAIN,
  detectSubject,
  probabilityMask,
  size,
  verify,
} from '../subject/model.js';
import { Book } from '../studio/book.js';
import { processFrame } from '../studio/process.js';
import {
  SUBJECT_UNCERTAIN_CODE,
  retryNotice,
  findSubjectRecovery,
  isProtectableBase,
  renderSubjectRecovery,
  resolveSubjectRecoveryAction,
  subjectRecoveryKey,
} from '../studio/ui/recovery.js';
import { dict } from '../studio/ui/i18n.js';

const SIDE = 320;
const COUNT = SIDE * SIDE;
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const makeT = lang => k => dict[lang][k] ?? k;

test('CPU recovery notice is scoped to automatic denoiser retries',()=>{
  const j={type:'version',engine:'drunet',retryPhase:'onnx_first_run_dml',retryReason:'ONNX_CHILD_CRASH',attempt:2,status:'running'};
  for(const lang of ['zh','en']){
    for(const status of ['running','done','failed'])assert.match(retryNotice({...j,status},lang),/CPU/);
    assert.match(retryNotice({...j,attempt:1,status:'queued',engine:'scunet_onnx'},lang),/CPU/);
    for(const x of [{grade:{}},{protection:{}},{attempt:3},{engine:'local'},{status:'queued'},{retryPhase:'worker_start'},{retryReason:'EBUSY'}]){
      assert.equal(retryNotice({...j,...x},lang),'');
    }
  }
});

test('subject/model emits stable SUBJECT_UNCERTAIN for low contrast and unreliable coverage while preserving thresholds', () => {
  assert.equal(SUBJECT_UNCERTAIN, 'SUBJECT_UNCERTAIN');
  assert.equal(SUBJECT_UNCERTAIN_CODE, SUBJECT_UNCERTAIN);

  // Peak below 0.5 -> SUBJECT_UNCERTAIN
  const dim = new Float32Array(COUNT);
  dim.fill(0.49, 0, SIDE * 80);
  assert.throws(() => probabilityMask(dim), err => err.code === SUBJECT_UNCERTAIN && /Uncertain/.test(err.message));

  // Contrast range (high - low) below 0.35 -> SUBJECT_UNCERTAIN
  const flat = new Float32Array(COUNT).fill(0.5);
  flat.fill(0.84, 0, SIDE * 80);
  assert.throws(() => probabilityMask(flat), err => err.code === SUBJECT_UNCERTAIN);

  // Exact boundary (high = 0.5, high - low = 0.35, 25% foreground) succeeds
  const boundary = new Array(COUNT).fill(0.15);
  boundary.fill(0.5, 0, SIDE * 80);
  assert.equal(probabilityMask(boundary).coverage, 25);

  // Coverage below 0.1% (< 102.4 px) -> SUBJECT_UNCERTAIN; 103 px succeeds
  const tiny = new Float32Array(COUNT);
  tiny.fill(1, 0, 102);
  assert.throws(() => probabilityMask(tiny), err => err.code === SUBJECT_UNCERTAIN);
  tiny[102] = 1;
  assert.equal(probabilityMask(tiny).coverage, 0.1);

  // Coverage above 97% (> 99328 px) -> SUBJECT_UNCERTAIN; 99328 px succeeds
  const huge = new Float32Array(COUNT);
  huge.fill(1, 0, 99329);
  assert.throws(() => probabilityMask(huge), err => err.code === SUBJECT_UNCERTAIN);
  huge[99328] = 0;
  assert.equal(probabilityMask(huge).coverage, 97);
});

test('subject/model differentiates malformed output, checksum and install errors from SUBJECT_UNCERTAIN', async t => {
  // Wrong length / missing data -> SUBJECT_INVALID_OUTPUT, not SUBJECT_UNCERTAIN
  for (const bad of [null, undefined, [], new Float32Array(COUNT - 1), new Float32Array(COUNT + 1)]) {
    assert.throws(
      () => probabilityMask(bad),
      err => err.code === SUBJECT_INVALID_OUTPUT && err.code !== SUBJECT_UNCERTAIN && /Uncertain/.test(err.message),
    );
  }

  // Non-finite or out-of-range scores -> SUBJECT_INVALID_OUTPUT, not SUBJECT_UNCERTAIN
  for (const badVal of [NaN, Infinity, -Infinity, -0.01, 1.01]) {
    const scores = new Float32Array(COUNT).fill(0.1);
    scores.fill(0.9, 0, SIDE * 80);
    scores[5] = badVal;
    assert.throws(
      () => probabilityMask(scores),
      err => err.code === SUBJECT_INVALID_OUTPUT && err.code !== SUBJECT_UNCERTAIN && /Uncertain/.test(err.message),
    );
  }

  // Corrupt weights -> SUBJECT_CHECKSUM_MISMATCH, not SUBJECT_UNCERTAIN
  assert.throws(
    () => verify(Buffer.alloc(size)),
    err => err.code === SUBJECT_CHECKSUM_MISMATCH && err.code !== SUBJECT_UNCERTAIN && /checksum/.test(err.message),
  );

  // Missing model installation -> SUBJECT_SETUP_MISSING, not SUBJECT_UNCERTAIN
  const prevDir = process.env.SHIBA_MODELS_DIR;
  const emptyDir = await mkdtemp(join(tmpdir(), 'no-subject-model-'));
  process.env.SHIBA_MODELS_DIR = emptyDir;
  t.after(async () => {
    if (prevDir === undefined) delete process.env.SHIBA_MODELS_DIR;
    else process.env.SHIBA_MODELS_DIR = prevDir;
    await rm(emptyDir, { recursive: true, force: true });
  });
  await assert.rejects(
    () => detectSubject('nonexistent.tif'),
    err => err.code === SUBJECT_SETUP_MISSING && err.code !== SUBJECT_UNCERTAIN && /setup:subject/.test(err.message),
  );
});

test('findSubjectRecovery matches only recent SUBJECT_UNCERTAIN failures on matching frame+base and hides when superseded', () => {
  const frame1 = { id: 1, versions: { original: { width: 640, height: 420 }, local: { width: 640, height: 420 }, drunet: { width: 640, height: 420 } } };
  const frame2 = { id: 2, versions: { original: { width: 640, height: 420 }, local: { width: 640, height: 420 } } };
  const failedSubject = {
    id: 'job-sub-1',
    type: 'version',
    frame: 1,
    engine: 'protect-aaaaaaaaaaaaaaaa',
    protection: { base: 'local', mode: 'subject' },
    status: 'failed',
    attempt: 1,
    started: 1000,
    code: SUBJECT_UNCERTAIN,
    error: 'Uncertain subject',
  };

  // Matching frame + base shows recovery
  const hit = findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [failedSubject] });
  assert.equal(hit?.jobId, 'job-sub-1');
  assert.equal(hit?.frameId, 1);
  assert.equal(hit?.base, 'local');

  // Non-matching frame, non-matching base, baseline or missing base do not show recovery
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame2, base: 'local', jobs: [failedSubject] }), null);
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'drunet', jobs: [failedSubject] }), null);
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'original', jobs: [failedSubject] }), null);
  assert.equal(isProtectableBase({ id: 1, versions: { local: {} } }, 'local'), false);
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: { id: 1, versions: { original: {} } }, base: 'local', jobs: [failedSubject] }), null);

  // Other error codes (malformed, setup, runtime, crash, missing code) do not trigger low-confidence recovery
  for (const code of [SUBJECT_INVALID_OUTPUT, SUBJECT_SETUP_MISSING, SUBJECT_CHECKSUM_MISMATCH, 'SUBJECT_RUNTIME_ERROR', 'ONNX_CHILD_CRASH', 'ENOSPC', undefined]) {
    assert.equal(
      findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [{ ...failedSubject, code }] }),
      null,
    );
  }

  // Unrelated jobs (other denoiser trial, grade, export, cancelled protection) do not supersede
  const unrelated = [
    failedSubject,
    { id: 'job-trial', type: 'version', frame: 1, engine: 'drunet', status: 'done', started: 1500 },
    { id: 'job-grade', type: 'version', frame: 1, engine: 'grade-1111111111111111', grade: { base: 'local' }, status: 'done', started: 1600 },
    { id: 'job-cancel', type: 'version', frame: 1, engine: 'protect-bbbbbbbbbbbbbbbb', protection: { base: 'local', mode: 'frame' }, status: 'cancelled', started: 1700 },
  ];
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: unrelated })?.jobId, 'job-sub-1');

  // Superseded by pending or completed manual/full-frame/subject protection on same frame + base
  for (const newer of [
    { id: 'job-man-q', type: 'version', frame: 1, engine: 'protect-bbbbbbbbbbbbbbbb', protection: { base: 'local', center: [0.5, 0.5], radius: 0.2 }, status: 'queued' },
    { id: 'job-frame-done', type: 'version', frame: 1, engine: 'protect-cccccccccccccccc', protection: { base: 'local', mode: 'frame', adaptive: { genre: 'general', level: 'light' } }, status: 'done', started: 2000 },
    { id: 'job-sub-err', type: 'version', frame: 1, engine: 'protect-dddddddddddddddd', protection: { base: 'local', mode: 'subject' }, status: 'failed', code: 'SUBJECT_RUNTIME_ERROR', started: 2100 },
  ]) {
    assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [failedSubject, newer] }), null);
  }

  // Retried job in earlier array slot with newer started timestamp supersedes older completed job
  const completedEarlier = {
    id: 'job-frame-old',
    type: 'version',
    frame: 1,
    engine: 'protect-cccccccccccccccc',
    protection: { base: 'local', mode: 'frame', adaptive: { genre: 'general', level: 'light' } },
    status: 'done',
    started: 2000,
  };
  const retriedFailed = { ...failedSubject, attempt: 2, started: 3000 };
  assert.equal(
    findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [retriedFailed, completedEarlier] })?.jobId,
    'job-sub-1',
  );

  // Local superseded token hides attempt 1 but allows retried attempt 2
  const superseded = new Set([subjectRecoveryKey('p1', failedSubject)]);
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [failedSubject], superseded }), null);
  assert.equal(findSubjectRecovery({ projectId: 'p1', frame: frame1, base: 'local', jobs: [retriedFailed], superseded })?.jobId, 'job-sub-1');
});

test('resolveSubjectRecoveryAction routes supported actions on exact base and guards stale frame/base/job', () => {
  const frame = { id: 3, versions: { original: {}, drunet: {}, local: {} } };
  const job = {
    id: 'job-u-3',
    type: 'version',
    frame: 3,
    engine: 'protect-1234567890abcdef',
    protection: { base: 'drunet', mode: 'subject' },
    status: 'failed',
    attempt: 1,
    started: 5000,
    code: SUBJECT_UNCERTAIN,
  };

  const manual = resolveSubjectRecoveryAction({
    kind: 'manual', projectId: 'p1', frame, base: 'drunet', jobs: [job],
    expectedJobId: 'job-u-3', expectedFrameId: '3', expectedBase: 'drunet',
  });
  assert.deepEqual(manual, {
    kind: 'manual',
    jobId: 'job-u-3',
    token: subjectRecoveryKey('p1', job),
    frameId: 3,
    base: 'drunet',
  });

  const full = resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job], genre: 'wildlife',
    expectedJobId: 'job-u-3', expectedFrameId: 3, expectedBase: 'drunet',
  });
  assert.deepEqual(full, {
    kind: 'full-frame',
    jobId: 'job-u-3',
    token: subjectRecoveryKey('p1', job),
    frameId: 3,
    base: 'drunet',
    actionOp: 'protect',
    payload: {
      frame: 3,
      base: 'drunet',
      mode: 'frame',
      adaptive: { genre: 'wildlife', level: 'light' },
      strength: 0,
    },
  });

  // Unknown genre falls back safely to 'general'
  const fallbackGenre = resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job], genre: 'not-a-genre',
    expectedJobId: 'job-u-3', expectedFrameId: 3, expectedBase: 'drunet',
  });
  assert.equal(fallbackGenre.payload.adaptive.genre, 'general');

  // Stale frame, stale base, stale job id, or superseded state are all rejected
  assert.equal(resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job],
    expectedJobId: 'job-u-3', expectedFrameId: 99, expectedBase: 'drunet',
  }), null);
  assert.equal(resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job],
    expectedJobId: 'job-u-3', expectedFrameId: 3, expectedBase: 'local',
  }), null);
  assert.equal(resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job],
    expectedJobId: 'job-other', expectedFrameId: 3, expectedBase: 'drunet',
  }), null);
  assert.equal(resolveSubjectRecoveryAction({
    kind: 'full-frame', projectId: 'p1', frame, base: 'drunet', jobs: [job],
    expectedJobId: 'job-u-3', expectedFrameId: 3, expectedBase: 'drunet',
    superseded: new Set([subjectRecoveryKey('p1', job)]),
  }), null);
});

test('renderSubjectRecovery is bilingual, accessible, concise, escaped, and free of confidence percentages', () => {
  const zhKeys = Object.keys(dict.zh).sort();
  const enKeys = Object.keys(dict.en).sort();
  assert.deepEqual(zhKeys, enKeys);

  assert.equal(renderSubjectRecovery(null, { t: makeT('en'), esc }), '');

  const rec = { jobId: 'job-"<1>', frameId: 2, base: 'local' };
  for (const lang of ['zh', 'en']) {
    const html = renderSubjectRecovery(rec, { t: makeT(lang), esc });
    assert.match(html, /<section class="subject-recovery" aria-labelledby="subject-recovery-title"/);
    assert.match(html, /<h2 id="subject-recovery-title"/);
    assert.match(html, /data-do="subjectRecoveryManual"/);
    assert.match(html, /data-do="subjectRecoveryFullFrame"/);
    assert.match(html, /data-job="job-&quot;&lt;1&gt;"/);
    assert.doesNotMatch(html, /<1>/);
    assert.doesNotMatch(html, /\d+\s*%/);
    assert.match(html, lang === 'en' ? /No AI mask or new version was created/ : /未生成 AI 蒙版或新版本/);
    assert.match(html, lang === 'en' ? /selection is unchanged/ : /原有选片未改动/);
  }

  const busyHtml = renderSubjectRecovery(rec, { t: makeT('en'), esc, busy: true });
  assert.equal(busyHtml.match(/ disabled>/g)?.length, 2);
});

test('Book propagates SUBJECT_UNCERTAIN, runs light full-frame recovery on correct base, keeps selection and hides once superseded', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'subject-recovery-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));

  const file = join(root, 'flat.tif');
  await sharp({ create: { width: 160, height: 120, channels: 3, background: '#5b6670' } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);

  const book = new Book(root, async (f, job, dir) => {
    if (job.type === 'version' && job.protection?.mode === 'subject') {
      probabilityMask(new Float32Array(COUNT).fill(0.1));
    }
    return processFrame(f, job, dir);
  });

  const p = book.create('Recovery Check');
  book.add(p, [{ file, name: 'flat.tif' }]);
  await book.drain();

  book.action(p, { op: 'trial', frame: 1, engines: ['local'] });
  await book.drain();
  book.action(p, { op: 'mark', frame: 1, choice: 'local', mark: 'edit' });
  const versionKeysBefore = Object.keys(p.items[0].versions);

  // Queue an AI subject job directly and let it fail with real SUBJECT_UNCERTAIN from probabilityMask
  book.enqueue(p, p.items[0], 'version', 'protect-0123456789abcdef', undefined, { base: 'local', mode: 'subject' });
  await book.drain();

  const viewAfterFail = book.view(p);
  const failedJob = viewAfterFail.jobs.find(j => j.engine === 'protect-0123456789abcdef');
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.code, SUBJECT_UNCERTAIN);
  assert.deepEqual(Object.keys(p.items[0].versions), versionKeysBefore);
  assert.equal(p.items[0].choice, 'local');
  assert.equal(p.items[0].mark, 'edit');

  // QA compare view resolves recovery on matching frame + base
  const rec = findSubjectRecovery({
    projectId: p.id,
    frame: viewAfterFail.items[0],
    base: 'local',
    jobs: viewAfterFail.jobs,
  });
  assert.equal(rec?.jobId, failedJob.id);

  // Explicit light full-frame recovery runs supported protect action on 'local' without changing selection
  const plan = resolveSubjectRecoveryAction({
    kind: 'full-frame',
    projectId: p.id,
    frame: viewAfterFail.items[0],
    base: 'local',
    jobs: viewAfterFail.jobs,
    genre: viewAfterFail.genre,
    expectedJobId: rec.jobId,
    expectedFrameId: rec.frameId,
    expectedBase: rec.base,
  });
  assert.ok(plan);

  book.action(p, { op: plan.actionOp, ...plan.payload });
  // Immediately hidden while queued
  const viewWhileQueued = book.view(p);
  assert.equal(findSubjectRecovery({
    projectId: p.id,
    frame: viewWhileQueued.items[0],
    base: 'local',
    jobs: viewWhileQueued.jobs,
  }), null);

  await book.drain();
  const viewAfterRecovery = book.view(p);
  const createdKey = Object.keys(p.items[0].versions).find(k => k.startsWith('protect-'));
  assert.ok(createdKey);
  assert.equal(p.items[0].versions[createdKey].qa.protection.mode, 'frame');
  assert.equal(p.items[0].versions[createdKey].qa.protection.base, 'local');
  assert.equal(p.items[0].versions[createdKey].qa.protection.adaptive.level, 'light');
  assert.equal(p.items[0].versions[createdKey].qa.subject, undefined);
  assert.equal(p.items[0].choice, 'local');
  assert.equal(p.items[0].mark, 'edit');

  // Remains hidden after recovery completes
  assert.equal(findSubjectRecovery({
    projectId: p.id,
    frame: viewAfterRecovery.items[0],
    base: 'local',
    jobs: viewAfterRecovery.jobs,
  }), null);
});
