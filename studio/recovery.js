import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, createWriteStream, constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, parse, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { rawPreview, isRaw } from '../src/raw.js';
import { guard, hash, processFrame } from './process.js';

const maxBytes=512*1024*1024;
const binary=process.platform==='win32'
  ? join(process.env.ProgramFiles||'C:\\Program Files','Adobe','Adobe DNG Converter','Adobe DNG Converter.exe')
  : process.platform==='darwin'?'/Applications/Adobe DNG Converter.app/Contents/MacOS/Adobe DNG Converter':null;
export const canConvert=()=>!!binary&&existsSync(binary);
export const eligible=(f,j)=>!!f?.analysis&&!f.versions.original&&isRaw(f.source)&&
  extname(f.source).toLowerCase()!=='.dng'&&j?.status==='failed'&&j.engine==='original'&&
  j.type==='version'&&j.code==='RAW_DECODE';

async function originals(f){
  await guard(f);
  const {dir,name}=parse(f.source);
  const sums=[await hash(f.source)];
  for(const base of [join(dir,name),f.source]){
    for(const suffix of ['.xmp','.XMP']){
      const side=base+suffix;
      try{
        if(!(await lstat(side)).isFile())throw Error('Invalid XMP');
        sums.push(await hash(side));
      }catch(e){if(e.code!=='ENOENT')throw e;sums.push(null);}
    }
  }
  return sums;
}

async function checkOriginals(f,sums){
  if(JSON.stringify(await originals(f))!==JSON.stringify(sums))throw Error('RAW / XMP changed');
}

// Confirm the DNGVersion field in TIFF IFD0 before trusting a file extension.
async function checkContainer(file){
  const st=await lstat(file);
  if(!st.isFile()||st.size>maxBytes||st.size<14)throw Error('Invalid size');
  const handle=await open(file,'r');
  try{
    const bytes=async(pos,size)=>{
      const buf=Buffer.alloc(size);
      if((await handle.read(buf,0,size,pos)).bytesRead!==size)throw Error('Truncated DNG');
      return buf;
    };
    const header=await bytes(0,8), order=header.toString('latin1',0,2);
    if(order!=='II'&&order!=='MM')throw Error('Invalid container');
    const read=(b,i,n=2)=>order==='II'?b.readUIntLE(i,n):b.readUIntBE(i,n);
    if(read(header,2)!==42)throw Error('Invalid TIFF');
    const pos=read(header,4,4), count=read(await bytes(pos,2),0);
    const entries=await bytes(pos+2,12*count);
    for(let i=0;i<entries.length;i+=12){
      if(read(entries,i)===50706&&read(entries,i+2)===1&&read(entries,i+4,4)===4&&entries[i+8]===1)return st;
    }
    throw Error('Missing DNGVersion');
  }finally{await handle.close();}
}

export function sameFrame(f,camera,exif,width,height){
  const normalized=s=>String(s??'').trim().toLowerCase().replace(/\s+/g,' ');
  if(!normalized(camera)||normalized(camera)!==normalized(f.camera)||
    !Number.isFinite(f.exif?.time)||f.exif.time<=0||f.exif.time!==exif?.time||
    ![width,height,f.width,f.height].every(n=>Number.isFinite(n)&&n>0)||
    Math.abs(width*f.height/(height*f.width)-1)>0.02)return false;
  for(const key of ['iso','shutter','aperture','focal']){
    const a=f.exif[key],b=exif[key];
    if(a&&b&&Math.abs(a/b-1)>0.015)return false;
  }
  return true;
}

async function convert(f,dir,sha){
  if(!canConvert())throw Error('Missing converter');
  // Conversion never receives the original path or its sidecar.
  const input=join(dir,'input'+extname(f.source)), out=join(dir,'converted');
  await mkdir(out);
  await copyFile(f.source,input,constants.COPYFILE_EXCL);
  if(await hash(input)!==sha)throw Error('Source changed');
  await promisify(execFile)(binary,['-c','-d',out,input],{timeout:120000,windowsHide:true});
  const files=(await readdir(out)).filter(n=>/\.dng$/i.test(n));
  if(files.length!==1)throw Error('Missing conversion');
  return join(out,files[0]);
}

// A small RGB comparison flags tonal differences, not identity or accuracy.
async function toneWarning(a,b){
  const mean=async path=>sharp(path).resize(1,1,{fit:'fill'}).removeAlpha().raw().toBuffer();
  const [x,y]=await Promise.all([mean(a),mean(b)]);
  const deltas=[0,1,2].map(i=>x[i]-y[i]);
  return Math.abs(deltas[0]*.21+deltas[1]*.72+deltas[2]*.07)>15||
    Math.max(...deltas)-Math.min(...deltas)>12;
}

export async function stageDng(f,projectDir,upload){
  const id=randomUUID(), dir=join(projectDir,id);
  const sums=await originals(f);
  await mkdir(dir);
  let file;
  if(upload){
    const size=Number(upload.headers['content-length']);
    if(!Number.isSafeInteger(size)||size<=0||size>maxBytes)throw Error('DNG size');
    file=join(dir,'input.dng');
    await pipeline(upload,createWriteStream(file,{flags:'wx'}));
  }else file=await convert(f,dir,sums[0]);
  const st=await checkContainer(file);
  const sha=await hash(file);
  if(sha===sums[0])throw Error('Same file');
  const {data:{camera,exif,sensor}}=await rawPreview(file);
  const sourceSize=f.sensor??(await rawPreview(f.source)).data.sensor;
  const dims=s=>[s?.width,s?.height].sort((a,b)=>a-b);
  const target=dims(sensor);
  if(!sameFrame(f,camera,exif,f.width,f.height)||dims(sourceSize).some((n,i)=>
    !Number.isFinite(n)||!Number.isFinite(target[i])||!n||Math.abs(target[i]/n-1)>0.02))
    throw Error('Frame mismatch');
  const version=await processFrame({...f,source:file,size:st.size,time:st.mtimeMs},
    {type:'version',engine:'original'},join(dir,'develop'));
  const {width,height}=version.qa;
  if(!sameFrame(f,camera,exif,width,height))throw Error('Aspect mismatch');
  await checkOriginals(f,sums);
  if(await hash(file)!==sha)throw Error('DNG changed');
  return {info:{id,camera,time:exif.time,width,height,toneWarning:await toneWarning(f.preview,version.preview),method:upload?'manual':'adobe'},
    file,sha,sums,version,output:await hash(version.file),preview:await hash(version.preview)};
}

export async function verifyDng(f,c){
  await checkOriginals(f,c.sums);
  if(await hash(c.file)!==c.sha||await hash(c.version.file)!==c.output||
    await hash(c.version.preview)!==c.preview)throw Error('DNG changed');
}
