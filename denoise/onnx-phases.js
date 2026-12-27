// Bounded, privacy-safe fixed phase breadcrumbs for Windows isolated ONNX jobs.
// Never carries paths, filenames, image data, or freeform strings.
import { AsyncLocalStorage } from 'node:async_hooks';

export const ONNX_PHASES = Object.freeze([
  'worker_start',
  'onnx_load_model',
  'onnx_read_input',
  'onnx_session_create_dml',
  'onnx_session_create_coreml',
  'onnx_session_create_cpu',
  'onnx_session_create_wasm',
  'onnx_session_ready',
  'onnx_first_run_dml',
  'onnx_first_run_coreml',
  'onnx_first_run_cpu',
  'onnx_first_run_wasm',
  'onnx_first_run_done',
  'onnx_write_output',
  'onnx_session_release',
  'onnx_session_released',
  'worker_done',
]);

export const MAX_ONNX_PHASE_EVENTS = 32;

const ONNX_PHASE_SET = new Set(ONNX_PHASES);
const phaseStore = new AsyncLocalStorage();

export function isValidOnnxPhase(value) {
  return typeof value === 'string' && ONNX_PHASE_SET.has(value);
}

export function isOnnxDenoiseBaseJob(job) {
  return job?.type === 'version' && !job.protection && !job.grade
    && ['drunet', 'scunet_onnx'].includes(job.engine);
}

export function runWithOnnxPhase(sink, fn, job) {
  if (typeof sink !== 'function') return fn();
  let count = 0;
  let last = null;
  const emit = phase => {
    if (count >= MAX_ONNX_PHASE_EVENTS || !isValidOnnxPhase(phase) || phase === last) return;
    count++;
    last = phase;
    try { sink(phase); } catch {}
  };
  const base = isOnnxDenoiseBaseJob(job);
  const cpuSession = base && job.cpuSession === true;
  const cpuRetry = base && !cpuSession && job.attempt === 2
    && job.retryReason === 'ONNX_CHILD_CRASH' && job.retryPhase === 'onnx_first_run_dml';
  return phaseStore.run({emit, cpuRetry, cpuSession}, fn);
}

export function shouldForceOnnxCpu() {
  return isCpuRetry() || phaseStore.getStore()?.cpuSession === true;
}

export function isCpuRetry() {
  return phaseStore.getStore()?.cpuRetry === true;
}

export function emitOnnxPhase(phase, sink) {
  if (!isValidOnnxPhase(phase)) return;
  if (typeof sink === 'function') {
    try { sink(phase); } catch {}
    return;
  }
  phaseStore.getStore()?.emit(phase);
}
