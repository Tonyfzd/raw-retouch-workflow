// Run on trusted local files only. No image data or paths in the summary.
import { readdir, mkdir, writeFile, realpath, lstat } from 'node:fs/promises';
import { join, extname, resolve, relative, isAbsolute, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isRaw } from '../src/raw.js';
import { processFrame, hash } from '../studio/process.js';

const {values,positionals}=parseArgs({allowPositionals:true,options:{
  limit:{type:'string',default:'100'},full:{type:'string',default:'first'}
}});
const limit=Number(values.limit);
if(!positionals.length||!Number.isSafeInteger(limit)||limit<1||limit>10000||
  !['none','first','all'].includes(values.full))
  throw Error('Usage: node scripts/raw-bench.js [--limit 100 (per folder)] [--full none|first|all] folder ...');
const root=resolve(import.meta.dirname,'../work');
await mkdir(root,{recursive:true});
const out=join(await realpath(root),'raw-bench-'+Date.now());
const inputs=new Set();
for(const dir of positionals){
  const src=await realpath(dir);
  const rel=relative(src,out);
  if(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))throw Error('Keep output outside source folders');
  const names=(await readdir(src,{withFileTypes:true})).filter(x=>x.isFile()&&isRaw(x.name))
    .map(x=>x.name).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
  if(!names.length)throw Error('No RAW files in input folder');
  const count=Math.min(limit,names.length);
  for(let i=0;i<count;i++)inputs.add(join(src,names[Math.floor(i*names.length/count)]));
}
await mkdir(out);
const records=[],done=new Set(),start=performance.now();
for(const source of inputs){
  const n=records.length+1, format=extname(source).slice(1).toUpperCase();
  const row={n,format,scan:false}, t=performance.now();
  let before;
  try{
    const {mtimeMs:time,size}=await lstat(source);
    before=await hash(source);
    const f={source,time,size,versions:{}};
    const data=await processFrame(f,{type:'scan'},join(out,n+'-scan'));
    Object.assign(f,data);
    Object.assign(row,{camera:data.camera,scan:true,preview:data.kind,scanMs:Math.round(performance.now()-t)});
    const key=format+'|'+data.camera;
    if(values.full==='all'||(values.full==='first'&&!done.has(key))){
      done.add(key);
      row.full=false;
      const startFull=performance.now();
      const {qa}=await processFrame(f,{type:'version',engine:'original'},join(out,n+'-full'));
      Object.assign(row,{full:true,width:qa.width,height:qa.height,fullMs:Math.round(performance.now()-startFull)});
    }
  }catch(err){
    row.failure=err.code||(!row.scan?'preview':row.full===false?'develop':'input');
    console.error('Failed sample',n,format,row.failure);
  }
  row.unchanged=!!before&&before===await hash(source).catch(()=>null);
  records.push(row);
  if(before&&!row.unchanged)break;
  if(n%20===0)console.log(n+'/'+inputs.size);
}
const summary={total:inputs.size,scanned:records.filter(r=>r.scan).length,
  fullAttempted:records.filter(r=>r.full!==undefined).length,developed:records.filter(r=>r.full).length,
  unchanged:records.filter(r=>r.unchanged).length,seconds:Math.round(performance.now()-start)/1000};
await writeFile(join(out,'report.json'),JSON.stringify({summary,records},null,2),{flag:'wx'});
console.log(out,summary);
console.log('Benchmark artifacts remain under work/; remove the folder when finished to reclaim disk space.');
if(summary.unchanged!==inputs.size||summary.scanned!==inputs.size||summary.fullAttempted!==summary.developed)
  process.exitCode=1;
