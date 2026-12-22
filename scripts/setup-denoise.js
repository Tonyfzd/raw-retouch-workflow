import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DENOISE_MODELS, verifyModelBytes } from '../denoise/models.js';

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
    if (!picked) return '';
    return /^https?:\/\//i.test(picked) ? picked : `http://${picked}`;
  }
  if (/^socks/i.test(text)) return '';
  return /^https?:\/\//i.test(text) ? text : `http://${text}`;
}

export function detectSystemProxy(env = process.env) {
  const envProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (envProxy && envProxy.trim()) return envProxy.trim();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg.exe', [
        'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      ], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
      const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
      if (enabled && m) return parseWinProxy(m[1]);
    } catch {}
  }
  return '';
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

async function downloadFrom(url, spec) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.url.startsWith('https:')) {
    throw Error(`Download failed (${response.status}) for ${spec.id}`);
  }
  const parts = [];
  let received = 0;
  let lastReport = 0;
  for await (const chunk of response.body) {
    received += chunk.length;
    if (received > spec.size) throw Error(`Unexpected model size for ${spec.id}`);
    parts.push(chunk);
    const now = Date.now();
    if (now - lastReport >= 400 || received === spec.size) {
      lastReport = now;
      console.log(`PROGRESS ${received} ${spec.size}`);
    }
  }
  const data = Buffer.concat(parts);
  verifyModelBytes(spec.id, data);
  return data;
}

async function main() {
  const proxy = detectSystemProxy();
  if (proxy && !process.env.SHIBA_PROXY_REEXEC) {
    const env = { ...process.env, SHIBA_PROXY_REEXEC: '1', HTTPS_PROXY: process.env.HTTPS_PROXY || proxy, HTTP_PROXY: process.env.HTTP_PROXY || proxy };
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
    try {
      verifyModelBytes(id, await readFile(spec.file));
      console.log(`${spec.name} already verified.`);
      continue;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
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
    await mkdir(new URL('.', spec.file), { recursive: true });
    await writeFile(spec.file, data, { flag: 'wx' });
    console.log(`${spec.name} verified (SHA-256 OK).`);
  }
  console.log('Done. Restart Studio to use the installed open-source ONNX denoiser(s).');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(err => {
    console.error(err?.cause?.message || err?.message || err);
    process.exitCode = 1;
  });
}
