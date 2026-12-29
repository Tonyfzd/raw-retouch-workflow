import sharp from 'sharp';
import { settings, transform, hasTone, hasCrop, computeCropBox } from './ui/color.js';
import { applyRegionEdits, normalizeRegionList } from './ui/regions.js';
import { applyRegionDetailEdits, hasActiveDetailEdits } from './ui/region-detail.js';
import { createReadStream } from 'node:fs';
import { mkdir, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { isRaw, rawPreview, develop } from '../src/raw.js';
import { checkTiff } from '../src/prepare.js';
import { readSrgb16Raw, writeSrgb16Pipeline } from '../src/icc16.js';
import { runEngine } from './engines.js';
import { analyze, quality } from './vision.js';
import { protectRegion } from './protect.js';

export { engines } from './engines.js';

// Nikon type 3 MakerNote has its own TIFF origin and byte order. Expose
// only the quality tag, never the rest of the private camera metadata.
function nikonQuality(note){
  if(!note || note.length<20 || note.toString('latin1',0,7)!=='Nikon\0\x02')return;
  const tiff=note.subarray(10);
  const order=tiff.toString('latin1',0,2);
  if(order!=='II'&&order!=='MM')return;
  const read=(i,n=2)=>order==='II'?tiff.readUIntLE(i,n):tiff.readUIntBE(i,n);
  if(read(2)!==42)return;
  const dir=read(4,4);
  if(dir<8||dir+2>tiff.length)return;
  const count=read(dir);
  if(count>256||dir+2+12*count>tiff.length)return;
  for(let i=0;i<count;i++){
    const e=dir+2+i*12;
    if(read(e)!==4||read(e+2)!==2)continue;
    const size=read(e+4,4), pos=size<=4?e+8:read(e+8,4);
    if(!size||size>24||pos+size>tiff.length)return;
    const value=tiff.toString('latin1',pos,pos+size).split('\0')[0].trim();
    if(['FINE','NORMAL','BASIC'].includes(value))return value;
  }
}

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
      if(tag===0x927c&&type===7&&num>=20&&num<=65535){
        const pos=start+u32(e+8);
        if(pos+num<=buf.length)map.set(tag,buf.subarray(pos,pos+num));
        continue;
      }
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
  const jpegQuality=/^nikon\b/i.test(make)?nikonQuality(sub.get(0x927c)):undefined;
  return camera||exif?{camera,exif,...(jpegQuality&&{jpegQuality})}:null;
}
export async function hash(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function guard(f){
  const st=await lstat(f.source);
  if(!st.isFile()||st.size!==f.size||st.mtimeMs!==f.time)throw Object.assign(Error('输入文件已变动，请新建项目'),{code:'SOURCE_CHANGED'});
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
  return {preview,thumb,analysis,sensor:data?.sensor,camera:data?.camera||parsed?.camera||'',
    exif:data?.exif||parsed?.exif||null,kind:data?.kind||meta.format,
    ...(data?.rawCompression&&{rawCompression:data.rawCompression}),
    ...(meta.format==='jpeg'&&parsed?.jpegQuality&&{jpegQuality:parsed.jpegQuality}),
    width:meta.autoOrient?.width||meta.width,height:meta.autoOrient?.height||meta.height};
}

async function base(f,dir,referencePreview){
  const file=join(dir,'frame.tif');
  let developed=null;
  if(isRaw(f.source)){
    const autoBridge=process.env.RETOUCH_AUTO_BRIDGE!=='0'&&extname(f.source).toLowerCase()!=='.dng';
    developed=await develop(f.source,dir,{
      bridge:autoBridge?'auto':'off',
      colorProfile:'camera',
      ...(referencePreview&&{referencePreview})
    });
  }else {
    const meta=await sharp(f.source).metadata();
    if((meta.pages??1)!==1)throw Error('请使用单层图像');
    await sharp(f.source).autoOrient().removeAlpha().toColourspace('rgb16')
      .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  }
  await checkTiff(file);
  return {file,developed};
}
function iccDescText(buf){
  if(!Buffer.isBuffer(buf)||buf.length<132||buf.toString('ascii',36,40)!=='acsp')return '';
  const count=buf.readUInt32BE(128);
  if(count>128||132+count*12>buf.length)return '';
  for(let i=0;i<count;i++){
    const e=132+i*12;
    if(buf.toString('ascii',e,e+4)!=='desc')continue;
    const off=buf.readUInt32BE(e+4), len=buf.readUInt32BE(e+8);
    if(off<132||len<12||off+len>buf.length)return '';
    const type=buf.toString('ascii',off,off+4);
    if(type==='desc'){
      const slen=buf.readUInt32BE(off+8);
      if(slen>len-12)return '';
      return buf.toString('ascii',off+12,off+12+slen).replace(/\0.*$/,'').trim();
    }
    if(type==='mluc'&&len>=28){
      const recOff=buf.readUInt32BE(off+24), recLen=buf.readUInt32BE(off+20);
      if(recOff+recLen>len)return '';
      let s='';
      for(let j=0;j+1<recLen;j+=2)s+=String.fromCharCode(buf.readUInt16BE(off+recOff+j));
      return s.replace(/\0.*$/,'').trim();
    }
  }
  return '';
}
function isSrgbIcc(buf){
  const d=iccDescText(buf).toLowerCase();
  return /^srgb\b/.test(d)&&!/p3|adobe|prophoto|rec\.?\s*2020|wide\s*gamut/.test(d);
}
async function renderColor(input,dir,params,maskOpt=null,regions=null,detailOpt=null){
  const s=settings(params);
  const {pixels,width,height,channels}=await readSrgb16Raw(input);
  if(channels!==3)throw Error('调色需要 RGB 图像');
  let regionSummary=null;
  let regionDetailSummary=null;
  let workPixels=pixels;
  if(regions?.length&&hasActiveDetailEdits(regions)){
    let cleanFile=detailOpt?.cleanFile||null;
    let cleanEngine=detailOpt?.cleanEngine||'chroma';
    let fallbackFrom=null;
    let tempCleanDir=null;
    try{
      if(!cleanFile){
        tempCleanDir=await mkdtemp(join(dir,'regdet-'));
        const reqEng=['chroma','local','drunet','scunet_onnx'].includes(detailOpt?.engine)?detailOpt.engine:'chroma';
        try{
          const built=await runEngine(reqEng,input,tempCleanDir,detailOpt?.engineToggles||null);
          cleanFile=built.file;
          cleanEngine=reqEng;
        }catch{
          if(reqEng==='chroma')throw Error('本地色度降噪不可用 / Local chroma denoiser unavailable');
          fallbackFrom=reqEng;
          cleanEngine='chroma';
          const built=await runEngine('chroma',input,tempCleanDir,null);
          cleanFile=built.file;
        }
      }
      const [baseMeta,cleanMeta]=await Promise.all([sharp(input).metadata(),sharp(cleanFile).metadata()]);
      if(cleanMeta.width!==width||cleanMeta.height!==height||cleanMeta.depth!=='ushort'||cleanMeta.channels!==3||
         cleanMeta.space!=='rgb16'||(cleanMeta.pages??1)!==1||(cleanMeta.orientation??1)!==1){
        throw Error('降噪底图尺寸或位深不匹配 / Clean base dimensions or depth mismatch');
      }
      if(!baseMeta.icc||!cleanMeta.icc||(!cleanMeta.icc.equals(baseMeta.icc)&&!(isSrgbIcc(baseMeta.icc)&&isSrgbIcc(cleanMeta.icc)))){
        throw Error('降噪底图色彩配置不一致 / Clean base ICC profile mismatch');
      }
      const cleanRaw=await readSrgb16Raw(cleanFile);
      const det=applyRegionDetailEdits(pixels,cleanRaw.pixels,width,height,3,regions,{
        genre:detailOpt?.genre||'general',
        baseMeta:detailOpt?.baseDenoise?{denoise:detailOpt.baseDenoise}:null
      });
      workPixels=det.pixels;
      regionDetailSummary={
        ...det.summary,
        cleanEngine,
        ...(fallbackFrom&&{fallbackFrom}),
        alreadyDenoised:Boolean(detailOpt?.baseDenoise)
      };
    }finally{
      if(tempCleanDir)await rm(tempCleanDir,{recursive:true,force:true});
    }
  }
  if(regions?.length){
    regionSummary=applyRegionEdits(workPixels,width,height,3,regions,hasTone(s)?s:null);
  }else if(hasTone(s)){
    const orig=maskOpt?new Uint16Array(workPixels):null;
    transform(workPixels,3,s);
    if(maskOpt&&orig){
      const maskBuf=await sharp(maskOpt.file).resize(width,height,{fit:'fill'}).greyscale().raw().toBuffer();
      const subj=maskOpt.scope==='subject';
      for(let p=0,i=0;p<maskBuf.length;p++,i+=3){
        const a=maskBuf[p]/255;
        const w=subj?a:1-a;
        const inv=1-w;
        workPixels[i]=Math.round(orig[i]*inv+workPixels[i]*w);
        workPixels[i+1]=Math.round(orig[i+1]*inv+workPixels[i+1]*w);
        workPixels[i+2]=Math.round(orig[i+2]*inv+workPixels[i+2]*w);
      }
    }
  }
  const file=join(dir,'graded.tif');
  let out=sharp(workPixels,{raw:{width,height,channels}}).toColourspace('rgb16');
  if(hasCrop(s)){
    if(s.straighten){
      const rot=await out.pipelineColourspace('rgb16').rotate(s.straighten/10,{background:{r:0,g:0,b:0}})
        .toColourspace('rgb16').raw({depth:'ushort'}).toBuffer({resolveWithObject:true});
      const box=computeCropBox(width,height,s,rot.info.width,rot.info.height);
      // Sharp infers raw sample depth from the typed array, never from Buffer bytes.
      const rgb16=new Uint16Array(rot.data.buffer,rot.data.byteOffset,rot.data.byteLength/2);
      out=sharp(rgb16,{raw:{width:rot.info.width,height:rot.info.height,channels:3}})
        .extract({left:box.left,top:box.top,width:box.width,height:box.height})
        .toColourspace('rgb16');
    }else{
      const box=computeCropBox(width,height,s,width,height);
      out=out.extract({left:box.left,top:box.top,width:box.width,height:box.height});
    }
  }
  await writeSrgb16Pipeline(out,file);
  await checkTiff(file);
  return {file,regionSummary,regionDetailSummary};
}

async function version(f,dir,engine,grade,protection,referencePreview,engineToggles=null){
  const original=f.versions.original;
  const warnings=[];
  let file,denoise,subject,developed;
  if(engine==='original'){
    const out=await base(f,dir,referencePreview);
    file=out.file;
    developed=out.developed;
  }else {
    if(!original)throw Error('基准显影未完成，请先重试基准任务');
    if(protection){
      const input=f.versions[protection.base];
      if(!input)throw Error('保护区底图缺失');
      file=join(dir,'protected.tif');
      subject=await protectRegion(original.file,input.file,file,protection);
      denoise=input.qa.denoise;
      warnings.push(...input.qa.warnings.filter(w=>w.includes('Subject protection')));
    }else if(grade){
      const input=f.versions[grade.base];
      if(!input)throw Error('调色底图缺失');
      let maskOpt=null;
      const regions=grade.regions?.length?normalizeRegionList(grade.regions):null;
      if(regions&&grade.mask!=null)throw Error('多对象局部修图不可与主体/背景单蒙版同时启用 / Cannot combine regions with single mask');
      if(grade.mask!=null){
        if(!['subject','background'].includes(grade.mask.scope))throw Error('无效的调色范围 / Invalid grade mask');
        const mv=f.versions[grade.mask.version];
        if(!mv?.qa?.subject||input.qa.cropped)throw Error('找不到与底图对齐的主体蒙版');
        maskOpt={file:join(dirname(mv.file),'subject.png'),scope:grade.mask.scope};
      }
      let detailOpt=null;
      if(regions&&hasActiveDetailEdits(regions)){
        const reqEng=typeof grade.detailEngine==='string'&&['chroma','local','drunet','scunet_onnx'].includes(grade.detailEngine)
          ? grade.detailEngine : 'auto';
        const isAlreadyDenoised=Boolean(
          input.qa?.denoise||
          ['local','chroma','median','refine','guided','scunet','drunet','scunet_onnx','waifu2x'].includes(grade.base)||
          input.qa?.protection?.base||
          input.qa?.grade?.regionDetailSummary?.appliedCount>0
        );
        // Only reuse a pre-rendered denoised version when it was derived directly from 'original'
        // (never from another base, and never blending the input version with itself).
        const existingClean=grade.base==='original'&&reqEng!=='auto'&&reqEng!==grade.base&&
          f.versions[reqEng]?.file&&!f.versions[reqEng]?.qa?.cropped
          ? f.versions[reqEng].file : null;
        detailOpt={
          engine:reqEng==='auto'?'chroma':reqEng,
          cleanFile:existingClean,
          cleanEngine:existingClean?reqEng:undefined,
          genre:grade.detailGenre||'general',
          baseDenoise:isAlreadyDenoised?(input.qa?.denoise||{method:grade.base}):null,
          engineToggles
        };
      }
      const rendered=await renderColor(input.file,dir,grade.params,maskOpt,regions,detailOpt);
      file=rendered.file;
      if(rendered.regionSummary||rendered.regionDetailSummary){
        grade={
          ...grade,
          ...(rendered.regionSummary&&{regionSummary:rendered.regionSummary}),
          ...(rendered.regionDetailSummary&&{regionDetailSummary:rendered.regionDetailSummary})
        };
      }
      denoise=input.qa.denoise;
      warnings.push(...input.qa.warnings.filter(w=>w.includes('Subject protection')));
    }else {
      const result=await runEngine(engine,original.file,dir,engineToggles);
      file=result.file;
      denoise=result.denoise;
      warnings.push(...result.warnings);
    }
  }
  const details={grade,protection,denoise,subject,
    ...(developed?.decoder&&{decoder:developed.decoder}),
    ...(developed?.cameraMatch&&{colorMatch:developed.cameraMatch})};
  const result=await reviewVersion(f,dir,file,details,warnings);
  if(developed?.recovery)result.recovery=developed.recovery;
  return result;
}

export async function reviewVersion(f,dir,file,details,warnings=[]){
  const original=f.versions.original;
  const meta=await sharp(file).metadata();
  if(meta.depth!=='ushort'||meta.channels!==3)throw Error('未能保留 16 位 RGB');
  const baseKey=details.psReturn?.base??details.grade?.base;
  const parent=baseKey&&f.versions[baseKey]?.qa;
  const ownCrop=hasCrop(details.grade?.params);
  if(baseKey&&!parent)throw Error('底图缺失 / Missing parent version');
  if(parent&&!ownCrop&&(meta.width!==parent.width||meta.height!==parent.height))
    throw Error('尺寸不一致 / Version size changed');
  const qa=await quality(file,f.analysis,original?.qa,{allowCropped:ownCrop||!!parent?.cropped});
  for(const [key,value] of Object.entries(details))if(value)qa[key]=value;
  qa.warnings.push(...warnings);
  const preview=join(dir,'view.jpg');
  await sharp(file).resize(2000,2000,{fit:'inside',withoutEnlargement:true})
    .withIccProfile('srgb').jpeg({quality:96}).toFile(preview);
  return {file,qa,preview};
}

export async function processFrame(f,job,dir,engineToggles=null){
  await guard(f);
  await mkdir(dir,{recursive:false});
  let value;
  if(job.type==='scan')value=await scan(f,dir);
  if(job.type==='version')value=await version(f,dir,job.engine,job.grade,job.protection,job.referencePreview,engineToggles);
  if(job.type==='export'){
    const v=f.versions[job.engine];
    if(!v?.file)throw Error('请先生成所选版本');
    const srcBefore=await lstat(v.file);
    const sourceSha256=await hash(v.file);
    const file=join(dir,'final.jpg');
    const {width,height,size}=await sharp(v.file).withIccProfile('srgb')
      .jpeg({quality:96,chromaSubsampling:'4:4:4'}).toFile(file);
    if(width!==v.qa.width||height!==v.qa.height)throw Error('导出尺寸异常');
    const srcAfter=await lstat(v.file);
    if(srcAfter.size!==srcBefore.size||srcAfter.mtimeMs!==srcBefore.mtimeMs||await hash(v.file)!==sourceSha256)
      throw Error('源版本在导出过程中已变化，请重新导出');
    value={file,width,height,size,sha256:await hash(file),sourceSha256,sourceSize:srcAfter.size,sourceTime:srcAfter.mtimeMs,engine:job.engine};
  }
  await guard(f);
  return value;
}
