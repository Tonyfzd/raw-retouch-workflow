import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJob, parseArgs, parseBackend, summarizeRun, runProbe } from '../scripts/probe-onnx.js';

test('programmatic callers cannot select files, runtimes or unbounded runs',async()=>{
  for(const bad of [{runs:0},{runs:11},{runtime:'external'},{engine:'../other'}])
    await assert.rejects(runProbe({...parseArgs([]),...bad}),/INVALID_ARG/);
});

test('parseArgs accepts defaults and valid flags', () => {
  assert.deepEqual(parseArgs([]), { runtime: 'node', engine: 'drunet', runs: 1, cpu: false });
  assert.deepEqual(parseArgs(['--runtime', 'electron', '--engine', 'scunet_onnx', '--runs', '10', '--cpu']), { runtime: 'electron', engine: 'scunet_onnx', runs: 10, cpu: true });
  assert.deepEqual(parseArgs(['--runtime=node', '--engine=drunet', '--runs=3']), { runtime: 'node', engine: 'drunet', runs: 3, cpu: false });
});

test('parseArgs rejects invalid values and arbitrary paths without leaking input', () => {
  const bad = [['--runtime', 'bun'], ['--engine', 'bm3d'], ['--runs', '0'], ['--runs', '11'], ['--runs', '1.5'], ['--input', 'C:\\Users\\Alice\\a.nef'], ['C:\\secret.jpg'], ['--runtime']];
  for (const argv of bad) assert.throws(() => parseArgs(argv), /^Error: INVALID_ARG$/);
});

test('buildJob builds DML attempt 1 and forced CPU retry attempt 2', () => {
  assert.deepEqual(buildJob({ engine: 'drunet', cpu: false }), { type: 'version', engine: 'drunet', attempt: 1 });
  assert.deepEqual(buildJob({ engine: 'scunet_onnx', cpu: true }), { type: 'version', engine: 'scunet_onnx', attempt: 2, retryReason: 'ONNX_CHILD_CRASH', retryPhase: 'onnx_first_run_dml' });
});

test('summarizeRun parses backend and fails on silent provider fallback', () => {
  assert.deepEqual(parseBackend('drunet(dml,σ=6)'), { method: 'drunet(dml,σ=6)', backend: 'dml' });
  assert.deepEqual(parseBackend('drunet(dml,C:\\Users\\Alice)'), { method: null, backend: null });
  const ok = summarizeRun({ run: 1, expectedBackend: 'dml', result: { qa: { denoise: { method: 'drunet(dml,σ=6)' } } }, lastPhase: 'worker_done', durationMs: 42.6 });
  assert.deepEqual([ok.ok, ok.fallback, ok.backend, ok.lastPhase, ok.durationMs], [true, false, 'dml', 'worker_done', 43]);
  const fb = summarizeRun({ run: 2, expectedBackend: 'dml', result: { qa: { denoise: { method: 'drunet(cpu,σ=6)' } } }, lastPhase: 'worker_done', durationMs: 80 });
  assert.deepEqual([fb.ok, fb.fallback, fb.backend, fb.reason], [false, true, 'cpu', 'PROVIDER_FALLBACK']);
});

test('summarizeRun keeps privacy on native crash and strips unsafe phases', () => {
  const err = new Error('crash at C:\\Users\\Alice\\private.nef');
  const rec = summarizeRun({ run: 1, expectedBackend: 'dml', err, lastPhase: 'C:\\Users\\Alice\\bad', durationMs: 15, getDiag: () => ({ exitCode: 3221225477 }) });
  assert.deepEqual([rec.ok, rec.exitCode, rec.lastPhase, rec.reason], [false, 3221225477, null, 'ONNX_CHILD_CRASH']);
  assert.doesNotMatch(JSON.stringify(rec), /Alice|private\.nef|Users|crash at|:\\/i);
});

test('rejects freeform tokens and distinguishes timeouts',()=>{
  assert.equal(parseBackend('drunet(cpu,private)').method,null);
  const rec=summarizeRun({err:{code:'ONNX_CHILD_RUN_TIMEOUT'},lastPhase:'worker_private'});
  assert.equal(rec.reason,'TIMEOUT');
  assert.equal(rec.lastPhase,null);
});
