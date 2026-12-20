import { Worker } from 'node:worker_threads';
import { readdir, writeFile } from 'node:fs/promises';
import { join, parse, extname } from 'node:path';
import sharp from 'sharp';
import { page } from './review.js';

export const formats = {
  Nikon:['nef','nrw'], Canon:['cr2','cr3','crw'], Sony:['arw','sr2','srf'],
  Fujifilm:['raf'], 'OM System / Olympus':['orf'], Panasonic:['rw2','raw'],
  Pentax:['pef'], Leica:['rwl'], Hasselblad:['3fr','fff'], 'Phase One':['iiq'],
  Samsung:['srw'], Sigma:['x3f'], 'Minolta':['mrw'], DNG:['dng']
};
const suffixes = new Set(Object.values(formats).flat());
export const isRaw = file => suffixes.has(extname(file).slice(1).toLowerCase());

function decode(file,preview) {
  return new Promise((accept,reject) => {
    const worker = new Worker(new URL('./decode-worker.js',import.meta.url),{
      workerData:{file,preview},stdout:true,stderr:true,execArgv:[]
    });
    // Do not let third-party codec output corrupt the MCP stdio stream.
    worker.stdout.resume();
    worker.stderr.resume();
    const timer = setTimeout(() => {
      reject(Object.assign(Error('RAW 解码超时'),{code:'RAW_TIMEOUT'}));
      worker.terminate();
    },120000);
    let response;
    worker.once('message',msg => {
      clearTimeout(timer);
      // Release the decoder's WASM heap before libvips starts encoding the TIFF.
      response=msg;
      worker.terminate().catch(reject);
    });
    worker.once('error',err => { clearTimeout(timer); reject(err); });
    worker.once('exit',code => {
      clearTimeout(timer);
      if(response?.error)return reject(Object.assign(Error(response.error),{code:response.code}));
      if(response)return accept(response);
      reject(Object.assign(Error('解码器已退出 '+code),{code:'RAW_WORKER'}));
    });
  });
}

function rgb({data,width,height}) {
  return sharp(data,{raw:{width,height,channels:3}});
}

export async function develop(file,out) {
  if (!isRaw(file)) throw Error('未登记的 RAW 后缀');
  const result = await decode(file,false);
  const {camera,width,height} = result;
  // A JPEG thumbnail is never used to produce a TIFF.
  await rgb(result).toColourspace('rgb16').withIccProfile('srgb')
    .tiff({compression:'lzw'}).toFile(join(out,'frame.tif'));
  await writeFile(join(out,'develop.json'),JSON.stringify({
    source:parse(file).base,camera,width,height,decoder:'libraw-wasm',bits:16
  },null,2));
}

export async function rawPreview(file) {
  const data = await decode(file,true);
  if (data.kind !== 'embedded') return {data, image:rgb(data)};
  const image = sharp(data.data);
  const meta = await image.metadata();
  if (meta.orientation && meta.orientation !== 1) image.autoOrient();
  else if (meta.width>=meta.height && [3,5,6].includes(data.flip))
    image.rotate(({3:180,5:270,6:90})[data.flip]);
  return {data, image};
}

export async function rawSheet(folder,out) {
  const entries = await readdir(folder,{withFileTypes:true});
  const candidates = entries.filter(e => e.isFile() && isRaw(e.name))
    .map(e=>e.name).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
  if (!candidates.length) throw Error('未发现已登记的 RAW 文件，请按单个源目录操作');
  const grouped = new Map(), cards = [], skipped = [];
  for (const file of candidates) {
    const key = parse(file).name.normalize('NFC').toLowerCase();
    if (!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key).push(file);
  }
  for (const group of grouped.values()) {
    if (group.length !== 1) {
      skipped.push({files:group,reason:'同主名冲突，请分目录核对'});
      continue;
    }
    const [file] = group;
    try {
      const {data,image} = await rawPreview(join(folder,file));
      const thumb = cards.length+'.jpg';
      await image.resize({width:1400,height:1400,fit:'inside',withoutEnlargement:true})
        .jpeg({quality:92}).toFile(join(out,thumb));
      cards.push({file,stem:parse(file).name,thumb,camera:data.camera,kind:data.kind});
    } catch (error) {
      skipped.push({files:group,reason:error.message});
    }
  }
  const report = {total:candidates.length,ready:cards.length,skipped,cards};
  await writeFile(join(out,'manifest.json'),JSON.stringify(report,null,2));
  if (!cards.length) throw Error('无可用预览，请检查 manifest.json，或从 Lightroom 导出 JPEG 预览');
  await page(out,'cull',cards);
}
