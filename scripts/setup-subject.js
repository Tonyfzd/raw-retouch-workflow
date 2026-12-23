import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { model, size, verify } from '../subject/model.js';
import { detectSystemProxy } from './setup-denoise.js';

const proxy = detectSystemProxy();
if (proxy && !process.env.SHIBA_PROXY_REEXEC) {
  const env = { ...process.env, SHIBA_PROXY_REEXEC: '1', HTTPS_PROXY: process.env.HTTPS_PROXY || proxy, HTTP_PROXY: process.env.HTTP_PROXY || proxy };
  const r = spawnSync(process.execPath, ['--use-env-proxy', ...process.argv.slice(1)], { stdio: 'inherit', env, windowsHide: true });
  process.exit(r.status ?? 1);
}

const url='https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx';
try{
  verify(await readFile(model));
}catch(e){
  if(e.code!=='ENOENT')throw e;
  const response=await fetch(url,{signal:AbortSignal.timeout(120000)});
  if(!response.ok||!response.url.startsWith('https:'))throw Error('Model download failed: '+response.status);
  const parts=[];
  let received=0;
  let lastReport=0;
  for await(const part of response.body){
    received+=part.length;
    if(received>size)throw Error('Unexpected model size');
    parts.push(part);
    const now=Date.now();
    if(now-lastReport>=300||received===size){
      lastReport=now;
      console.log(`PROGRESS ${received} ${size}`);
    }
  }
  const data=Buffer.concat(parts);
  verify(data);
  await mkdir(new URL('.',model),{recursive:true});
  await writeFile(model,data,{flag:'wx'});
}
console.log('U2NetP verified. Restart Studio to enable local subject protection.');
