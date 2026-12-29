import http from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, readdir, realpath, readFile, rm, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import sharp from 'sharp';
import { startBridge, clearBridge, matchToken, handleStudio } from './bridge.js';
import { createGradeAgent } from './agent-grade.js';
import { renderJpeg } from './frame.js';
import { WATERMARK_POSITIONS } from './delivery.js';
import { BRAND_IDS, cleanLabel } from './ui/brands.js';
import { canConvert } from './recovery.js';
import { capabilities, resolveDefaultWaifu2x } from './engines.js';
import { DENOISE_MODELS, isModelInstalled } from '../denoise/models.js';
import { inspectEnvironment, removeManagedModel, startModelInstall, verifyManagedModel } from './models.js';
import { installed } from '../subject/model.js';
import { Book, supported } from './book.js';
import { ProfileStore } from './profile.js';
import { learnTaste } from './taste.js';
import { preferenceSummary } from './ui/preference.js';
import { planLightroomSync, exportSidecarBundle } from './sidecar.js';
import { WorkflowStore, planWorkflow, executeWorkflow } from './workflow.js';
import { planConsistencyAlignment, applyConsistencyAlignment } from './consistency.js';
import { segmentClickRegion } from './region-segment.js';
import { assistRegions, inspectLocalVisionStatus } from './region-assist.js';
import { createRegionAgent } from './region-agent.js';
import {
  DETAIL_PRESETS, hasActiveDetailEdits, detectRegionOverlaps,
  measureRegionDetailQa, applyRegionDetailEdits
} from './ui/region-detail.js';
import {
  createRegionTemplate, normalizeRegionTemplate, MAX_BURST_FRAMES
} from './ui/region-burst.js';
import { extractAnchorFeatures, planBurstReuse, BURST_MODEL_ID } from './region-burst.js';
import { planRegionHandoff, exportRegionDeliveryArchive, verifyAndRestoreRegionArchive } from './region-handoff.js';
import { handoffRegionPhotoshop } from './photoshop.js';
import { isLockedObject, hasCheckNote, hasPreserveNote, hasAdjustNote, normalizeRegionList, REGION_SCHEMA, REGION_DEMO_SCHEMA, REGION_DRAFT_SCHEMA } from './ui/regions.js';
const SUPPORTED_REGION_SCHEMAS = new Set([REGION_SCHEMA, REGION_DEMO_SCHEMA, REGION_DRAFT_SCHEMA]);
import { genres } from './ui/genres.js';
import { chromaGuidedDenoise16 } from '../src/chroma-guided.js';
import { hash } from './process.js';
import { normalizeGeometry } from './ui/region-safety.js';
import { hasCrop } from './ui/color.js';
import { samples } from './demo.js';
import { inspectPatch } from './vision.js';
import { checkZProcess } from '../src/zprocess.js';

function openBrowser(url){
  const [bin,args]=process.platform==='win32'?['rundll32.exe',['url.dll,FileProtocolHandler',url]]:
    [process.platform==='darwin'?'open':'xdg-open',[url]];
  execFile(bin,args,{windowsHide:true},()=>{});
}
function revealFolder(dir){
  if(process.platform==='win32')execFile('explorer.exe',[dir],{windowsHide:true},()=>{});
  else if(process.platform==='darwin')execFile('open',[dir],()=>{});
}

let activeFolderPick = null;
let detailAnalyzeQueue = Promise.resolve();
let burstQueue = Promise.resolve();
function pickLocalFolder(){
  if(activeFolderPick)return activeFolderPick;
  activeFolderPick=new Promise((ok,fail)=>{
    if(process.platform==='win32'){
      const ps="$utf8=[System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Select photo folder (read-only)'; $d.ShowNewFolderButton=$false; if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){ $b=$utf8.GetBytes($d.SelectedPath); $s=[Console]::OpenStandardOutput(); $s.Write($b,0,$b.Length); $s.Flush() }";
      execFile('powershell.exe',['-NoProfile','-STA','-Command',ps],{windowsHide:true,timeout:120_000,encoding:'utf8'},(err,out)=>{
        if(err)return fail(Error('无法打开系统文件夹选择器 / Failed to open folder picker'));
        const picked=String(out||'').replace(/^\uFEFF/,'').trim();
        ok({cancelled:!picked,path:picked});
      });
    }else if(process.platform==='darwin'){
      execFile('osascript',['-e','POSIX path of (choose folder with prompt "Select photo folder (read-only)")'],{timeout:120_000},(err,out)=>{
        if(err)return ok({cancelled:true,path:''});
        const picked=String(out||'').trim();
        ok({cancelled:!picked,path:picked});
      });
    }else{
      ok({cancelled:true,path:'',unsupported:true});
    }
  }).finally(()=>{activeFolderPick=null;});
  return activeFolderPick;
}

function overlapsDir(a,b){
  const norm=p=>process.platform==='win32'?p.toLowerCase():p;
  const na=norm(a), nb=norm(b);
  return na===nb||na.startsWith(nb+sep)||nb.startsWith(na+sep);
}

const STUDIO_API_VERSION=6;
const ui=join(import.meta.dirname,'ui');
const baseHashes = new Map();
async function computeBaseSha256(filePath) {
  const file = resolve(filePath);
  const { size, mtimeMs } = await stat(file);
  const key = JSON.stringify([file, size, mtimeMs]);
  if (baseHashes.has(key)) return baseHashes.get(key);
  const pending = hash(file).then(async digest => {
    const after = await stat(file);
    if (after.size !== size || after.mtimeMs !== mtimeMs) {
      throw Error('BASE_HASH_MISMATCH: 底图已变化 / Base image changed');
    }
    return digest;
  });
  baseHashes.set(key, pending);
  if (baseHashes.size > 64) baseHashes.delete(baseHashes.keys().next().value);
  try {
    return await pending;
  } catch (error) {
    if (baseHashes.get(key) === pending) baseHashes.delete(key);
    throw error;
  }
}

async function buildServerBinding(p, f, verKey) {
  if (!p || !f) throw Error('无此图像 / Image not found');
  if (typeof verKey !== 'string' || !Object.hasOwn(f.versions, verKey) || !f.versions[verKey]?.file) {
    throw Error('无效的底图版本 / Invalid base version');
  }
  const version = f.versions[verKey];
  const [baseSha256, meta] = await Promise.all([computeBaseSha256(version.file), sharp(version.file).metadata()]);
  const orientation = meta.orientation || 1;
  const { width, height } = meta.autoOrient ?? (orientation >= 5 ? { width: meta.height, height: meta.width } : meta);
  const grade = version.qa?.grade;
  const geometry = normalizeGeometry({ ...grade?.params, rotationVersion: grade?.rotationVersion || 0 });
  return { projectId: p.id, frameId: f.id, baseVersion: verKey, baseSha256, orientation, canvas: { width, height }, geometry };
}

