import { lstat, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelFile, size, verify } from '../subject/model.js';
import { buildProxyEnv, fetchVerifiedBytes, writeFileAtomic } from './setup-denoise.js';

const U2NETP_URL = 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx';

async function main() {
  const { useEnvProxy, env } = buildProxyEnv(process.env);
  if (useEnvProxy && !process.env.SHIBA_PROXY_REEXEC) {
    const r = spawnSync(process.execPath, ['--use-env-proxy', ...process.argv.slice(1)], { stdio: 'inherit', env, windowsHide: true });
    process.exit(r.status ?? 1);
  }

  const targetFile = modelFile();
  const st = await lstat(targetFile).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  let verified = false;
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Error('主体模型路径不是常规文件 / Refusing to overwrite non-regular file');
    }
    if (st.size === size) {
      try {
        verify(await readFile(targetFile));
        verified = true;
      } catch {
        // Corrupted existing file: re-download and atomically replace.
      }
    }
  }

  if (!verified) {
    const data = await fetchVerifiedBytes(U2NETP_URL, size, verify, {
      connectTimeoutMs: 25_000,
      bodyTimeoutMs: 120_000,
      progressIntervalMs: 300,
      label: 'u2netp'
    });
    await writeFileAtomic(targetFile, data);
  }
  console.log('U2NetP verified. Restart Studio to enable local subject protection.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err?.cause?.message || err?.message || err);
    process.exitCode = 1;
  });
}
