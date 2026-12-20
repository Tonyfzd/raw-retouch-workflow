import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { model, size, verify } from '../subject/model.js';

const url='https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx';
try{
  verify(await readFile(model));
}catch(e){
  if(e.code!=='ENOENT')throw e;
  const response=await fetch(url,{signal:AbortSignal.timeout(120000)});
  if(!response.ok||!response.url.startsWith('https:'))throw Error('Model download failed: '+response.status);
  const parts=[];
  let received=0;
  for await(const part of response.body){
    received+=part.length;
    if(received>size)throw Error('Unexpected model size');
    parts.push(part);
  }
  const data=Buffer.concat(parts);
  verify(data);
  await mkdir(new URL('.',model),{recursive:true});
  await writeFile(model,data,{flag:'wx'});
}
console.log('U2NetP verified. Restart Studio to enable local subject protection.');
