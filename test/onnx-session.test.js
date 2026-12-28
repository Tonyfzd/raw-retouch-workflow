import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Book } from '../studio/book.js';

import { shouldForceOnnxCpu, runWithOnnxPhase, isCpuRetry } from '../denoise/onnx-phases.js';
import { retryNotice } from '../studio/ui/recovery.js';

const WIN = { platform: 'win32', versions: { electron: '35.0.0' } };
const mkFrame = (id, src) => ({
  id, source: src, name: `s${id}.tif`, time: 1, size: 4, choice: 'original',
  mark: 'edit', stars: 0, analysis: { score: 80 }, versions: { original: { file: src, qa: {} } },
});
const snap = (j) => [j.id, 'cpuSession' in j, j.cpuSession];

test('Windows desktop ONNX CPU session toggle, retry, and reopen reset', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'shibaraw-onnx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'sample.tif'); writeFileSync(src, 'stub');
  let onStart, release, failLeft = 0;
  const started = new Promise((r) => { onStart = r; }), gate = new Promise((r) => { release = r; });
  const seen = [];
  const run = async (_, j) => {
    seen.push(snap(j));
    if (seen.length === 1) { onStart(); await gate; }
    if (failLeft > 0) { failLeft--; throw new Error('ort fail'); }
    return { file: src, qa: {} };
  };
  const book = new Book(root, run, { runtime: WIN, nativeOrt: true });
  assert.deepEqual(book.onnxCpuSessionState(), { supported: true, enabled: false });
  for (const bad of ['true', 1, null, undefined]) assert.throws(() => book.setOnnxCpuSession(bad));
  const p = book.create('CPU Session');
  const [f1, f2, f3, f4] = [1, 2, 3, 4].map((id) => mkFrame(id, src));
  p.items.push(f1, f2, f3, f4);
  const [j1, j2] = [f1, f2].map((f) => (book.enqueue(p, f, 'version', 'scunet_onnx'), p.jobs.at(-1)));
  book.save();
  const step1 = book.step();
  await Promise.race([started, step1]);
  book.setOnnxCpuSession(true);
  assert.deepEqual(book.onnxCpuSessionState(), { supported: true, enabled: true });
  assert.deepEqual(['cpuSession' in j1, 'cpuSession' in j2], [false, false]);
  release(); assert.equal(await step1, true);
  assert.equal('cpuSession' in j1, false);
  assert.equal(await book.step(), true);
  assert.equal(j2.cpuSession, true);
  book.setOnnxCpuSession(false);
  book.enqueue(p, f3, 'version', 'scunet_onnx'); const j3 = p.jobs.at(-1);
  failLeft = 2;
  assert.equal(await book.step(), true);
  book.setOnnxCpuSession(true); book.action(p, { op: 'retry', job: j3.id });
  assert.equal(await book.step(), true);
  assert.equal(j3.cpuSession, true);
  book.setOnnxCpuSession(false); book.action(p, { op: 'retry', job: j3.id });
  assert.equal(await book.step(), true);
  assert.equal('cpuSession' in j3, false);
  book.setOnnxCpuSession(true);
  book.enqueue(p, f4, 'version', 'scunet_onnx'); book.save(); const j4 = p.jobs.at(-1);
  const reopened = new Book(root, run, { runtime: WIN, nativeOrt: true });
  assert.deepEqual(reopened.onnxCpuSessionState(), { supported: true, enabled: false });
  assert.equal(await reopened.step(), true);
  assert.deepEqual(seen, [
    [j1.id, false, undefined], [j2.id, true, true], [j3.id, false, undefined],
    [j3.id, true, true], [j3.id, false, undefined], [j4.id, false, undefined],
  ]);
});

test('switching before a replay only defers to automatic CPU on a first-run DML crash', async t => {
  const root = mkdtempSync(join(tmpdir(), 'shibaraw-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'synthetic.tif');
  writeFileSync(src, 'stub');
  const seen = [];
  const book = new Book(root, async (_, j) => runWithOnnxPhase(() => {}, () => {
    seen.push([j.cpuSession === true, isCpuRetry(), shouldForceOnnxCpu()]);
    return { file: src, qa: {} };
  }, j), { runtime: WIN, nativeOrt: true });
  const p = book.create('Recovery');
  for (const retryPhase of ['worker_start', 'onnx_first_run_dml', undefined]) {
    const frame = mkFrame(p.items.length + 1, src);
    p.items.push(frame);
    book.enqueue(p, frame, 'version', 'drunet');
    Object.assign(p.jobs.at(-1), {attempt:1, retryReason:'ONNX_CHILD_CRASH', retryPhase});
  }
  book.setOnnxCpuSession(true);
  for (const job of p.jobs) {
    assert.equal(await book.step(), true);
    assert.equal(job.status, 'done');
  }
  assert.deepEqual(seen, [[true,false,true], [false,true,true], [true,false,true]]);
});

test('non-Windows, non-Electron, and non-native disable ONNX CPU session', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'shibaraw-onnx-unsup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const opts of [
    { runtime: { platform: 'darwin', versions: { electron: '35.0.0' } }, nativeOrt: true },
    { runtime: { platform: 'win32', versions: {} }, nativeOrt: true },
    { runtime: WIN, nativeOrt: false },
  ]) {
    const b = new Book(root, async () => ({}), opts);
    assert.deepEqual(b.onnxCpuSessionState(), { supported: false, enabled: false });
    assert.throws(() => b.setOnnxCpuSession(true));
    assert.throws(() => b.setOnnxCpuSession(false));
  }
});

test('manual CPU is scoped to the selected denoiser and distinct from recovery', async () => {
  const job = { type: 'version', cpuSession: true, attempt: 1, engine: 'drunet', status: 'running' };
  const check = extra => runWithOnnxPhase(() => {}, async () => {
    await new Promise(r => setImmediate(r));
    assert.equal(isCpuRetry(), false);
    return shouldForceOnnxCpu();
  }, { ...job, ...extra });
  assert.deepEqual(await Promise.all([
    check({}), check({engine:'scunet_onnx'}), check({cpuSession:false}), check({cpuSession:1}),
    check({type:'scan'}), check({engine:'chroma'}), check({grade:{}}), check({protection:{mode:'subject'}})
  ]), [true,true,false,false,false,false,false,false]);
  assert.equal(shouldForceOnnxCpu(), false);
  assert.match(retryNotice(job,'zh'),/手动指定 CPU/);
  assert.match(retryNotice({...job,status:'done'},'en'),/CPU selected manually/);
  assert.equal(retryNotice({...job,status:'queued'},'en'),'');
  assert.equal(retryNotice({...job,grade:{}},'en'),'');
});
