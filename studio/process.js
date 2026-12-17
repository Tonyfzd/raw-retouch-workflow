import sharp from 'sharp';
import { settings, transform } from './ui/color.js';
import { createReadStream } from 'node:fs';
import { mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isRaw, rawPreview, develop } from '../src/raw.js';
import { prepare, checkTiff } from '../src/prepare.js';
import { zProcess } from '../src/zprocess.js';
import { analyze, quality } from './vision.js';

export const engines=['original','local','median','guided','scunet','waifu2x'];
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
  return {preview,thumb,analysis,camera:data?.camera||'',kind:data?.kind||meta.format,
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
    }else if(engine==='local'||engine==='waifu2x'){
      if(engine==='waifu2x'&&!process.env.RETOUCH_MODEL)throw Error('请先配置 RETOUCH_MODEL');
      await prepare(original.file,dir,engine==='local'?undefined:process.env.RETOUCH_MODEL);
      file=join(dir,'smooth.png');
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
