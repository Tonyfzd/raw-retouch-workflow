import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DENOISE_MODELS, verifyModelBytes } from '../denoise/models.js';

const CONNECT_TIMEOUT_MS = 25_000;
const BODY_TIMEOUT_MS = 600_000;

function isHttpProxyUrl(val) {
  return typeof val === 'string' && /^https?:\/\/\S+/i.test(val.trim());
}

export function supportsEnvProxyFlag() {
  return Boolean(process.allowedNodeEnvironmentFlags?.has('--use-env-proxy'));
}

export function parseWinProxy(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  if (text.includes('=')) {
    const entries = new Map();
    for (const part of text.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k && v) entries.set(k, v);
    }
    const picked = entries.get('https') || entries.get('http') || '';
    if (!picked || /^socks/i.test(picked)) return '';
    return /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
  }
  if (/^socks/i.test(text)) return '';
  return /^https?:\/\//i.test(text) ? text : `http://${text}`;
}

export function detectSystemProxy(env = process.env) {
  const envVals = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);
  if (envVals.length) {
    return envVals.find(isHttpProxyUrl) || '';
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg.exe', [
        'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      ], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
      const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
      if (enabled && m) {
        const parsed = parseWinProxy(m[1]);
        return isHttpProxyUrl(parsed) ? parsed : '';
      }
    } catch {}
  }
  return '';
}

export function buildProxyEnv(baseEnv = process.env) {
  const hasExplicitEnv = Boolean(
    baseEnv.HTTPS_PROXY || baseEnv.https_proxy || baseEnv.HTTP_PROXY || baseEnv.http_proxy
  );
  const proxy = detectSystemProxy(baseEnv);
  const env = { ...baseEnv, SHIBA_PROXY_REEXEC: '1' };
  if (proxy && !hasExplicitEnv) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
  }
  const useEnvProxy = Boolean(proxy && supportsEnvProxyFlag());
  return { proxy, useEnvProxy, env };
}

export function candidateUrls(spec, env = process.env) {
  const out = [];
  const add = u => {
    if (typeof u === 'string' && u.startsWith('https://') && !out.includes(u)) out.push(u);
  };
  const custom = typeof env?.HF_ENDPOINT === 'string' ? env.HF_ENDPOINT.trim() : '';
  if (custom.startsWith('https://')) {
    const base = custom.replace(/\/+$/, '');
    add(spec.url.replace(/^https:\/\/huggingface\.co\//i, base + '/'));
  }
  add(spec.url);
  if (/^https:\/\/huggingface\.co\//i.test(spec.url)) {
    add(spec.url.replace(/^https:\/\/huggingface\.co\//i, 'https://hf-mirror.com/'));
  }
  return out;
}

export async function writeFileAtomic(target, data) {
  const targetPath = target instanceof URL ? fileURLToPath(target) : resolve(target);
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function fetchVerifiedBytes(url, expectedSize, verifyFn, {
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  bodyTimeoutMs = BODY_TIMEOUT_MS,
  progressIntervalMs = 400,
  label = 'model'
} = {}) {
  const ac = new AbortController();
  let connectTimer = setTimeout(() => {
    ac.abort(new Error(`Connect timeout (${connectTimeoutMs}ms) for ${url}`));
  }, connectTimeoutMs);
  let bodyTimer = null;
  try {
    const response = await fetch(url, { signal: ac.signal });
    clearTimeout(connectTimer);
    connectTimer = null;
    if (!response.ok || !response.url.startsWith('https:') || !response.body) {
      throw Error(`Download failed (${response.status}) for ${label}`);
    }
    bodyTimer = setTimeout(() => {
      ac.abort(new Error(`Download timeout (${bodyTimeoutMs}ms) for ${label}`));
    }, bodyTimeoutMs);
    const parts = [];
    let received = 0;
    let lastReport = 0;
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > expectedSize) throw Error(`Unexpected model size for ${label}`);
      parts.push(chunk);
      const now = Date.now();
      if (now - lastReport >= progressIntervalMs || received === expectedSize) {
        lastReport = now;
        console.log(`PROGRESS ${received} ${expectedSize}`);
      }
    }
    const data = Buffer.concat(parts);
    verifyFn(data);
    return data;
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
    if (bodyTimer) clearTimeout(bodyTimer);
  }
}

async function downloadFrom(url, spec) {
  return fetchVerifiedBytes(url, spec.size, data => verifyModelBytes(spec.id, data), {
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    bodyTimeoutMs: BODY_TIMEOUT_MS,
    progressIntervalMs: 400,
    label: spec.id
  });
}

async function main() {
  const { useEnvProxy, env } = buildProxyEnv(process.env);
  if (useEnvProxy && !process.env.SHIBA_PROXY_REEXEC) {
    const r = spawnSync(process.execPath, ['--use-env-proxy', ...process.argv.slice(1)], { stdio: 'inherit', env, windowsHide: true });
    process.exit(r.status ?? 1);
  }

  const args = process.argv.slice(2).map(s => s.toLowerCase());
  const targets = args.includes('all')
    ? ['drunet', 'scunet_onnx']
    : args.includes('scunet') || args.includes('scunet_onnx')
      ? ['scunet_onnx']
      : ['drunet'];

  for (const id of targets) {
    const spec = DENOISE_MODELS[id];
    const targetFile = spec.file;
    const st = await lstat(targetFile).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw Error(`模型路径不是常规文件 / Refusing to overwrite non-regular file: ${spec.id}`);
      }
      if (st.size === spec.size) {
        try {
          verifyModelBytes(id, await readFile(targetFile));
          console.log(`${spec.name} already verified.`);
          continue;
        } catch {
          // Corrupted existing file: fall through and re-download atomically.
        }
      }
    }
    console.log(`Downloading ${spec.name} (${(spec.size / 1048576).toFixed(1)} MiB)...`);
    let data = null;
    let lastErr = null;
    for (const url of candidateUrls(spec)) {
      try {
        data = await downloadFrom(url, spec);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!data) throw lastErr || Error(`Download failed for ${spec.id}`);
    await writeFileAtomic(targetFile, data);
    console.log(`${spec.name} verified (SHA-256 OK).`);
  }
  console.log('Done. Restart Studio to use the installed open-source ONNX denoiser(s).');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err?.cause?.message || err?.message || err);
    process.exitCode = 1;
  });
}
