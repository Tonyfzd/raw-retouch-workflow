// Unified local AI model & runtime environment manager for ShibaRAW v2.0.
// Manages pinned, SHA-256 verified local ONNX models (U2NetP, DRUNet Color, SCUNet-PSNR),
// reports hardware acceleration (DirectML / CoreML / native CPU / WASM), memory & disk headroom,
// and performs safe install, integrity verification, and disk reclamation without touching photos.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { readFile, statfs, unlink } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DENOISE_MODELS, hasNativeOrt, hasOrtRuntime, hasWebOrt, isModelInstalled, modelsDir } from '../denoise/models.js';
import { digest as U2NET_DIGEST, installed as u2netInstalled, modelFile as u2netModelFile, size as U2NET_SIZE } from '../subject/model.js';
import { buildProxyEnv } from '../scripts/setup-denoise.js';

async function loadAppVersion() {
  const candidates = [
    new URL('../package.json', import.meta.url),
    new URL('../desktop/package.json', import.meta.url)
  ];
  for (const url of candidates) {
    try {
      const parsed = JSON.parse(await readFile(url, 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    } catch {}
  }
  return '2.0.0';
}

const appVersion = await loadAppVersion();

export const MANAGED_MODELS = Object.freeze({
  u2netp: Object.freeze({
    id: 'u2netp',
    name: 'U²-NetP Subject Mask',
    category: 'subject',
    license: 'Apache-2.0',
    get file() { return u2netModelFile(); },
    size: U2NET_SIZE,
    digest: U2NET_DIGEST,
    ramHintMb: 380,
    runtimeNeed: 'subject',
    script: resolve(import.meta.dirname, '../scripts/setup-subject.js'),
    scriptArgs: [],
    setupCmd: 'npm run setup:subject'
  }),
  drunet: Object.freeze({
    id: 'drunet',
    name: DENOISE_MODELS.drunet.name,
    category: 'denoise',
    license: 'MIT',
    get file() { return DENOISE_MODELS.drunet.file; },
    size: DENOISE_MODELS.drunet.size,
    digest: DENOISE_MODELS.drunet.digest,
    ramHintMb: 1750,
    runtimeNeed: 'denoise',
    script: resolve(import.meta.dirname, '../scripts/setup-denoise.js'),
    scriptArgs: ['drunet'],
    setupCmd: 'npm run setup:denoise:gpu'
  }),
  scunet_onnx: Object.freeze({
    id: 'scunet_onnx',
    name: DENOISE_MODELS.scunet_onnx.name,
    category: 'denoise',
    license: 'MIT / Apache-2.0',
    get file() { return DENOISE_MODELS.scunet_onnx.file; },
    size: DENOISE_MODELS.scunet_onnx.size,
    digest: DENOISE_MODELS.scunet_onnx.digest,
    ramHintMb: 1650,
    runtimeNeed: 'denoise',
    script: resolve(import.meta.dirname, '../scripts/setup-denoise.js'),
    scriptArgs: ['scunet'],
    setupCmd: 'npm run setup:denoise:gpu -- scunet'
  })
});

function getManagedSpec(id) {
  if (typeof id !== 'string' || !Object.hasOwn(MANAGED_MODELS, id)) {
    throw Error('未知的受管模型 / Unknown managed model: ' + id);
  }
  return MANAGED_MODELS[id];
}

function hasSubjectOrt() {
  return existsSync(new URL('../subject/node_modules/onnxruntime-web/package.json', import.meta.url));
}

function isRuntimeReady(spec) {
  return spec.runtimeNeed === 'subject' ? hasSubjectOrt() : hasOrtRuntime();
}

export function detectAcceleration({
  platform = process.platform,
  arch = process.arch,
  native = hasNativeOrt(),
  web = hasWebOrt()
} = {}) {
  if (native) {
    if (platform === 'win32') {
      return { backend: 'directml', label: 'DirectML GPU (Native ONNX)', hasNativeOrt: true, hasWebOrt: web, gpuAccelerated: true };
    }
    if (platform === 'darwin') {
      const label = arch === 'arm64'
        ? 'CoreML / Apple Silicon (Native ONNX)'
        : 'CoreML / macOS Intel (Native ONNX)';
      return { backend: 'coreml', label, hasNativeOrt: true, hasWebOrt: web, gpuAccelerated: true };
    }
    return { backend: 'cpu-native', label: 'Multi-Thread Native CPU (ONNX)', hasNativeOrt: true, hasWebOrt: web, gpuAccelerated: false };
  }
  if (web) {
    return { backend: 'wasm', label: 'WASM CPU (Fallback)', hasNativeOrt: false, hasWebOrt: true, gpuAccelerated: false };
  }
  return { backend: 'none', label: 'Not Installed', hasNativeOrt: false, hasWebOrt: false, gpuAccelerated: false };
}

function modelFileStat(spec, overrideFile) {
  const target = overrideFile || spec.file;
  const st = lstatSync(target, { throwIfNoEntry: false });
  return { target, st, filePresent: Boolean(st?.isFile()) };
}

async function hashFileBounded(target, expectedSize) {
  const hash = createHash('sha256');
  let bytesRead = 0;
  for await (const chunk of createReadStream(target)) {
    bytesRead += chunk.length;
    if (bytesRead > expectedSize) {
      throw Error('File size exceeded expected model size during verification');
    }
    hash.update(chunk);
  }
  return { bytesRead, sha256: hash.digest('hex') };
}

export async function inspectEnvironment({
  root,
  toggles = {},
  installState = {},
  zprocessActive = null,
  dngAvailable = false,
  photoshopAvailable = false,
  env = process.env
} = {}) {
  let diskFreeBytes = null;
  if (root) {
    try {
      const fsStat = await statfs(root);
      diskFreeBytes = fsStat.bavail * fsStat.bsize;
    } catch {}
  }
  const accel = detectAcceleration();
  const subjectOrt = hasSubjectOrt();
  const denoiseOrt = hasOrtRuntime();
  const models = Object.values(MANAGED_MODELS).map(spec => {
    const { st, filePresent } = modelFileStat(spec);
    const live = Object.hasOwn(installState, spec.id) ? installState[spec.id] : {};
    const runtimeReady = spec.runtimeNeed === 'subject' ? subjectOrt : denoiseOrt;
    const ready = spec.id === 'u2netp'
      ? u2netInstalled()
      : isModelInstalled(spec.id);
    const actualSize = filePresent ? st.size : 0;
    const enabled = spec.id === 'scunet_onnx' ? toggles.scunet_onnx !== false : true;
    return {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      license: spec.license,
      size: spec.size,
      actualSize,
      filePresent,
      runtimeReady,
      installed: ready,
      enabled,
      digest: spec.digest,
      ramHintMb: spec.ramHintMb,
      setupCmd: spec.setupCmd,
      installing: Boolean(live.active),
      received: Number(live.received || 0),
      total: Number(live.total || spec.size),
      error: String(live.error || '')
    };
  });

  const waifuConfigured = Boolean(env.RETOUCH_MODEL && isAbsolute(env.RETOUCH_MODEL));
  return {
    appVersion,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    desktopMode: env.SHIBA_DESKTOP === '1',
    updatePolicy: 'offline-first',
    hardware: {
      cpuCount: cpus().length,
      totalMemoryBytes: totalmem(),
      freeMemoryBytes: freemem(),
      diskFreeBytes
    },
    acceleration: accel,
    models,
    totalInstalledBytes: models.reduce((sum, m) => sum + (m.filePresent ? m.actualSize : 0), 0),
    totalCatalogBytes: models.reduce((sum, m) => sum + m.size, 0),
    connectors: {
      dngConverter: Boolean(dngAvailable),
      photoshop: Boolean(photoshopAvailable),
      zprocess: Boolean(zprocessActive),
      waifu2x: waifuConfigured && toggles.waifu2x !== false
    }
  };
}

export async function verifyManagedModel(id, { overrideFile } = {}) {
  const spec = getManagedSpec(id);
  const { target, st, filePresent } = modelFileStat(spec, overrideFile);
  if (!filePresent || st.isSymbolicLink()) {
    throw Error(`模型 ${spec.id} 尚未安装 / Model ${spec.id} is not installed`);
  }
  if (st.size !== spec.size) {
    throw Error(`模型 ${spec.id} SHA-256 校验失败 / Checksum mismatch for ${spec.id}`);
  }
  let bytesRead, sha256;
  try {
    ({ bytesRead, sha256 } = await hashFileBounded(target, spec.size));
  } catch {
    throw Error(`模型 ${spec.id} SHA-256 校验失败 / Checksum mismatch for ${spec.id}`);
  }
  if (bytesRead !== spec.size || sha256 !== spec.digest) {
    throw Error(`模型 ${spec.id} SHA-256 校验失败 / Checksum mismatch for ${spec.id}`);
  }
  return {
    id: spec.id,
    name: spec.name,
    ok: true,
    size: bytesRead,
    expectedSize: spec.size,
    sha256
  };
}

export async function removeManagedModel(id, { overrideFile } = {}) {
  const spec = getManagedSpec(id);
  const { target, st } = modelFileStat(spec, overrideFile);
  if (!st) return { id: spec.id, removed: false, freedBytes: 0 };
  if (!st.isFile() || st.isSymbolicLink()) {
    throw Error('拒绝删除非常规文件或符号链接 / Refusing to remove non-regular file or symlink');
  }
  // Ensure default target stays strictly inside the active models directory (with trailing separator)
  if (!overrideFile) {
    const modelsRoot = resolve(modelsDir());
    const rootWithSep = modelsRoot.endsWith(sep) ? modelsRoot : modelsRoot + sep;
    const resolvedTarget = resolve(fileURLToPath(spec.file));
    const inside = process.platform === 'win32'
      ? resolvedTarget.toLowerCase().startsWith(rootWithSep.toLowerCase())
      : resolvedTarget.startsWith(rootWithSep);
    if (!inside) {
      throw Error('模型路径越界 / Model path outside models directory');
    }
  }
  const freedBytes = st.size;
  await unlink(target);
  return { id: spec.id, removed: true, freedBytes };
}

export function startModelInstall(id, stateMap, { onDone } = {}) {
  const spec = getManagedSpec(id);
  const entry = Object.hasOwn(stateMap, id)
    ? stateMap[id]
    : (stateMap[id] = { active: false, received: 0, total: spec.size, error: '', child: null });
  const already = id === 'u2netp' ? u2netInstalled() : isModelInstalled(id);
  if (already) {
    entry.error = '';
    entry.received = spec.size;
    entry.total = spec.size;
    if (onDone) onDone(true);
    return { id, installed: true, started: false };
  }
  if (entry.active) return { id, installed: false, started: true };

  const existingStat = lstatSync(spec.file, { throwIfNoEntry: false });
  if (existingStat?.isFile() && existingStat.size === spec.size && !isRuntimeReady(spec)) {
    entry.received = spec.size;
    entry.total = spec.size;
    entry.error = `模型权重 ${spec.id} 已就绪，但缺少 ONNX Runtime，请在终端运行 ${spec.setupCmd} / Model file present, but ONNX runtime is missing — run ${spec.setupCmd}`;
    if (onDone) onDone(false, entry.error);
    return { id, installed: false, started: false, runtimeMissing: true, error: entry.error };
  }

  entry.active = true;
  entry.received = 0;
  entry.total = spec.size;
  entry.error = '';

  const { useEnvProxy, env } = buildProxyEnv(process.env);
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const args = useEnvProxy
    ? ['--use-env-proxy', spec.script, ...spec.scriptArgs]
    : [spec.script, ...spec.scriptArgs];

  const child = spawn(process.execPath, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  entry.child = child;
  let outBuf = '';
  let errBuf = '';
  let settled = false;
  const timer = setTimeout(() => { try { child.kill(); } catch {} }, 600_000);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    outBuf += chunk;
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) {
      const m = line.match(/^PROGRESS\s+(\d+)\s+(\d+)$/);
      if (m) {
        entry.received = Number(m[1]);
        entry.total = Number(m[2]);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    if (errBuf.length < 4000) errBuf += chunk;
  });

  const finish = (ok, reason) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (entry.child === child) entry.child = null;
    entry.active = false;
    const fileOk = Boolean(lstatSync(spec.file, { throwIfNoEntry: false })?.size === spec.size);
    if (ok && fileOk) {
      entry.received = entry.total;
      if (!isRuntimeReady(spec)) {
        entry.error = `模型权重 ${spec.id} 已下载并校验通过，但缺少 ONNX Runtime，请在终端运行 ${spec.setupCmd} / Model downloaded, but ONNX runtime is missing — run ${spec.setupCmd}`;
        if (onDone) onDone(false, entry.error);
      } else {
        entry.error = '';
        if (onDone) onDone(true);
      }
    } else {
      const detail = String(reason || '').trim().split(/\r?\n/).find(l => l.trim() && !/^\s*at\s/.test(l)) || '';
      entry.error = detail
        ? `下载或校验 ${spec.id} 模型失败：${detail.slice(0, 160)}`
        : `下载或校验 ${spec.id} 模型失败，请在终端运行 ${spec.setupCmd}`;
      if (onDone) onDone(false, entry.error);
    }
  };
  child.once('error', err => finish(false, err.message));
  child.once('close', code => finish(code === 0, errBuf || (code === null ? '下载超时或已中止' : `exit ${code}`)));
  return { id, installed: false, started: true };
}
