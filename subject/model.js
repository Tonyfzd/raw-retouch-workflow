import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

export function modelFile(env = process.env) {
  const override = typeof env?.SHIBA_MODELS_DIR === 'string' ? env.SHIBA_MODELS_DIR.trim() : '';
  return override
    ? pathToFileURL(join(resolve(override), 'u2netp.onnx'))
    : new URL('../work/models/u2netp.onnx', import.meta.url);
}

export const model = modelFile();
export const size = 4574861;
export const digest = '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8';
export const SUBJECT_UNCERTAIN = 'SUBJECT_UNCERTAIN';
export const SUBJECT_INVALID_OUTPUT = 'SUBJECT_INVALID_OUTPUT';
export const SUBJECT_SETUP_MISSING = 'SUBJECT_SETUP_MISSING';
export const SUBJECT_CHECKSUM_MISMATCH = 'SUBJECT_CHECKSUM_MISMATCH';
export const SUBJECT_RUNTIME_ERROR = 'SUBJECT_RUNTIME_ERROR';

const missing = '请先运行 npm run setup:subject / Run npm run setup:subject first';
const uncertain = '未找到可靠主体，请手动选区 / Uncertain subject. Pick a manual region.';
const malformed = '主体模型输出异常，未生成可靠主体 / Uncertain subject output: malformed model data.';

function subjectError(message, code) {
  return Object.assign(Error(message), { code });
}

export function hasSubjectOrt() {
  return existsSync(new URL('node_modules/onnxruntime-web/package.json', import.meta.url)) ||
    existsSync(new URL('../node_modules/onnxruntime-web/package.json', import.meta.url));
}

export function installed() {
  const st = lstatSync(modelFile(),{throwIfNoEntry:false});
  return !!st?.isFile() && st.size===size && hasSubjectOrt();
}

export function verify(bytes) {
  if(!bytes || bytes.length!==size || createHash('sha256').update(bytes).digest('hex')!==digest)
    throw subjectError('主体模型校验失败 / Subject model checksum mismatch', SUBJECT_CHECKSUM_MISMATCH);
}

const side=320, count=side*side;
export function probabilityMask(scores) {
  if(!scores || scores.length!==count) throw subjectError(malformed, SUBJECT_INVALID_OUTPUT);
  let low=1,high=0;
  for(let i=0;i<count;i++){
    const s=scores[i];
    if(typeof s!=='number'||!Number.isFinite(s)||s<0||s>1)
      throw subjectError(malformed, SUBJECT_INVALID_OUTPUT);
    low=Math.min(low,s);
    high=Math.max(high,s);
  }
  // Avoid stretching a nearly blank map to full contrast.
  if(high<.5 || high-low<.35)throw subjectError(uncertain, SUBJECT_UNCERTAIN);
  let foreground=0;
  const bytes=Buffer.alloc(count);
  for(let i=0;i<count;i++){
    const v=(scores[i]-low)/(high-low);
    if(v>=.5)foreground++;
    const t=Math.max(0, Math.min(1,(v-.15)/.7));
    bytes[i]=Math.round(255*t*t*(3-2*t));
  }
  if(foreground<count*.001 || foreground>count*.97)throw subjectError(uncertain, SUBJECT_UNCERTAIN);
  return {bytes,coverage:Math.round(1000*foreground/count)/10};
}

// The optional runtime reads its WASM from the installed npm package.
// Only the setup command has a network path. No user-supplied model or URLs.
export async function detectSubject(file) {
  if(!installed())throw subjectError(missing, SUBJECT_SETUP_MISSING);
  const bytes=await readFile(modelFile());
  verify(bytes);
  const rgb=await sharp(file).resize(side,side,{fit:'fill'}).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const input=new Float32Array(count*3);
  const mean=[.485,.456,.406],std=[.229,.224,.225];
  let peak=1;
  for(const x of rgb)peak=Math.max(peak,x);
  for(let c=0;c<3;c++)for(let i=0;i<count;i++)
    input[c*count+i]=(rgb[3*i+c]/peak-mean[c])/std[c];
  let session, result;
  try{
    const ort=await import('onnxruntime-web');
    ort.env.wasm.numThreads=1;
    session=await ort.InferenceSession.create(bytes,{executionProviders:['wasm']});
    const x=new ort.Tensor('float32',input,[1,3,side,side]);
    const name=session.outputNames[0];
    const outputs=await session.run({[session.inputNames[0]]:x},[name]);
    result=outputs[name].data;
  }catch{
    throw subjectError('本地主体识别失败，请检查安装 / Local subject inference failed. Check setup.', SUBJECT_RUNTIME_ERROR);
  }finally{
    if(session)await session.release();
  }
  return probabilityMask(result);
}
