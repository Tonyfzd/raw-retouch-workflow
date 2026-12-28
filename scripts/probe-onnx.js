import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { executeInChildProcess, getOnnxExitDiag } from '../studio/onnx-runner.js';
import { processFrame } from '../studio/process.js';
import { hasNativeOrt, isModelInstalled } from '../denoise/models.js';
import { isValidOnnxPhase } from '../denoise/onnx-phases.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIMES = new Set(['node', 'electron']);
const ENGINES = new Set(['drunet', 'scunet_onnx']);
const SAFE_ERRORS = new Set(['INVALID_ARG', 'WINDOWS_ONLY', 'RUNTIME_NOT_FOUND', 'NATIVE_ORT_MISSING', 'MODEL_UNAVAILABLE']);
const METHOD_RE = /^(drunet|scunet_onnx)\((dml|cpu|wasm)(?:,σ=\d+(?:\.\d+)?)?\)$/u;
const safePhase = p => (typeof p === 'string' && isValidOnnxPhase(p) ? p : null);

export function parseArgs(argv = []) {
  const opts = { runtime: 'node', engine: 'drunet', runs: 1, cpu: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--cpu') { opts.cpu = true; continue; }
    const eq = raw.indexOf('=');
    const key = eq > 0 ? raw.slice(0, eq) : raw;
    const val = eq > 0 ? raw.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || !val) throw new Error('INVALID_ARG');
    if (key === '--runtime' && RUNTIMES.has(val)) opts.runtime = val;
    else if (key === '--engine' && ENGINES.has(val)) opts.engine = val;
    else if (key === '--runs' && /^(?:[1-9]|10)$/.test(val)) opts.runs = Number(val);
    else throw new Error('INVALID_ARG');
  }
  return opts;
}

export const buildJob = ({ engine, cpu }) => (cpu
  ? { type: 'version', engine, attempt: 1, cpuSession: true }
  : { type: 'version', engine, attempt: 1 });

export function parseBackend(method) {
  const m = typeof method === 'string' ? method.match(METHOD_RE) : null;
  return m ? { method: m[0], backend: m[2].toLowerCase() } : { method: null, backend: null };
}

export function summarizeRun({ run, expectedBackend, result, err, lastPhase, durationMs, getDiag = getOnnxExitDiag }) {
  const diag = err ? getDiag(err) : null;
  const phase = safePhase(lastPhase) ?? safePhase(diag?.phase);
  const ms = Math.max(0, Math.round(Number(durationMs) || 0));
  if (err) {
    const exitCode = typeof diag?.exitCode === 'number' ? diag.exitCode : null;
    const reason = ['ETIMEDOUT','ONNX_CHILD_STARTUP_TIMEOUT','ONNX_CHILD_RUN_TIMEOUT','ONNX_CHILD_EXIT_TIMEOUT'].includes(err?.code)
      ? 'TIMEOUT'
      : err?.code === 'ONNX_CHILD_UNCLEAN_EXIT'
        ? 'ONNX_CHILD_UNCLEAN_EXIT'
        : (exitCode !== null && exitCode !== 0)
          ? 'ONNX_CHILD_CRASH'
          : 'RUN_FAILED';
    return { run, ok: false, expectedBackend, backend: null, method: null, fallback: false, lastPhase: phase, exitCode, durationMs: ms, reason };
  }
  const { method, backend } = parseBackend(result?.qa?.denoise?.method);
  const fallback = backend !== expectedBackend;
  return { run, ok: !fallback, expectedBackend, backend, method, fallback, lastPhase: phase, exitCode: 0, durationMs: ms, ...(fallback ? { reason: 'PROVIDER_FALLBACK' } : {}) };
}

async function createSyntheticJpg(filePath) {
  const w = 640, h = 420, buf = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0, i = 0, s = 0x12345678; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const n = (s >>> 24) & 31;
      buf[i++] = Math.min(255, ((x * 220) / w | 0) + n);
      buf[i++] = Math.min(255, ((y * 220) / h | 0) + n);
      buf[i++] = Math.min(255, (((x + y) * 110) / (w + h) | 0) + n);
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toFile(filePath);
}

export async function runProbe(opts) {
  if (!RUNTIMES.has(opts?.runtime) || !ENGINES.has(opts?.engine) || typeof opts.cpu !== 'boolean' || !Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 10) throw new Error('INVALID_ARG');
  if (process.platform !== 'win32') throw new Error('WINDOWS_ONLY');
  const execPath = opts.runtime === 'electron' ? path.resolve(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe') : process.execPath;
  if (!existsSync(execPath)) throw new Error('RUNTIME_NOT_FOUND');
  if (!hasNativeOrt()) throw new Error('NATIVE_ORT_MISSING');
  if (!isModelInstalled(opts.engine)) throw new Error('MODEL_UNAVAILABLE');
  const expectedBackend = opts.cpu ? 'cpu' : 'dml', t0 = performance.now();
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'shibaraw-onnx-probe-'));
  try {
    const [source, scanDir, origDir] = ['synthetic.jpg', 'scan', 'original'].map(p => path.join(scratch, p));
    await createSyntheticJpg(source);
    const { size, mtimeMs } = await fs.stat(source);
    const f = { source, size, time: mtimeMs, versions: {} };
    Object.assign(f, await processFrame(f, { type: 'scan' }, scanDir));
    f.versions.original = await processFrame(f, { type: 'version', engine: 'original' }, origDir);
    const setupMs = Math.round(performance.now() - t0), runs = [];
    for (let i = 1; i <= opts.runs; i += 1) {
      const runDir = path.join(scratch, `run-${i}`);
      let lastPhase = null, result = null, err = null;
      const tRun = performance.now();
      try {
        result = await executeInChildProcess(f, buildJob(opts), runDir, null, {
          execPath, onPhase: p => { const s = safePhase(p); if (s) lastPhase = s; }, runTimeoutMs: 120000,
        });
      } catch (e) { err = e; }
      runs.push(summarizeRun({ run: i, expectedBackend, result, err, lastPhase, durationMs: performance.now() - tRun }));
    }
    return { ok: runs.every(r => r.ok), runtime: opts.runtime, engine: opts.engine, expectedBackend, durations: { setupMs, totalMs: Math.round(performance.now() - t0) }, runs };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (process.argv[1] && path.relative(path.resolve(process.argv[1]), fileURLToPath(import.meta.url)) === '') {
  Promise.resolve().then(() => runProbe(parseArgs(process.argv.slice(2))))
    .then(r => { console.log(JSON.stringify(r, null, 2)); if (!r.ok) process.exitCode = 1; })
    .catch(e => { console.log(JSON.stringify({ ok: false, reason: SAFE_ERRORS.has(e?.message) ? e.message : 'PROBE_FAILED' })); process.exitCode = 1; });
}
