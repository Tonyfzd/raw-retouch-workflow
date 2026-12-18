import sharp from 'sharp';
import { settings, transform } from './ui/color.js';
import { createReadStream } from 'node:fs';
import { mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isRaw, rawPreview, develop } from '../src/raw.js';
import { prepare, checkTiff, compose16 } from '../src/prepare.js';
import { zProcess } from '../src/zprocess.js';
import { analyze, quality } from './vision.js';

export const engines=['original','local','refine','median','guided','scunet','waifu2x'];

// Minimal zero-dependency EXIF reader for JPEG/TIFF/WebP previews.
export function parseExif(buf){
  if(!buf||buf.length<14)return null;
  const start=buf.subarray(0,6).toString('ascii')==='Exif\0\0'?6:0;
  if(start+8>buf.length)return null;
  const endian=buf.subarray(start,start+2).toString('ascii');
  const le=endian==='II';
  if(!le&&endian!=='MM')return null;
  const u16=o=>o+2<=buf.length?(le?buf.readUInt16LE(o):buf.readUInt16BE(o)):0;
  const u32=o=>o+4<=buf.length?(le?buf.readUInt32LE(o):buf.readUInt32BE(o)):0;
  if(u16(start+2)!==42)return null;
  const readIfd=offset=>{
    const map=new Map(), base=start+offset;
    if(offset<=0||base+2>buf.length)return map;
    const count=Math.min(u16(base),128);
    for(let i=0;i<count;i++){
      const e=base+2+i*12;
      if(e+12>buf.length)break;
      const tag=u16(e), type=u16(e+2), num=u32(e+4);
      const size={1:1,2:1,3:2,4:4,5:8,7:1,9:4,10:8}[type];
      if(!size||!num||num>256)continue;
      const bytes=size*num, pos=bytes<=4?e+8:start+u32(e+8);
      if(pos<start||pos+bytes>buf.length)continue;
      if(type===2)map.set(tag,buf.subarray(pos,pos+bytes).toString('latin1').replace(/\0.*$/,'').trim());
      else if(type===3)map.set(tag,u16(pos));
      else if(type===4)map.set(tag,u32(pos));
      else if(type===5){const den=u32(pos+4);if(den)map.set(tag,u32(pos)/den);}
    }
    return map;
  };
  const ifd0=readIfd(u32(start+4));
  const sub=ifd0.get(0x8769)?readIfd(ifd0.get(0x8769)):new Map();
  const make=ifd0.get(0x010f)||'', model=ifd0.get(0x0110)||'';
  const camera=model&&make&&model.toLowerCase().startsWith(make.toLowerCase())?model:[make,model].filter(Boolean).join(' ');
  const rawDate=sub.get(0x9003)||ifd0.get(0x0132);
  let time=null;
  if(typeof rawDate==='string'){
    const m=/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(rawDate);
    if(m){const ts=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6])/1000;if(Number.isFinite(ts)&&ts>0)time=Math.round(ts);}
  }
  const pos=n=>typeof n==='number'&&Number.isFinite(n)&&n>0?n:null;
  const iso=pos(sub.get(0x8827))?Math.round(sub.get(0x8827)):null;
  const shutter=pos(sub.get(0x829a));
  const aperture=pos(sub.get(0x829d))?Math.round(sub.get(0x829d)*10)/10:null;
  const focal=pos(sub.get(0x920a))?Math.round(sub.get(0x920a)*10)/10:null;
  const exif=[iso,shutter,aperture,focal,time].some(v=>v!==null)?{iso,shutter,aperture,focal,time}:null;
  return camera||exif?{camera,exif}:null;
}
export async function hash(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function guard(f){
  const st=await lstat(f.source);
  if(!st.isFile()||st.size!==f.size||st.mtimeMs!==f.time)throw Error('输入文件已变动，请新建项目');
}
async function scan(f,dir){
  const raw=isRaw(f.source);
  const {data,image}=raw?await rawPreview(f.source):{image:sharp(f.source).autoOrient()};
  const preview=join(dir,'view.jpg'), thumb=join(dir,'thumb.jpg');
  await image.resize(2000,2000,{fit:'inside',withoutEnlargement:true}).jpeg({quality:95}).toFile(preview);
  await sharp(preview).resize(520,520,{fit:'inside',withoutEnlargement:true}).jpeg({quality:87}).toFile(thumb);
  const analysis=await analyze(preview);
  const meta=await sharp(raw?preview:f.source).metadata();
  const parsed=raw?null:parseExif(meta.exif);
  return {preview,thumb,analysis,camera:data?.camera||parsed?.camera||'',
    exif:data?.exif||parsed?.exif||null,kind:data?.kind||meta.format,
    width:meta.autoOrient?.width||meta.width,height:meta.autoOrient?.height||meta.height};
}

async function base(f,dir){
  const file=join(dir,'frame.tif');
  if(isRaw(f.source))await develop(f.source,dir);
  else {
    const meta=await sharp(f.source).metadata();
    if((meta.pages??1)!==1)throw Error('请使用单层图像');
    await sharp(f.source).autoOrient().removeAlpha().toColourspace('rgb16')
      .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  }
  await checkTiff(file);
  return file;
}
async function renderColor(input,dir,params){
  const {data,info:{width,height,channels}}=await sharp(input).toColourspace('rgb16')
    .raw({depth:'ushort'}).toBuffer({resolveWithObject:true});
  if(channels!==3)throw Error('调色需要 RGB 图像');
  const pixels=new Uint16Array(data.buffer,data.byteOffset,data.byteLength/2);
  transform(pixels,3,settings(params));
  const file=join(dir,'graded.tif');
  await sharp(pixels,{raw:{width,height,channels}}).toColourspace('rgb16')
    .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  await checkTiff(file);
  return file;
}

async function version(f,dir,engine,grade){
  const original=f.versions.original;
  const warnings=[];
  let file;
  if(engine==='original')file=await base(f,dir);
  else {
    if(!original)throw Error('基准显影未完成，请先重试基准任务');
    if(grade){
      const input=f.versions[grade.base];
      if(!input)throw Error('调色底图缺失');
      file=await renderColor(input.file,dir,grade.params);
      warnings.push(...input.qa.warnings.filter(w=>w.includes('Subject protection')));
    }else if(engine==='local'||engine==='refine'||engine==='waifu2x'){
      if(engine==='waifu2x'&&!process.env.RETOUCH_MODEL)throw Error('请先配置 RETOUCH_MODEL');
      await prepare(original.file,dir,engine==='waifu2x'?process.env.RETOUCH_MODEL:undefined);
      file=engine==='refine'?await compose16(dir,join(dir,'refined.tif')):join(dir,'smooth.png');
    }else if(engine==='median'){
      file=join(dir,'median.tif');
      await sharp(original.file).pipelineColourspace('rgb16').median(3)
        .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
    }else {
      const report=await zProcess(original.file,dir,engine);
      file=join(dir,report.tiff);
      warnings.push(...report.warnings);
    }
  }
  const meta=await sharp(file).metadata();
  if(meta.depth!=='ushort'||meta.channels!==3)throw Error('未能保留 16 位 RGB');
  const qa=await quality(file,f.analysis,original?.qa);
  if(grade)qa.grade=grade;
  qa.warnings.push(...warnings);
  const preview=join(dir,'view.jpg');
  await sharp(file).resize(2000,2000,{fit:'inside',withoutEnlargement:true}).jpeg({quality:96}).toFile(preview);
  return {file,qa,preview};
}

export async function processFrame(f,job,dir){
  await guard(f);
  await mkdir(dir,{recursive:false});
  let value;
  if(job.type==='scan')value=await scan(f,dir);
  if(job.type==='version')value=await version(f,dir,job.engine,job.grade);
  if(job.type==='export'){
    const v=f.versions[job.engine];
    if(!v)throw Error('请先生成所选版本');
    const file=join(dir,'final.jpg');
    const {width,height,size}=await sharp(v.file).withIccProfile('srgb')
      .jpeg({quality:96,chromaSubsampling:'4:4:4'}).toFile(file);
    if(width!==v.qa.width||height!==v.qa.height)throw Error('导出尺寸异常');
    value={file,width,height,size,sha256:await hash(file),engine:job.engine};
  }
  await guard(f);
  return value;
}