function checkExpectedHash(binding, expected) {
  if (expected !== undefined && binding?.baseSha256 !== expected) {
    throw Error('BASE_HASH_MISMATCH: 底图已变化 / Base image changed');
  }
}

async function body(req){
  let text='';
  req.setEncoding('utf8');
  for await(const chunk of req){
    text+=chunk;
    if(text.length>2_000_000)throw Error('请求过大');
  }
  return JSON.parse(text);
}
async function rawBody(req,limit=4*1024*1024){
  const chunks=[]; let total=0;
  for await(const chunk of req){
    total+=chunk.length;
    if(total>limit)throw Error('文件过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const send=(res,value)=>{res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(value));};

export async function serve(root,{port=4317,source,open=false,agent=false}={}){
  if(source)source=await realpath(source);
  let book,profiles,workflows,host,token,rootReal;
  const modelInstalls=Object.assign(Object.create(null),{
    scunet_onnx:{active:false,received:0,total:DENOISE_MODELS.scunet_onnx.size,error:'',child:null}
  });
  const uploads = new Map();
  const gradeAgent = createGradeAgent();
  const regionAgent = createRegionAgent();
  const projectLocks = new Set();
  const engineState = () => {
    const toggles = book.engineToggles();
    const waifuInstalled = !!process.env.RETOUCH_MODEL && isAbsolute(process.env.RETOUCH_MODEL);
    const sc=modelInstalls.scunet_onnx;
    return {
      scunet_onnx: {
        installed: isModelInstalled('scunet_onnx'),
        enabled: toggles.scunet_onnx,
        installing: sc.active,
        received: sc.received,
        total: sc.total,
        error: sc.error
      },
      waifu2x: { installed: waifuInstalled, enabled: toggles.waifu2x }
    };
  };
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    try{
      if(!host||req.headers.host!==host||req.headers.origin&&req.headers.origin!=='http://'+host||
        req.headers['sec-fetch-site']==='cross-site')throw Error('Local requests only');
      const url=new URL(req.url,'http://'+host), path=url.pathname;
      const q=key=>url.searchParams.get(key);
      if(req.method==='GET'&&path==='/shibaraw.svg'){
        res.setHeader('Content-Type','image/svg+xml');
        return res.end(await readFile(join(ui,'shibaraw.svg')));
      }
      if(req.method==='GET'&&['/adaptive.js','/edge-lift.js'].includes(path)){
        res.setHeader('Content-Type','text/javascript; charset=utf-8');
        return res.end(await readFile(join(import.meta.dirname,path.slice(1))));
      }
      if(req.method==='GET'&&['/','/app.js','/style.css','/color.js','/editor.js','/assistant.js','/preference.js','/regions.js','/region-safety.js','/region-detail.js','/region-burst.js','/region-burst-panel.js','/region-handoff-panel.js','/region-editor.js','/region-review.js','/i18n.js','/reference.js','/genres.js','/recovery.js','/delivery.js','/brands.js','/xmp.js','/quad.js','/source.js','/cull-preview.js'].includes(path)){
        res.setHeader('Content-Type',(path==='/'?'text/html':path.endsWith('.css')?'text/css':'text/javascript')+'; charset=utf-8');
        return res.end(await readFile(join(ui,path==='/'?'index.htm':path.slice(1))));
      }
      const p=q('id')?book.project(q('id')):book.data.projects[0];
      if(req.method==='GET'){
        if(path==='/region-binding'){
          const f=p?.items.find(x=>x.id===Number(q('f')));
          return send(res,{binding:await buildServerBinding(p,f,q('v'))});
        }
        if(path==='/region-handoff-plan'){
          if(!p)throw Error('请先选择项目');
          const f=p.items.find(x=>x.id===Number(q('f')));
          if(!f)throw Error('无此图像');
          const verKey=q('v')||f.choice||'original';
          const binding=await buildServerBinding(p,f,verKey);
          const plan=planRegionHandoff(f,{version:verKey,baseSha256:binding.baseSha256});
          return send(res,{plan});
        }
        if(path==='/ping')return send(res,{app:'raw-retouch-studio',api:STUDIO_API_VERSION});
        if(path==='/profiles')return send(res,{profiles:profiles.list()});
        if(path==='/workflows')return send(res,{workflows:workflows.list()});
        if(path==='/projects'){
          return send(res,book.projectCatalog({
            q:q('q')||'',
            tag:q('tag')||'',
            client:q('client')||'',
            status:q('status')||'all',
            camera:q('camera')||'',
            genre:q('genre')||'all',
            minStars:q('minStars')||0
          }));
        }
        if(path==='/workflow-plan'){
          if(!p)throw Error('请先选择项目');
          const wf=workflows.get(q('workflowId'));
          return send(res,planWorkflow(book,p,wf,profiles.list()));
        }
        if(path==='/consistency-plan'){
          if(!p)throw Error('请先选择项目');
          const plan=await planConsistencyAlignment(p,{
            anchorFrame:q('anchor')?Number(q('anchor')):undefined,
            strength:q('strength')?Number(q('strength')):0.85,
            mark:q('mark')==='all'?'all':'edit'
          });
          return send(res,plan);
        }
        if(path==='/taste'){
          const genre=q('genre')||p?.genre||'general';
          const taste=learnTaste(book.data.projects,profiles.list(),genre);
          return send(res,{...taste,preferences:preferenceSummary(book.data.projects,genre)});
        }
        if(path==='/sidecar-plan'){
          if(!p)throw Error('请先选择项目');
          const plan=await planLightroomSync(p,{
            computeHash:true,
            mark:q('mark')==='all'?'all':'edit',
            includeLabel:q('includeLabel')==='1',
            mergeExisting:q('mergeExisting')!=='0',
            skipUnmergeable:q('skipUnmergeable')==='1'
          });
          return send(res,plan);
        }
        if(path==='/state'){
          if(q('rev')===String(book.data.rev)&&(p?.id||'')===(q('id')||''))return send(res,{unchanged:true});
          const toggles=book.engineToggles();
          const es=engineState();
          return send(res,{...book.view(p),subject:installed(),regionAssist:inspectLocalVisionStatus(),converter:canConvert(),photoshop:book.photoshopAllowed,profiles:profiles.list(),workflows:workflows.list(),watermarks:book.watermarks.list(),engines:capabilities(null,undefined,toggles),engineState:es,onnxCpuSession:book.onnxCpuSessionState(),source:source&&basename(source),waifu:es.waifu2x.installed&&es.waifu2x.enabled});
        }
        if(path==='/cache'){
          if(!p)throw Error('请先选择项目');
          return send(res,book.cacheStats(p));
        }
        if(path==='/health'){
          const disk=await statfs(root);
          const active=await checkZProcess('guided').then(r=>r.active).catch(()=>null);
          return send(res,{active,engines:capabilities(active,undefined,book.engineToggles()),engineState:engineState(),onnxCpuSession:book.onnxCpuSessionState(),free:Math.floor(disk.bavail*disk.bsize/2**30)});
        }
        if(path==='/models'||path==='/runtime'){
          const active=await checkZProcess('guided').then(r=>r.active).catch(()=>null);
          const info=await inspectEnvironment({
            root,
            toggles:book.engineToggles(),
            installState:modelInstalls,
            zprocessActive:active,
            dngAvailable:canConvert(),
            photoshopAvailable:book.photoshopAllowed
          });
          return send(res,{...info,onnxCpuSession:book.onnxCpuSessionState()});
        }
        if(path==='/selection'||path==='/inventory'){
          if(!p)throw Error('请先选择项目');
          const data=path==='/selection'?book.selection(p):book.inventory(p);
          res.setHeader('Content-Disposition','attachment; filename="'+path.slice(1)+'.json"');
          return send(res,data);
        }
        if(path==='/qa'){
          if(!p)throw Error('请先选择项目');
          const f=p.items.find(x=>x.id===Number(q('f')));
          const v=f&&Object.hasOwn(f.versions,q('v'))?f.versions[q('v')]:null;
          const base=f?.versions.original;
          if(!v||!base)throw Error('无此版本');
          const x=Number(q('x')), y=Number(q('y'));
          if(!q('x')?.trim()||!q('y')?.trim()||!Number.isFinite(x)||!Number.isFinite(y))throw Error('样区坐标无效');
          const allowCropped=Boolean(v.qa?.cropped||(v.qa?.grade?.params&&hasCrop(v.qa.grade.params)));
          return send(res,await inspectPatch(v.file,[x,y],base.file,{allowCropped}));
        }
        if(path==='/delivery-preview'){
          const frame=p?.items.find(x=>x.id===Number(q('f')));
          if(!frame||!frame.delivery||frame.mark!=='edit'||frame.delivery.sha256!==q('v')||
            !book.inventory(p).some(r=>r.id===frame.id&&r.ready))throw Error('Export this pick first');
          const border=q('border')==='1', info=border&&q('info')==='1';
          const rawIcon=q('brandIcon')||'auto';
          const brandIcon=info&&BRAND_IDS.includes(rawIcon)?rawIcon:'auto';
          const cameraLabel=info?cleanLabel(q('cameraLabel')||'',64):'';
          let watermark=null;
          const wmId=q('wm');
          if(wmId){
            const asset=book.watermarks.get(wmId);
            const rawPos=q('wmPos')||'bottom-right';
            const position=WATERMARK_POSITIONS.includes(rawPos)?rawPos:'bottom-right';
            const scale=Math.min(40,Math.max(6,Math.round(Number(q('wmScale')||18))));
            const opacity=Math.min(100,Math.max(10,Math.round(Number(q('wmOpacity')||80))));
            watermark={file:asset.file,position,scale,opacity};
          }
          const bytes=await renderJpeg(frame.delivery.file,null,frame,{longEdge:960,border,info,brandIcon,cameraLabel,watermark});
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=120');
          return res.end(bytes);
        }
        if(path==='/photo'){
          if(!p)throw Error('请先选择项目');
          const f=p.items.find(x=>x.id===Number(q('f')));
          if(!f)throw Error('无此图像');
          const mode=q('type'),v=Object.hasOwn(f.versions,q('v'))?f.versions[q('v')]:null;
          if(mode==='candidate'&&f.candidate&&q('v')===f.candidate.info.id){
            res.setHeader('Content-Type','image/jpeg');
            return await pipeline(createReadStream(f.candidate.version.preview),res);
          }
          if(mode==='mask'&&v?.qa.subject){
            res.setHeader('Content-Type','image/png');
            res.setHeader('Cache-Control','no-store');
            return await pipeline(createReadStream(join(dirname(v.file),'subject.png')),res);
          }
          if(mode==='master'&&v?.qa.grade){
            res.setHeader('Content-Type','image/tiff');
            res.setHeader('Content-Disposition','attachment; filename="ShibaRAW-'+f.id+'-'+q('v')+'.tif"');
            return await pipeline(createReadStream(v.file),res);
          }
          if(mode==='crop'&&v){
            const {width,height}=v.qa;
            const w=Math.min(width,850),h=Math.min(height,650);
            const qx=Number(q('x')), qy=Number(q('y'));
            if(!Number.isFinite(qx)||!Number.isFinite(qy))throw Error('样区坐标无效');
            const at=(val,total,size)=>Math.min(total-size,Math.max(0,Math.round(val*total-size/2)));
            const crop=await sharp(v.file).extract({width:w,height:h,left:at(qx,width,w),top:at(qy,height,h)}).png().toBuffer();
            res.setHeader('Content-Type','image/png');return res.end(crop);
          }
          const file=mode==='thumb'?f.thumb:mode==='view'?(v?.preview||f.preview):mode==='final'?f.delivery?.file:null;
          if(!file)throw Error('无此图像');
          if(mode==='final')res.setHeader('Content-Disposition','attachment; filename="image-'+f.id+'.jpg"');
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=3600');
          return await pipeline(createReadStream(file),res);
        }
      }
      if(req.method!=='POST'||req.headers['x-studio']!=='local'||req.headers.origin!=='http://'+host)throw Error('Invalid local action');
      if(path==='/region-handoff-ps'||path==='/region-handoff-archive'||path==='/region-handoff-verify'){
        if(!p)throw Error('请先选择项目');
        const payload=await body(req);
        if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('请求格式无效 / Invalid JSON payload');
        if(path==='/region-handoff-ps'){
          book.assertEditable(p);
          if(projectLocks.has(p.id))throw Error('该项目正在执行导出或归档操作，请稍候');
          const f=p.items.find(x=>x.id===Number(payload.frame));
          if(!f)throw Error('无此图像');
          const verKey=typeof payload.version==='string'?payload.version:(f.choice||'original');
          const binding=await buildServerBinding(p,f,verKey);
          checkExpectedHash(binding,payload.expectedBaseSha256);
          const ver=Object.hasOwn(f.versions,verKey)?f.versions[verKey]:null;
          const hasRenderedRegions=Boolean(ver?.qa?.grade?.regions?.length);
          if(!hasRenderedRegions&&f.regions?.schema!=null&&!SUPPORTED_REGION_SCHEMAS.has(f.regions.schema)){
            throw Error('不支持的标注草稿版本，禁止交接 / Unsupported region draft schema');
          }
          const regions=hasRenderedRegions?ver.qa.grade.regions:(f.regions?.objects||[]);
          if(!regions.length)throw Error('当前照片没有可交接的局部对象 / No region objects to hand off');
          const launch=payload.launch===true;
          if(launch&&!book.photoshopAllowed){
            throw Object.assign(Error('未启用 Photoshop 自动化（请先配置 RETOUCH_PHOTOSHOP=1） / Photoshop plugin disabled'),{code:'PS_DISABLED'});
          }
          const baseKey=hasRenderedRegions&&Object.hasOwn(f.versions,ver.qa.grade.base)&&f.versions[ver.qa.grade.base]?.file
            ? ver.qa.grade.base : verKey;
          const srcFile=f.versions[baseKey].file;
          const renderedFile=hasRenderedRegions&&ver.file!==srcFile?ver.file:undefined;
          const outDir=join(root,p.id,'reg-ps-'+randomUUID());
          const controller=new AbortController();
          res.once('close',()=>{if(!res.writableEnded)controller.abort();});
          projectLocks.add(p.id);
          try{
            const psRes=await handoffRegionPhotoshop(srcFile,outDir,regions,{
              renderedFile,
              version:verKey,
              baseSha256:binding.baseSha256,
              frameId:f.id,
              enabled:book.photoshopAllowed,
              launch,
              signal:controller.signal
            });
            return send(res,{
              ok:true,
              launched:psRes.launched,
              bundle:{
                count:psRes.bundle?.plan?.objectCount??regions.length,
                maskCount:psRes.bundle?.masks?.length??0,
                manifestSha256:psRes.bundle?.manifestSha256||''
              }
            });
          }catch(err){
            await rm(outDir,{recursive:true,force:true}).catch(()=>{});
            throw err;
          }finally{projectLocks.delete(p.id);}
        }
        if(path==='/region-handoff-archive'){
          book.assertEditable(p);
          if(projectLocks.has(p.id))throw Error('该项目正在执行导出或归档操作，请稍候');
          projectLocks.add(p.id);
          const archiveId=randomUUID();
          const dirName='reg-archive-'+archiveId;
          const outDir=join(root,p.id,dirName);
          try{
            const arch=await exportRegionDeliveryArchive(p,outDir,{includeLocalMeta:false});
            book.action(p,{op:'recordRegionArchive',archive:{id:archiveId,dirName,count:arch.count,maskCount:arch.maskCount,manifestSha256:arch.manifestSha256}});
            return send(res,{
              archive:{
                archiveId,
                count:arch.count,
                maskCount:arch.maskCount,
                manifestSha256:arch.manifestSha256
              }
            });
          }catch(err){
            await rm(outDir,{recursive:true,force:true}).catch(()=>{});
            throw err;
          }finally{projectLocks.delete(p.id);}
        }
        // /region-handoff-verify
        const archiveId=typeof payload.archiveId==='string'?payload.archiveId:'';
        const rec=(p.regionArchives||[]).find(x=>x.id===archiveId);
        if(!rec||!/^reg-archive-[a-f0-9-]{8,64}$/i.test(rec.dirName||'')){
          throw Error('找不到该区域交付归档 / Region archive not found');
        }
        const projRoot=await realpath(join(root,p.id));
        const archDir=join(projRoot,rec.dirName);
        const archSt=await lstat(archDir).catch(()=>null);
        if(!archSt||archSt.isSymbolicLink()||!archSt.isDirectory())throw Error('归档路径异常 / Invalid archive path');
        const realArchDir=await realpath(archDir);
        if(!realArchDir.startsWith(projRoot.endsWith(sep)?projRoot:projRoot+sep)||dirname(realArchDir)!==projRoot){
          throw Error('归档路径异常 / Invalid archive path');
        }
        const verify=await verifyAndRestoreRegionArchive(realArchDir,{corruptTolerance:true});
        return send(res,{verify});
      }
      if(path==='/region-burst-template'||path==='/region-burst-plan'||path==='/region-burst-apply'){
        if(!p)throw Error('请先选择项目');
        const payload=await body(req);
        if(path==='/region-burst-template'){
          book.assertEditable(p);
          const f=p.items.find(x=>x.id===Number(payload.frame));
          if(!f)throw Error('无此图像');
          const binding=await buildServerBinding(p,f,payload.version);
          checkExpectedHash(binding,payload.expectedBaseSha256);
          if(!Array.isArray(payload.objects)||!payload.objects.length){
            throw Error('请先创建至少一个局部对象 / Create at least one region first');
          }
          const normObjs=normalizeRegionList(payload.objects);
          const ver=f.versions[payload.version];
          const runTpl=async()=>{
            const signatures=await extractAnchorFeatures(ver.file,normObjs);
            const genre=payload.genre!==undefined&&Object.hasOwn(genres,payload.genre)?payload.genre:(Object.hasOwn(genres,p.genre)?p.genre:'general');
            const tpl=createRegionTemplate({
              id:randomUUID(),
              name:payload.name,
              objects:normObjs,
              signatures,
              genre,
              includeNoteText:payload.includeNoteText===true
            });
            const saved=book.action(p,{op:'saveRegionTemplate',template:tpl});
            return {template:saved.template,regionTemplates:saved.regionTemplates,binding};
          };
          const pr=burstQueue.then(runTpl,runTpl);
          burstQueue=pr.catch(()=>{});
          return send(res,await pr);
        }
        if(path==='/region-burst-plan'){
          book.assertEditable(p);
          const tpl=(p.regionTemplates||[]).find(x=>x.id===payload.templateId);
          if(!tpl)throw Error('找不到连拍模板 / Burst template not found');
          const anchorF=p.items.find(x=>x.id===Number(payload.anchorFrame));
          if(!anchorF)throw Error('找不到样片 / Anchor frame not found');
          const anchorVerKey=typeof payload.anchorVersion==='string'?payload.anchorVersion:(anchorF.choice||'original');
          const anchorBinding=await buildServerBinding(p,anchorF,anchorVerKey);
          checkExpectedHash(anchorBinding,payload.expectedBaseSha256);
          if(!Array.isArray(payload.targetFrames)||!payload.targetFrames.length){
            throw Error('请至少选择一张目标照片 / Select at least one target frame');
          }
          if(payload.targetFrames.length>MAX_BURST_FRAMES){
            throw Error(`单次连拍复用最多支持 ${MAX_BURST_FRAMES} 张 / Max ${MAX_BURST_FRAMES} frames per batch`);
          }
          const dedupedIds=[...new Set(payload.targetFrames.map(Number).filter(n=>Number.isInteger(n)&&n>0&&n!==anchorF.id))];
          const runPlan=async()=>{
            const targetList=[];
            for(const fid of dedupedIds){
              const tf=p.items.find(x=>x.id===fid);
              if(!tf||!tf.analysis)continue;
              const tBase=(tf.versions[tf.choice]?.qa?.grade?.base??tf.choice)||'original';
              const tVer=Object.hasOwn(tf.versions,tBase)?tf.versions[tBase]:tf.versions.original;
              const file=tVer?.file||tf.preview;
              if(!file)continue;
              const sourceSha256=tVer?.file?await hash(tVer.file):null;
              const subKey=!tVer?.qa?.cropped?Object.keys(tf.versions).findLast(k=>tf.versions[k]?.qa?.subject&&tf.versions[k]?.file):null;
              targetList.push({
                id:tf.id,name:tf.name,file,preview:tf.preview,sourceSha256,
                planDraftRev:Number.isInteger(tf.regions?.draftRev)?tf.regions.draftRev:0,
                userSkipped:tf.mark==='skip',
                subjectMaskPath:subKey?join(dirname(tf.versions[subKey].file),'subject.png'):null
              });
            }
            if(!targetList.length)throw Error('没有可用的目标照片 / No eligible target frames');
            const normTpl=normalizeRegionTemplate(tpl);
            const needFallback=Boolean(!normTpl.sceneSignature||normTpl.objects.some(o=>!o.signature));
            const anchorRegions=needFallback&&anchorF.regions?.objects?.length?anchorF.regions.objects:[];
            const batch=await planBurstReuse({
              template:normTpl,
              anchorFrame:{
                id:anchorF.id,
                name:anchorF.name,
                file:anchorF.versions[anchorVerKey].file,
                baseSha256:anchorBinding.baseSha256,
                regions:anchorRegions
              },
              targetFrames:targetList
            });
            if(!batch.model)batch.model=BURST_MODEL_ID;
            book.action(p,{op:'saveBurstBatch',batch});
            return {batch};
          };
          const pr=burstQueue.then(runPlan,runPlan);
          burstQueue=pr.catch(()=>{});
          return send(res,await pr);
        }
        // /region-burst-apply
        const opName=payload.op;
        const allowedOps=['pilot','confirmPilot','remaining','retryFailed','skipFrame','correctFrame','rollback'];
        if(typeof opName!=='string'||!allowedOps.includes(opName)){
          throw Error('无效的连拍复用操作 / Invalid burst operation');
        }
        const runApply=async()=>{
          const batch=(p.burstBatches||[]).find(b=>b.id===payload.batchId);
          if(!batch)throw Error('找不到连拍复用批次 / Burst batch not found');
          const bindingsByFrame={};
          const bindingErrorsByFrame={};
          if(['pilot','remaining','retryFailed'].includes(opName)){
            const fids=opName==='pilot'
              ?(batch.representativeFrameIds||[]).slice(0,3)
              :(batch.frames||[]).filter(fr=>opName==='retryFailed'?fr.failed:!fr.applied).map(fr=>fr.frameId);
            for(const fid of fids){
              const tf=p.items.find(x=>x.id===Number(fid));
              if(!tf){bindingErrorsByFrame[fid]='找不到目标照片 / Target frame missing';continue;}
              const tBase=(tf.versions[tf.choice]?.qa?.grade?.base??tf.choice)||'original';
              const baseKey=Object.hasOwn(tf.versions,tBase)?tBase:'original';
              if(!tf.versions[baseKey]?.file){
                bindingErrorsByFrame[tf.id]='找不到已显影底图 / Missing developed base version';
                continue;
              }
              try{
                bindingsByFrame[tf.id]=await buildServerBinding(p,tf,baseKey);
              }catch(err){
                bindingErrorsByFrame[tf.id]=String(err?.message||'Base binding verification failed').replace(/[A-Za-z]:[\\/][^\s"'<>|*?]+/g,'[path]').slice(0,180);
              }
            }
          }
          const out=book.action(p,{
            op:'burstOp',
            burstOp:opName,
            batchId:payload.batchId,
            frameId:payload.frameId,
            skip:payload.skip,
            objects:payload.objects,
            bindingsByFrame,
            bindingErrorsByFrame
          });
          if(out?.appliedCount>0)void book.drain();
          return {
            ...out,
            batch:{
              ...out.batch,
              frames:(out.batch.frames||[]).map(({previousDraft,...fr})=>fr)
            }
          };
        };
        const pr=burstQueue.then(runApply,runApply);
        burstQueue=pr.catch(()=>{});
        return send(res,await pr);
      }
      if(path==='/grade-agent'){
        const controller=new AbortController();
        res.once('close',()=>controller.abort());
        return send(res,await gradeAgent(await body(req),controller.signal));
      }
      if(path==='/region-segment'||path==='/region-assist'||path==='/region-grade-agent'||path==='/region-detail-analyze'){
        if(!p)throw Error('请先选择项目');
        const payload=await body(req);
        const f=p.items.find(x=>x.id===Number(payload.frame));
        if(!f)throw Error('无此图像');
        const binding=await buildServerBinding(p,f,payload.version);
        checkExpectedHash(binding,payload.expectedBaseSha256);
        const ver=f.versions[payload.version];
        const imgPath=ver.preview||ver.file;
        const context={requestContext:payload.requestContext,snapshot:payload.snapshot,baseSha256:binding.baseSha256};
        const respond=result=>send(res,{...result,binding});
        if(path==='/region-detail-analyze'){
          if(!Array.isArray(payload.objects))throw Error('对象列表格式无效 / Invalid objects array');
          const objects=payload.objects;
          const allowedEngines=['auto','chroma','local','drunet','scunet_onnx'];
          const reqEng=payload.detailEngine===undefined?'auto':payload.detailEngine;
          if(typeof reqEng!=='string'||!allowedEngines.includes(reqEng)){
            throw Error('无效的局部降噪引擎 / Invalid local denoise engine');
          }
          if(payload.genre!==undefined&&(typeof payload.genre!=='string'||!Object.hasOwn(genres,payload.genre))){
            throw Error('无效的题材 / Invalid genre');
          }
          const runAnalyze=async()=>{
            const started=Date.now();
            const toggles=book.engineToggles();
            const fallbackFrom=(reqEng==='drunet'||reqEng==='scunet_onnx')&&(!isModelInstalled(reqEng)||toggles[reqEng]===false)?reqEng:null;
            // Interactive preview analysis runs a serialized 960px 16-bit chroma proxy across ALL objects
            // so locks, priority rules, and overlaps match actual render compositing semantics without spiking RSS.
            const cleanEngine='chroma';
            const proxyAnalysis=reqEng!=='auto'&&reqEng!=='chroma';
            const rawOut=await sharp(ver.file,{ignoreIcc:true})
              .autoOrient()
              .resize(960,960,{fit:'inside',withoutEnlargement:true})
              .removeAlpha()
              .toColourspace('rgb16')
              .raw({depth:'ushort'})
              .toBuffer({resolveWithObject:true});
            if(rawOut.info.channels!==3)throw Error('局部降噪分析需要 RGB 图像 / Local detail analysis requires RGB image');
            const w=rawOut.info.width, h=rawOut.info.height;
            const basePx=new Uint16Array(rawOut.data.buffer,rawOut.data.byteOffset,rawOut.data.byteLength/2);
            const cleanPx=Uint16Array.from(basePx);
            chromaGuidedDenoise16(cleanPx,w,h);
            const overlapReport=detectRegionOverlaps(objects,w,h);
            const genre=payload.genre!==undefined?payload.genre:(Object.hasOwn(genres,p.genre)?p.genre:'general');
            const alreadyDenoised=Boolean(
              ver.qa?.denoise||
              ['local','chroma','median','refine','guided','scunet','drunet','scunet_onnx','waifu2x'].includes(payload.version)||
              ver.qa?.protection?.base||
              ver.qa?.grade?.regionDetailSummary?.appliedCount>0
            );
            const baseMeta=alreadyDenoised?{denoise:ver.qa?.denoise||{method:payload.version}}:null;
            const compCurrent=applyRegionDetailEdits(basePx,cleanPx,w,h,3,objects,{genre,baseMeta});
            const perObject=[];
            for(const obj of objects){
              if(!obj||obj.enabled===false)continue;
              const locked=isLockedObject(obj);
              const checkOnly=hasCheckNote(obj)&&!hasAdjustNote(obj)&&!hasPreserveNote(obj)&&!locked;
              const evalWithOverride=detailOverride=>{
                const trialList=objects.map(o=>o?.id===obj.id&&detailOverride
                  ? {...o,detail:{...(o.detail||{}),...detailOverride}}
                  : o);
                const comp=detailOverride
                  ? applyRegionDetailEdits(basePx,cleanPx,w,h,3,trialList,{genre,baseMeta})
                  : compCurrent;
                const target=trialList.find(o=>o?.id===obj.id)||obj;
                return measureRegionDetailQa(basePx,comp.pixels,w,h,3,target,{minSamples:64,patchRadius:20});
              };
              const current=evalWithOverride(null);
              perObject.push({
                id:obj.id,
                name:obj.name,
                current,
                presets:(locked||checkOnly)?{off:current,light:current,standard:current}:{
                  off:evalWithOverride(DETAIL_PRESETS.off),
                  light:evalWithOverride(DETAIL_PRESETS.light),
                  standard:evalWithOverride(DETAIL_PRESETS.standard)
                }
              });
            }
            return {
              width:w,height:h,
              cleanEngine,
              requestedEngine:reqEng,
              proxyAnalysis,
              ...(fallbackFrom&&{fallbackFrom}),
              alreadyDenoised,
              overlapReport,
              objects:perObject,
              elapsedMs:Date.now()-started,
              peakRssMb:Math.round((process.memoryUsage().rss/(1024*1024))*10)/10
            };
          };
          const resultPromise=detailAnalyzeQueue.then(runAnalyze,runAnalyze);
          detailAnalyzeQueue=resultPromise.catch(()=>{});
          return respond(await resultPromise);
        }
        const subKey=!ver?.qa?.cropped?Object.keys(f.versions).findLast(k=>f.versions[k]?.qa?.subject&&f.versions[k]?.file):null;
        const subjectMaskPath=subKey?join(dirname(f.versions[subKey].file),'subject.png'):null;
        if(path==='/region-segment'){
          return respond(await segmentClickRegion(imgPath,payload.point,{
            tolerance:payload.tolerance,
            useModel:payload.useModel!==false,
            subjectMaskPath
          }));
        }
        const controller=new AbortController();
        res.once('close',()=>controller.abort());
        if(path==='/region-grade-agent'){
          return respond(await regionAgent(imgPath,payload.objects,{
            ...context,
            objectId:payload.objectId,
            editor:payload.editor,
            reviewer:payload.reviewer,
            rounds:payload.rounds,
            genre:payload.genre||p.genre||'general',
            lang:payload.lang,
            consent:payload.consent,
            attempt:payload.attempt,
            beforeParamsById:payload.beforeParamsById,
            signal:controller.signal
          }));
        }
        return respond(await assistRegions(imgPath,payload.objects,{
          ...context,
          genre:payload.genre||p.genre||'general',
          mode:payload.mode,
          subjectMaskPath,
          signal:controller.signal
        }));
      }
      if(path==='/agent'){
        if(!token||!matchToken(req.headers['x-studio-session'],token))throw Error('Studio bridge disabled or session expired');
        return send(res,await handleStudio(book,await body(req)));
      }
      if(path==='/recover'){
        if(!p||!q('id'))throw Error('Select a project');
        const op=q('op');
        const candidate=await book.recover(p,q('job'),op,q('candidate'),op==='manual'?req:null);
        void book.drain();
        return send(res,{candidate});
      }
      if(path==='/watermark'){
        const name=q('name')||'watermark.png';
        const buf=await rawBody(req,4*1024*1024);
        const watermark=await book.watermarks.save(name,buf);
        book.save();
        return send(res,{watermark,watermarks:book.watermarks.list()});
      }
      if(path==='/file'){
        const name=q('name'),size=Number(req.headers['content-length']);
        if(!p||!name||name.length>255||/[\\\/:\x00-\x1f]/.test(name)||!supported(name)||!size||size>2**30)
          throw Error('仅支持 1 GiB 以内的单张照片');
        book.assertEditable(p);
        const file=join(root,p.id,randomUUID()+extname(name));
        uploads.set(p,(uploads.get(p)??0)+1);
        try{
          await pipeline(req,createWriteStream(file,{flags:'wx'}));
          book.add(p,[{file,name}]);void book.drain();return send(res,{ok:true});
        }catch(err){
          await unlink(file).catch(()=>{});
          throw err;
        }finally{
          const remaining=uploads.get(p)-1;
          if(remaining)uploads.set(p,remaining);
          else uploads.delete(p);
        }
      }
      if(path!=='/action')throw Error('Unknown route');
      const a=await body(req);
      let project=p, outcome;
      if(a.op==='setOnnxCpuSession')return send(res,{onnxCpuSession:book.setOnnxCpuSession(a.enabled)});
      if(a.op==='create'){
        project=book.create(a.name);
      }else if(a.op==='demo'){
        project=book.create('山间暮色 · 合成练习');
        book.add(project,await samples(join(root,project.id,'samples')));
      }else if(a.op==='source'&&source){
        const files=(await readdir(source,{withFileTypes:true})).filter(e=>e.isFile()&&supported(e.name))
          .map(e=>({name:e.name,file:join(source,e.name)})).sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
        if(!files.length)throw Error('指定文件夹内没有支持的照片');
        project=book.create(basename(source));book.add(project,files);
      }else if(a.op==='pickFolder'){
        const picked=await pickLocalFolder();
        return send(res,{id:project?.id||'',...picked});
      }else if(a.op==='openFolder'){
        const rawDir=typeof a.folderPath==='string'?a.folderPath.trim():'';
        if(!rawDir||rawDir.includes('\0')||!isAbsolute(rawDir)||/^(\\\\|\/\/)/.test(rawDir))
          throw Error('请输入有效的本地绝对文件夹路径（不支持网络 UNC 路径）/ Please provide a valid local absolute folder path');
        const dir=await realpath(rawDir);
        const dirStat=await stat(dir);
        if(!dirStat.isDirectory())throw Error('指定路径不是文件夹 / Path is not a directory');
        if(rootReal&&overlapsDir(dir,rootReal))
          throw Error('不能直读 ShibaRAW 内部工作目录 / Cannot open Studio internal workspace directory');
        const files=(await readdir(dir,{withFileTypes:true})).filter(e=>e.isFile()&&supported(e.name))
          .map(e=>({name:e.name,file:join(dir,e.name)})).sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
        if(!files.length)throw Error('该文件夹内没有支持的 RAW / JPEG / TIFF 照片 / No supported photos found in folder');
        if(files.length>5000)throw Error('单次直读文件夹最多支持 5000 张照片 / Folder exceeds 5,000 photo limit');
        project=book.create(basename(dir));
        book.add(project,files);
        void book.drain();
        return send(res,{id:project.id,name:project.name,count:files.length});
      }else if(a.op==='saveProfile'){
        const saved=profiles.save(a.profile||a);
        book.save();
        return send(res,{id:project?.id||'',profile:saved});
      }else if(a.op==='importProfilesXmp'){
        const summary=profiles.importXmpBatch(a.files,{genre:a.genre||project?.genre||'general'});
        book.save();
        return send(res,{id:project?.id||'',...summary,profiles:profiles.list()});
      }else if(a.op==='exportSidecar'){
        if(!p)throw Error('请先选择项目');
        if(typeof a.planDigest!=='string'||!/^[a-f0-9]{64}$/.test(a.planDigest)){
          res.statusCode=409;
          return send(res,{code:'SIDECAR_STALE',error:'SIDECAR_STALE · 请先预检 / Review sidecars first'});
        }
        if(projectLocks.has(p.id))throw Error('该项目正在执行导出或归档操作，请稍候');
        book.assertEditable(p);
        projectLocks.add(p.id);
        try{
          const outDir=join(root,p.id,'sidecar-'+randomUUID());
          const exported=await exportSidecarBundle(p,outDir,{
            planDigest:a.planDigest,
            mark:a.mark==='all'?'all':'edit',
            includeLabel:Boolean(a.includeLabel),
            mergeExisting:a.mergeExisting!==false,
            skipUnmergeable:a.skipUnmergeable===true
          });
          if(!Array.isArray(p.sidecars))p.sidecars=[];
          p.sidecars.unshift({dir:exported.dir,count:exported.count,mergeExisting:exported.manifest.mergeExisting,
            skippedCount:exported.manifest.skipped?.length||0,conflictCount:exported.conflictCount,created:Date.now()});
          book.save();
          return send(res,{id:p.id,...exported});
        }catch(err){
          if(err.code!=='SIDECAR_STALE')throw err;
          res.statusCode=409;
          return send(res,{code:err.code,error:err.message});
        }finally{projectLocks.delete(p.id);}
      }else if(a.op==='saveWorkflow'){
        const saved=workflows.save(a.workflow||a);
        book.save();
        return send(res,{id:project?.id||'',workflow:saved,workflows:workflows.list()});
      }else if(a.op==='deleteWorkflow'){
        workflows.remove(a.workflowId);
        book.save();
        return send(res,{id:project?.id||'',workflows:workflows.list()});
      }else if(a.op==='runWorkflow'){
        if(!p)throw Error('请先选择项目');
        const wf=a.workflowId?workflows.get(a.workflowId):workflows.save(a.workflow);
        const runResult=executeWorkflow(book,p,wf,profiles.list());
        void book.drain();
        return send(res,{id:p.id,...runResult});
      }else if(a.op==='applyConsistency'){
        if(!p)throw Error('请先选择项目');
        const plan=await planConsistencyAlignment(p,{
          anchorFrame:a.anchorFrame,
          targetFrames:a.targetFrames,
          strength:a.strength,
          mark:a.mark==='all'?'all':'edit'
        });
        const applied=applyConsistencyAlignment(book,p,plan,{mergeExisting:a.mergeExisting!==false});
        void book.drain();
        return send(res,{id:p.id,...applied,plan});
      }else if(a.op==='updateProjectMeta'){
        const target=a.target?book.project(a.target):p;
        if(!target)throw Error('请先选择项目');
        const meta=book.updateProjectMeta(target,a.meta||a);
        return send(res,{id:target.id,meta});
      }else if(a.op==='archiveProject'){
        const target=a.target?book.project(a.target):p;
        if(!target)throw Error('请先选择项目');
        if(uploads.has(target)||projectLocks.has(target.id))throw Error('请等待项目文件上传或导出完成');
        projectLocks.add(target.id);
        try{
          const archived=await book.archiveProject(target,join(root,target.id,'archive-'+randomUUID()),{reclaimCache:Boolean(a.reclaimCache)});
          return send(res,{id:target.id,...archived});
        }finally{projectLocks.delete(target.id);}
      }else if(a.op==='revealArchive'){
        if(process.platform!=='win32'&&process.platform!=='darwin')throw Error('当前系统不支持直接打开本地文件夹');
        const dir=p?.archives?.[0]?.dir;
        if(!dir)throw Error('请先归档项目');
        revealFolder(dir);
      }else if(a.op==='deleteProfile'){
        profiles.remove(a.profileId);
        book.save();
        return send(res,{id:project?.id||''});
      }else if(a.op==='deleteWatermark'){
        book.watermarks.remove(a.watermarkId);
        book.save();
        return send(res,{id:project?.id||''});
      }else if(a.op==='toggleEngine'){
        const eng=a.engine, enabled=a.enabled;
        if(!['scunet_onnx','waifu2x'].includes(eng)||typeof enabled!=='boolean')throw Error('无效的引擎开关');
        const es=engineState();
        if(enabled&&!es[eng].installed){
          throw Error(eng==='scunet_onnx'?'请先下载并校验 SCUNet-PSNR 模型':'请先配置本地 RETOUCH_MODEL 后再开启 waifu2x');
        }
        book.setEngineToggle(eng,enabled);
        return send(res,{id:project?.id||'',engineState:engineState()});
      }else if(a.op==='setupScunet'||a.op==='installModel'){
        const targetId=a.op==='setupScunet'?'scunet_onnx':String(a.model||'');
        const resInstall=startModelInstall(targetId,modelInstalls,{
          onDone:ok=>{if(ok&&targetId==='scunet_onnx')book.setEngineToggle('scunet_onnx',true);}
        });
        return send(res,{id:project?.id||'',...resInstall,engineState:engineState()});
      }else if(a.op==='verifyModel'){
        const verified=await verifyManagedModel(String(a.model||''));
        return send(res,{id:project?.id||'',...verified});
      }else if(a.op==='removeModel'){
        const targetId=String(a.model||'');
        if(modelInstalls[targetId]?.active)throw Error('该模型正在下载中，请稍候 / Model download in progress');
        const removed=await removeManagedModel(targetId);
        if(targetId==='scunet_onnx'&&removed.removed)book.setEngineToggle('scunet_onnx',false);
        return send(res,{id:project?.id||'',...removed,engineState:engineState()});
      }else if(a.op==='deleteProject'){
        if(!a.target)throw Error('请先选择项目');
        const target=book.project(a.target);
        if(uploads.has(target)||projectLocks.has(target.id))throw Error('请等待项目文件上传或导出完成');
        const next=await book.deleteProject(a.target);
        void book.drain();
        return send(res,{id:next});
      }else if(a.op==='clearCache'){
        if(!p)throw Error('请先选择项目');
        if(uploads.has(p)||projectLocks.has(p.id))throw Error('请等待项目文件上传或导出完成');
        const cleaned=await book.clearCache(p);
        return send(res,{id:p.id,...cleaned});
      }else if(a.op==='reveal'){
        if(process.platform!=='win32'&&process.platform!=='darwin')throw Error('当前系统不支持直接打开本地文件夹');
        const dir=p?.batches?.[0]?.dir;
        if(!dir)throw Error('请先完成交付');
        revealFolder(dir);
      }else if(a.op==='revealSidecar'){
        if(process.platform!=='win32'&&process.platform!=='darwin')throw Error('当前系统不支持直接打开本地文件夹');
        const dir=p?.sidecars?.[0]?.dir;
        if(!dir)throw Error('请先生成 Lightroom XMP 回写包');
        revealFolder(dir);
      }else if(a.op==='revealPs'){
        if(process.platform!=='win32'&&process.platform!=='darwin')throw Error('当前系统不支持直接打开本地文件夹');
        const frame=p?.items.find(x=>x.id===Number(a.frame));
        const selected=frame?.versions?.[a.version];
        const base=selected?.qa?.grade ? frame.versions[selected.qa.grade.base] : selected;
        const dir=base?.qa?.psReturn ? dirname(base.file) : frame?.photoshop?.dir;
        if(!dir)throw Error('请先生成 Photoshop 分层文件');
        revealFolder(dir);
      }else {
        if(!q('id'))throw Error('请先选择项目');
        if(['saveBurstBatch','burstOp','saveRegionTemplate','recordRegionArchive'].includes(a.op)){
          throw Error('请使用专用连拍复用或交接接口 / Use dedicated burst/handoff endpoints');
        }
        if(['saveRegions','clearRegions','restoreRegions'].includes(a.op)){
          let binding=null;
          if(a.op!=='restoreRegions'&&a.baseVersion!==undefined){
            const f=p.items.find(x=>x.id===a.frame);
            binding=await buildServerBinding(p,f,a.baseVersion);
            checkExpectedHash(binding,a.expectedBaseSha256);
          }
          outcome=book.action(p,{...a,binding});
        }else outcome=book.action(p,a);
      }
      void book.drain();
      send(res,{id:project.id,...outcome});
    }catch(e){
      if(res.headersSent)return res.destroy();
      const rawMsg=String(e?.message||'Request failed');
      const safeMsg=rawMsg
        .replace(/\bfile:\/\/\S+/gi,'[path]')
        .replace(/[A-Za-z]:[\\/][^\s"'<>|*?]+/g,'[path]')
        .replace(/(^|\s)\/(?:Users|home|var|tmp|mnt|media|Volumes|etc|opt|srv|root|private)\/[^\s"'<>]+/gi,'$1[path]');
      res.statusCode=400;send(res,{error:root?safeMsg.replaceAll(root,'[studio]'):safeMsg});
    }
  });
  server.once('close',()=>{for(const st of Object.values(modelInstalls)){if(st?.child){try{st.child.kill();}catch{}}}});
  await new Promise((ok,fail)=>server.once('error',fail).listen(port,'127.0.0.1',ok));
  try{
    book=new Book(root);
    rootReal=await realpath(root).catch(()=>resolve(root));
    profiles=new ProfileStore(root);
    workflows=new WorkflowStore(root);
    if(agent)token=await startBridge(server,root);
    else await clearBridge(root);
    host='127.0.0.1:'+server.address().port;
    void book.drain();
    const url='http://'+host;
    if(open)openBrowser(url);
    return {server,book,profiles,url};
  }catch(e){server.close();throw e;}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  if(process.env.RETOUCH_MODEL===undefined){
    const bundledWaifu=resolveDefaultWaifu2x();
    if(bundledWaifu)process.env.RETOUCH_MODEL=bundledWaifu;
  }
  const {values}=parseArgs({options:{source:{type:'string'},open:{type:'boolean'},agent:{type:'boolean'}}});
  const root=resolve(import.meta.dirname,'../work/studio');
  serve(root,values).then(({server,url})=>{
    console.log('ShibaRAW — AI Photography Workflow  ·  '+url+'  ·  Ctrl+C 停止服务');
    for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>server.close());
  })
    .catch(async e=>{
      if(values.open&&!values.agent&&!values.source&&e.code==='EADDRINUSE'){
        const url='http://127.0.0.1:4317';
        const info=await fetch(url+'/ping',{redirect:'error',signal:AbortSignal.timeout(2000)})
          .then(res=>res.json()).catch(()=>null);
        if(info?.app==='raw-retouch-studio'&&info.api===STUDIO_API_VERSION)return openBrowser(url);
        if(info?.app==='raw-retouch-studio'){
          console.error('端口 4317 正在运行旧版 ShibaRAW 后台进程，请先结束旧进程后再重新启动工作台');
          process.exitCode=1;
          return;
        }
      }
      console.error(e.code==='EADDRINUSE'?'端口 4317 已被占用，请检查已运行的工作台':e.message);process.exitCode=1;});
}
