import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, statSync, lstatSync } from 'node:fs';
import { copyFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { genres } from './ui/genres.js';
import { makePreference } from './ui/preference.js';
import { settings, hasTone, hasCrop } from './ui/color.js';
import { normalizeRegionList, hasActiveRegionEdits, isLockedObject, REGION_SCHEMA, REGION_DEMO_SCHEMA } from './ui/regions.js';
import { hasActiveDetailEdits } from './ui/region-detail.js';
import { normalizeBinding, REGION_DRAFT_SCHEMA } from './ui/region-safety.js';
import {
  MAX_TEMPLATE_COUNT, MAX_BURST_FRAMES, MAX_BURST_BATCHES, REGION_BURST_BATCH_SCHEMA,
  normalizeRegionTemplate, canApplyFrameAuto, computeBurstSummary
} from './ui/region-burst.js';
import { randomUUID, createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { canRetryOnnxCrash, executeInChildProcess, getOnnxExitDiag, isWindowsElectronRuntime, shouldIsolateOnnxJob } from './onnx-runner.js';
import { isOnnxDenoiseBaseJob } from '../denoise/onnx-phases.js';
import { hasNativeOrt } from '../denoise/models.js';
import { isRaw } from '../src/raw.js';
import { validateDelivery, deliverBatch } from './delivery.js';
import { WatermarkStore } from './watermark.js';
import { projectCacheStats, clearUnusedCache } from './cache.js';
import { photoshopEnabled, handoffPhotoshop } from './photoshop.js';
import { eligible, stageDng, verifyDng } from './recovery.js';
import { group } from './vision.js';
import { engines, processFrame, reviewVersion, hash, guard } from './process.js';
import { normalizeRegions, normalizeAdaptive } from './protect.js';
import { installed } from '../subject/model.js';
import { detectAnomalies } from './workflow.js';

const cleanMetaText = (v, max) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '');
const PROJECT_STATUSES = ['active', 'delivered', 'archived'];

export function normalizeProjectMeta(raw = {}) {
  const m = raw && typeof raw === 'object' ? raw : {};
  const client = cleanMetaText(m.client, 60);
  const shootDate = typeof m.shootDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.shootDate.trim()) ? m.shootDate.trim() : '';
  const rawTags = Array.isArray(m.tags) ? m.tags : (typeof m.tags === 'string' ? m.tags.split(/[,，\n]/) : []);
  const seen = new Set();
  const tags = [];
  for (const t of rawTags) {
    const s = cleanMetaText(t, 24);
    const key = s.toLowerCase();
    if (!s || seen.has(key)) continue;
    seen.add(key);
    tags.push(s);
    if (tags.length >= 12) break;
  }
  const status = PROJECT_STATUSES.includes(m.status) ? m.status : 'active';
  const notes = cleanMetaText(m.notes, 240);
  return { client, shootDate, tags, status, notes };
}

export const supported=name=>isRaw(name)||/\.(jpg|jpeg|png|tiff?|webp)$/i.test(name);
export function isSupportedRegionSchema(schema) {
  return [REGION_SCHEMA, REGION_DEMO_SCHEMA, REGION_DRAFT_SCHEMA].includes(schema);
}

function nextRegionDraft(current, action) {
  const restore = action.op === 'restoreRegions';
  if ((current?.schema != null && !isSupportedRegionSchema(current.schema)) ||
      (restore && current?.previous?.schema != null && !isSupportedRegionSchema(current.previous.schema))) {
    throw Error('不支持的标注草稿版本 / Unsupported region draft schema');
  }
  const draftRev = Number.isInteger(current?.draftRev) ? current.draftRev : 0;
  if (action.expectedDraftRev !== undefined &&
      (!Number.isSafeInteger(action.expectedDraftRev) || action.expectedDraftRev !== draftRev)) {
    throw Error('DRAFT_REV_CONFLICT: 草稿版本已变化，请刷新后再保存 / Draft revision conflict');
  }
  if (restore && !Array.isArray(current?.previous?.objects)) {
    throw Error('没有可恢复的标注草稿 / No previous region draft');
  }
  const source = restore ? current.previous : action;
  const objects = action.op === 'clearRegions' ? [] : normalizeRegionList(source.objects ?? []);
  const binding = normalizeBinding(source.binding);
  let previous = null;
  if (current?.schema || current?.objects?.length) {
    const { previous: older, ...snapshot } = current;
    previous = snapshot;
  }
  return { schema: REGION_DRAFT_SCHEMA, binding, draftRev: draftRev + 1, updated: Date.now(), objects, previous };
}

const pending=j=>['running','queued','blocked'].includes(j.status);
const baseline=j=>j.type==='version'&&j.engine==='original';
const downstream=j=>j.type==='export'||j.type==='version'&&!baseline(j);
const lastBase=(p,f)=>p.jobs.findLast(j=>j.frame===f.id&&baseline(j));
function resumeFrame(p,f){
  for(const j of p.jobs){
    if(j.frame!==f.id||j.status!=='blocked')continue;
    const valid=j.type==='export'?f.mark==='edit'&&f.choice===j.engine&&!hasOutput(f):
      f.mark!=='skip'&&(!j.requestMark||f.mark===j.requestMark)&&!f.versions[j.engine];
    j.status=valid?'queued':'cancelled';
  }
}
const get=(list,id)=>{const item=list.find(i=>i.id===id);if(!item)throw Error('未找到记录');return item;};
function hasOutput(f){
  const out=f.delivery;
  if(!out||out.engine!==f.choice||!/^[0-9a-f]{64}$/i.test(out.sourceSha256))return false;
  try {
    const src=lstatSync(f.versions[f.choice].file);
    if(!src.isFile()||src.size!==out.sourceSize||src.mtimeMs!==out.sourceTime)return false;
    const st=lstatSync(out.file);
    return st.isFile()&&st.size===out.size&&st.mtimeMs===out.time;
  } catch{return false;}
}
function filename(f) {
  return String(f.id).padStart(4,'0')+'_'+parse(f.name).name.slice(0,80).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_')+'.jpg';
}

// Keep synchronous pixel loops and external model calls off the HTTP thread.
function execute(f,job,dir,engineToggles,runtime=process){
  if(job.type!=='version')return processFrame(f,job,dir,engineToggles);
  if(shouldIsolateOnnxJob(job,runtime))return executeInChildProcess(f,job,dir,engineToggles,{runtime});
  return new Promise((resolve,reject)=>{
    const w=new Worker(new URL('./worker.js',import.meta.url),{workerData:{f,job,dir,engineToggles},execArgv:[]});
    let settled=false;
    const onMessage=m=>{
      if(!m||typeof m!=='object'||m.type==='phase')return;
      if(!('value' in m)&&!('error' in m))return;
      const failed='error' in m;
      finish(failed?reject:resolve,failed?Object.assign(Error(String(m.error||'处理失败')),{code:m.code}):m.value);
    };
    const onExit=()=>finish(reject,Error('处理进程已退出'));
    const onError=err=>finish(reject,err);
    function finish(fn,val){
      if(settled)return;
      settled=true;
      w.off('message',onMessage);
      w.off('exit',onExit);
      w.off('error',onError);
      // Native worker teardown can report an error after a completed result.
      w.once('error',()=>{});
      w.unref();
      fn(val);
    }
    w.on('message',onMessage);
    w.once('exit',onExit);
    w.once('error',onError);
  });
}

function loadBookData(filePath,backupPath){
  const tryRead=p=>{
    const parsed=JSON.parse(readFileSync(p,'utf8'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new SyntaxError('Invalid store root object');
    return parsed;
  };
  if(existsSync(filePath)){
    try{return tryRead(filePath);}
    catch(err){
      if(err instanceof SyntaxError&&existsSync(backupPath)){
        try{
          const recovered=tryRead(backupPath);
          const temp=filePath+'.tmp';
          writeFileSync(temp,JSON.stringify(recovered),{flush:true});
          renameSync(temp,filePath);
          return recovered;
        }catch{/* both corrupt */}
      }
      throw err;
    }
  }
  if(existsSync(backupPath)){
    try{return tryRead(backupPath);}catch{/* fall through */}
  }
  return {schema:2,projects:[],paused:false,rev:0};
}

export class Book {
  constructor(root,run,opts={}){
    this.root=root;
    this.runtime=opts.runtime??process;
    this.cpuSupported=isWindowsElectronRuntime(this.runtime)&&(opts.nativeOrt??hasNativeOrt());
    this.onnxCpuSession=false;
    this.run=run??((f,job,dir,toggles)=>execute(f,job,dir,toggles,this.runtime));
    this.photoshopAllowed=opts.photoshop??photoshopEnabled();
    this.psRunner=opts.psRunner;
    this.cleaning=new Set();
    mkdirSync(root,{recursive:true});
    this.watermarks=new WatermarkStore(root);
    this.path=join(root,'studio.json');
    this.backupPath=join(root,'studio.json.bak');
    this.data=loadBookData(this.path,this.backupPath);
    if(!this.data.schema)this.data.schema=2;
    if(!Array.isArray(this.data.projects))this.data.projects=[];
    if(!Number.isFinite(this.data.rev))this.data.rev=0;
    // Keep legacy renders intact, but never report unaligned measurements as a match.
    for(const p of this.data.projects)for(const f of p.items)for(const {qa} of Object.values(f.versions??{})){
      if(qa&&(qa.cropped||hasCrop(qa.grade?.params)))Object.assign(qa,{cropped:true,delta:null,retained:null});
    }
    for(const p of this.data.projects)for(const j of p.jobs)if(j.status==='running'){
      j.status='failed';j.error='上次运行中断，请检查输出再重试';this.data.paused=true;
    }
    this.save();
  }
  save(){
    this.data.rev++;
    if(existsSync(this.path))copyFileSync(this.path,this.backupPath);
    const temp=this.path+'.tmp';
    writeFileSync(temp,JSON.stringify(this.data),{flush:true});
    renameSync(temp,this.path);
  }
  create(name,meta){
    const safeName=(typeof name==='string'?name.trim().slice(0,80):'')||'未命名项目';
    const p={id:randomUUID(),name:safeName,items:[],jobs:[],created:Date.now(),batches:[],meta:normalizeProjectMeta(meta)};
    mkdirSync(join(this.root,p.id));
    this.data.projects.unshift(p);
    this.save();
    return p;
  }
  updateProjectMeta(p,patch){
    this.assertEditable(p);
    const cleanPatch={};
    if(patch&&typeof patch==='object'&&!Array.isArray(patch)){
      for(const [k,v] of Object.entries(patch)){
        if(v===undefined)continue;
        if(k==='status'&&(v===''||v===null))continue;
        cleanPatch[k]=v;
      }
    }
    p.meta=normalizeProjectMeta({...normalizeProjectMeta(p.meta),...cleanPatch});
    this.save();
    return p.meta;
  }
  projectCatalog(query={}){
    const q=cleanMetaText(query.q,80).toLowerCase();
    const tag=cleanMetaText(query.tag,24).toLowerCase();
    const client=cleanMetaText(query.client,60).toLowerCase();
    const status=PROJECT_STATUSES.includes(query.status)?query.status:'all';
    const camera=cleanMetaText(query.camera,60).toLowerCase();
    const genre=typeof query.genre==='string'&&Object.hasOwn(genres,query.genre)?query.genre:'all';
    const minStars=Math.max(0,Math.min(5,Number(query.minStars)||0));

    const allTags=new Set(), allClients=new Set(), allCameras=new Set();
    let totalPhotos=0, totalPicks=0, totalBytes=0, totalReclaimableBytes=0;
    const rows=[];

    for(const p of this.data.projects){
      const meta=normalizeProjectMeta(p.meta);
      const cams=[...new Set((p.items||[]).map(f=>f.camera).filter(Boolean))];
      for(const t of meta.tags)allTags.add(t);
      if(meta.client)allClients.add(meta.client);
      for(const c of cams)allCameras.add(c);
      const inv=this.inventory(p);
      const ready=inv.filter(r=>r.ready).length;
      const stats=this.cacheStats(p);
      totalPhotos+=p.items.length;
      totalPicks+=inv.length;
      totalBytes+=stats.totalBytes;
      totalReclaimableBytes+=stats.reclaimableBytes;

      const maxStars=(p.items||[]).reduce((m,f)=>Math.max(m,f.stars||0),0);
      const failedJobs=(p.jobs||[]).filter(j=>j.status==='failed').length;
      const row={
        id:p.id,
        name:p.name,
        genre:p.genre??'general',
        created:p.created,
        meta,
        count:p.items.length,
        picks:inv.length,
        ready,
        rated:(p.items||[]).filter(f=>(f.stars||0)>0).length,
        maxStars,
        batchesCount:(p.batches||[]).length,
        sidecarsCount:(p.sidecars||[]).length,
        archivesCount:(p.archives||[]).length,
        failedJobs,
        cameras:cams,
        cacheBytes:stats.totalBytes,
        reclaimableBytes:stats.reclaimableBytes,
        archiveReady:inv.length>0&&ready===inv.length&&failedJobs===0
      };

      if(status!=='all'&&meta.status!==status)continue;
      if(genre!=='all'&&row.genre!==genre)continue;
      if(tag&&!meta.tags.some(t=>t.toLowerCase()===tag))continue;
      if(client&&meta.client.toLowerCase()!==client)continue;
      if(camera&&!cams.some(c=>c.toLowerCase().includes(camera)))continue;
      if(minStars>0&&maxStars<minStars)continue;
      if(q){
        const hay=[p.name,meta.client,meta.notes,...meta.tags,...cams].join(' ').toLowerCase();
        if(!hay.includes(q))continue;
      }
      rows.push(row);
    }

    return {
      projects:rows,
      summary:{
        totalProjects:this.data.projects.length,
        matchedProjects:rows.length,
        totalPhotos,
        totalPicks,
        totalBytes,
        totalReclaimableBytes,
        allTags:[...allTags].sort(),
        allClients:[...allClients].sort(),
        allCameras:[...allCameras].sort()
      }
    };
  }
  async archiveProject(p,outDir,{reclaimCache=false}={}){
    this.assertEditable(p);
    if(this.recovering?.p===p||p.jobs.some(j=>j.status==='running'||j.status==='queued')){
      throw Error('项目有任务进行中，请等队列完成后再归档');
    }
    let cleaned=null;
    if(reclaimCache){
      cleaned=await this.clearCache(p);
    }
    const meta=normalizeProjectMeta({...normalizeProjectMeta(p.meta),status:'archived'});
    const inv=this.inventory(p);
    const stats=this.cacheStats(p);
    const cams=[...new Set((p.items||[]).map(f=>f.camera).filter(Boolean))];
    await mkdir(outDir);
    const manifest={
      format:'ShibaRAW-project-archive',
      version:1,
      archivedAt:new Date().toISOString(),
      projectId:p.id,
      projectName:p.name,
      genre:p.genre??'general',
      meta,
      cameras:cams,
      totals:{
        frames:p.items.length,
        picks:inv.length,
        ready:inv.filter(r=>r.ready).length,
        batches:(p.batches||[]).length,
        sidecars:(p.sidecars||[]).length,
        cacheBytes:stats.totalBytes,
        reclaimableBytes:stats.reclaimableBytes,
        ...(cleaned&&{reclaimedVersions:cleaned.removedVersions,freedBytes:cleaned.freedBytes})
      },
      picks:inv.map(({id,name,engine,ready,sha256,sourceSha256,width,height})=>({
        frame:id,name,engine,ready,...(sha256&&{sha256}),...(sourceSha256&&{sourceSha256}),...(width&&{width,height})
      }))
    };
    const manifestPath=join(outDir,'archive-manifest.json');
    await writeFile(manifestPath,JSON.stringify(manifest,null,2)+'\n',{encoding:'utf8',flag:'wx'});
    const manifestSha256=await hash(manifestPath);
    p.meta=meta;
    if(!Array.isArray(p.archives))p.archives=[];
    p.archives.unshift({dir:outDir,created:Date.now(),manifestSha256,picks:inv.length,freedBytes:cleaned?.freedBytes||0});
    this.save();
    return {dir:outDir,manifestSha256,manifest,cleaned};
  }
  project(id){return get(this.data.projects,id);}
  onnxCpuSessionState(){
    return {supported:this.cpuSupported,enabled:this.onnxCpuSession};
  }
  setOnnxCpuSession(enabled){
    if(!this.cpuSupported||typeof enabled!=='boolean')throw Error('Invalid or unsupported CPU mode');
    this.onnxCpuSession=enabled;
    return this.onnxCpuSessionState();
  }
  engineToggles(){
    const c=this.data.connectors||{};
    return {scunet_onnx:c.scunet_onnx!==false,waifu2x:c.waifu2x!==false};
  }
  setEngineToggle(engine,enabled){
    if(!['scunet_onnx','waifu2x'].includes(engine)||typeof enabled!=='boolean')throw Error('无效的引擎开关');
    this.data.connectors={...this.engineToggles(),[engine]:enabled};
    this.save();
    return this.engineToggles();
  }
  assertEditable(p){
    if(this.cleaning.has(p))throw Error('正在清理该项目缓存，请稍后重试 / Cache cleanup in progress');
  }
  requirePhotoshop(){
    if(!this.photoshopAllowed)throw Error('请先配置 RETOUCH_PHOTOSHOP=1（支持 Windows 与 macOS）');
  }
  async deleteProject(id){
    const p=this.project(id);
    this.assertEditable(p);
    if(this.recovering?.p===p||p.jobs.some(j=>j.status==='running'))throw Error('项目有任务正在运行，请先暂停并等待当前任务结束');
    const dir=resolve(join(this.root,p.id));
    if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(p.id)||dirname(dir)!==resolve(this.root))throw Error('项目目录异常');
    if(existsSync(dir)&&!lstatSync(dir).isDirectory())throw Error('项目目录异常');
    this.data.projects=this.data.projects.filter(x=>x.id!==p.id);
    this.save();
    await rm(dir,{recursive:true,force:true});
    return this.data.projects[0]?.id||'';
  }
  add(p,sources){
    this.assertEditable(p);
    const added=sources.map(({file,name})=>{
      const st=lstatSync(file);
      if(!st.isFile()||!supported(name))throw Error('不支持的照片');
      return {source:file,name,time:st.mtimeMs,size:st.size,versions:{},choice:'original',mark:'hold',stars:0};
    });
    for(const f of added){
      f.id=p.items.length+1;p.items.push(f);
      this.enqueue(p,f,'scan');
    }
    this.save();
  }
  enqueue(p,f,type,engine,grade,protection){
    this.assertEditable(p);
    if(p.jobs.some(j=>j.frame===f.id&&j.type===type&&j.engine===engine&&pending(j)))return;
    const job={id:randomUUID(),type,engine,grade,protection,frame:f.id,status:'queued',attempt:0};
    if(!f.versions.original&&lastBase(p,f)?.status==='failed'){
      if(baseline(job))return; // Only an explicit retry can repeat a failed decode.
      if(downstream(job))job.status='blocked';
    }
    if(downstream(job))job.requestMark=f.mark;
    p.jobs.push(job);
  }
  async recover(p,jobId,op,candidateId,upload){
    this.assertEditable(p);
    const j=get(p.jobs,jobId), f=get(p.items,j.frame);
    if(this.recovering||lastBase(p,f)!==j||!eligible(f,j))throw Error('Recovery unavailable. Refresh the queue.');
    this.recovering={p,f};
    try{
      if(op==='manual'||op==='adobe'){
        if(f.candidate||!!upload!==(op==='manual'))throw Error('Candidate already pending or invalid request');
        try{f.candidate=await stageDng(f,join(this.root,p.id),upload);}
        catch(e){
          if(e.message==='Frame mismatch'||e.message==='Aspect mismatch')throw Error('机型、拍摄参数或比例不符，或时间缺失 / Frame mismatch or missing metadata');
          if(e.message==='RAW / XMP changed')throw Error('原片或 XMP 已变化 / Source or sidecar changed');
          throw Error('无法转换或校验 DNG，请检查源文件、格式和磁盘空间 / DNG conversion or verification failed');
        }
      }else{
        const c=f.candidate;
        if(!c||c.info.id!==candidateId)throw Error('Candidate expired');
        if(op==='accept'){
          try{await verifyDng(f,c);}
          catch{throw Error('源文件或候选已变化，请放弃并重新核对 / Recovery integrity check failed');}
          f.versions.original=c.version;
          f.recovery={method:c.info.method,sourceSha256:c.sums[0],dngSha256:c.sha,at:Date.now()};
          j.status='done';j.recovered=c.info.method;delete j.error;
          resumeFrame(p,f);
        }else if(op!=='reject')throw Error('Invalid recovery action');
        delete f.candidate;
      }
      this.save();
      return f.candidate?.info??null;
    }finally{this.recovering=null;}
  }
  action(p,a){
    this.assertEditable(p);
    let result;
    if(a.op==='pause')this.data.paused=true;
    else if(a.op==='resume')this.data.paused=false;
    else if(a.op==='genre'){
      if(typeof a.genre!=='string'||!Object.hasOwn(genres,a.genre))throw Error('Unknown QA genre');
      p.genre=a.genre;
    }else if(a.op==='setPreference'){
      const f=get(p.items,a.frame);
      if(f.mark==='skip')throw Error('已跳过的照片不参与偏好学习');
      f.preference=makePreference(a.genre,a.preferred,a.other);
    }else if(a.op==='clearPreference'){
      delete get(p.items,a.frame).preference;
    }else if(['saveRegions','clearRegions','restoreRegions'].includes(a.op)){
      const f=get(p.items,a.frame);
      const hadDraft=Object.hasOwn(f,'regions'), prior=f.regions, rev=this.data.rev;
      f.regions=nextRegionDraft(prior,a);
      try{
        this.save();
      }catch(error){
        if(hadDraft)f.regions=prior;
        else delete f.regions;
        this.data.rev=rev;
        throw error;
      }
      if(a.op==='saveRegions'&&Array.isArray(p.burstBatches)){
        let dirty=false;
        for(const b of p.burstBatches){
          if(b.rolledBack)continue;
          const entry=b.frames?.find(fr=>Number(fr.frameId)===Number(f.id));
          if(entry&&!entry.applied&&!entry.userCorrected){
            entry.userCorrected=true;
            entry.corrected=true;
            b.summary=computeBurstSummary(b);
            dirty=true;
          }
        }
        if(dirty)this.save();
      }
      return {regions:f.regions};
    }else if(a.op==='saveRegionTemplate'){
      const tpl=normalizeRegionTemplate(a.template);
      if(!Array.isArray(p.regionTemplates))p.regionTemplates=[];
      p.regionTemplates=[tpl,...p.regionTemplates.filter(x=>x.id!==tpl.id)].slice(0,MAX_TEMPLATE_COUNT);
      result={template:tpl,regionTemplates:p.regionTemplates};
    }else if(a.op==='deleteRegionTemplate'){
      const tid=typeof a.templateId==='string'?a.templateId:'';
      if(!tid)throw Error('模板 ID 无效 / Invalid template ID');
      p.regionTemplates=(p.regionTemplates||[]).filter(x=>x.id!==tid);
      result={regionTemplates:p.regionTemplates};
    }else if(a.op==='saveBurstBatch'){
      const b=a.batch;
      if(!b||b.schema!==REGION_BURST_BATCH_SCHEMA||typeof b.id!=='string'||!b.id||!Array.isArray(b.frames)||b.frames.length>MAX_BURST_FRAMES){
        throw Error('连拍复用批次格式无效 / Invalid burst batch');
      }
      const cleanFrames=b.frames.map(fr=>{
        if(!fr||typeof fr!=='object'||Array.isArray(fr)||!Number.isInteger(Number(fr.frameId)))
          throw Error('连拍复用批次帧记录无效 / Invalid burst frame entry');
        const {previousDraft,...rest}=fr;
        return rest;
      });
      const cleanBatch={...b,frames:cleanFrames};
      if(!Array.isArray(p.burstBatches))p.burstBatches=[];
      cleanBatch.summary=computeBurstSummary(cleanBatch);
      p.burstBatches=[cleanBatch,...p.burstBatches.filter(x=>x.id!==cleanBatch.id)].slice(0,MAX_BURST_BATCHES);
      result={batch:cleanBatch};
    }else if(a.op==='burstOp'){
      result=this.applyBurstOp(p,a);
    }else if(a.op==='recordRegionArchive'){
      const ar=a.archive;
      if(!ar||typeof ar.id!=='string'||!/^[a-f0-9-]{8,64}$/i.test(ar.id)||typeof ar.dirName!=='string'||!/^reg-archive-[a-f0-9-]{8,64}$/i.test(ar.dirName)||typeof ar.manifestSha256!=='string'||!/^[a-f0-9]{64}$/i.test(ar.manifestSha256)){
        throw Error('归档记录格式无效 / Invalid region archive record');
      }
      if(!Array.isArray(p.regionArchives))p.regionArchives=[];
      const rec={id:ar.id,dirName:ar.dirName,count:Number(ar.count)||0,maskCount:Number(ar.maskCount)||0,manifestSha256:String(ar.manifestSha256||''),created:Date.now()};
      p.regionArchives=[rec,...p.regionArchives.filter(x=>x.id!==rec.id)].slice(0,10);
      result={archive:rec};
    }else if(a.op==='rename'){
      const name=typeof a.name==='string'?a.name.trim().slice(0,80):'';
      if(!name)throw Error('请输入项目名称');
      p.name=name;
    }else if(a.op==='retryAll'){
      let count=0;
      for(const j of p.jobs){
        if(j.type==='photoshop'&&!this.photoshopAllowed)continue;
        if(j.status!=='failed'||p.jobs.some(k=>k.frame===j.frame&&k.type===j.type&&k.engine===j.engine&&pending(k)))continue;
        const f=p.items.find(i=>i.id===j.frame);
        if(!f||baseline(j)&&(this.recovering?.f===f||f.candidate)||(j.type==='scan'&&f.analysis)||(j.type==='version'&&f.versions[j.engine])||
            (j.type==='export'&&(hasOutput(f)||f.choice!==j.engine||f.mark!=='edit')))continue;
        j.status='queued';delete j.cpuSession;delete j.error;delete j.code;delete j.lastPhase;delete j.exitCode;delete j.exitSignal;count++;
      }
      if(!count)throw Error('没有可重试的失败任务');
    }else if(a.op==='clearJobs'){
      p.jobs=p.jobs.filter(j=>!['done','cancelled'].includes(j.status));
    }else if(a.op==='retry'){
      const j=get(p.jobs,a.job);
      if(j.type==='photoshop')this.requirePhotoshop();
      if(j.status!=='failed'||p.jobs.some(k=>k.frame===j.frame&&k.type===j.type&&k.engine===j.engine&&pending(k)))
        throw Error('此任务不可重试');
      const f=get(p.items,j.frame);
      if(baseline(j)&&(this.recovering?.f===f||f.candidate))throw Error('Review the DNG first');
      if((j.type==='scan'&&f.analysis)||(j.type==='version'&&f.versions[j.engine])||
          (j.type==='export'&&(hasOutput(f)||f.choice!==j.engine||f.mark!=='edit')))throw Error('任务已过期');
      j.status='queued';delete j.cpuSession;delete j.error;delete j.code;delete j.lastPhase;delete j.exitCode;delete j.exitSignal;
    }else if(a.op==='cancel'){
      const job=get(p.jobs,a.job);
      if(!['queued','blocked'].includes(job.status)||job.type==='scan')throw Error('不可取消');
      job.status='cancelled';
      if(baseline(job))for(const task of p.jobs){
        if(task.frame===job.frame&&downstream(task)&&pending(task))task.status='cancelled';
      }
    }else if(a.op==='selection'){
      const changes=this.matchSelection(p,a.rows);
      for(const [f,mark] of changes)f.mark=mark;
    }else if(a.op==='protect'){
      const f=get(p.items,a.frame);
      if(!engines.includes(a.base)||a.base==='original'||!f.versions[a.base]||!f.versions.original)
        throw Error('请先选择一张降噪版本 / Select a denoised version');
      const auto=a.mode==='subject';
      const adaptive=normalizeAdaptive(a);
      if(a.strength!==undefined&&![0,1,2].includes(a.strength))throw Error('Invalid sharpening level');
      const protection={base:a.base};
      if(adaptive)protection.adaptive=adaptive;
      if(a.mode==='frame')protection.mode='frame';
      const normalized=a.mode==='frame'?[]:normalizeRegions({center:a.center,radius:a.radius,regions:a.regions},{auto});
      // Keep the existing version key when Studio reopens a legacy single circle.
      if(normalized.length>1||normalized[0]?.op==='subtract'){
        protection.regions=normalized;
      }else if(normalized.length){
        Object.assign(protection,{center:[...normalized[0].center],radius:normalized[0].radius});
      }
      if(auto){
        if(!installed())throw Error('请先运行 npm run setup:subject / Run npm run setup:subject first');
        protection.mode='subject';
      }
      if(a.strength)protection.strength=a.strength;
      const engine='protect-'+createHash('sha256').update(JSON.stringify(protection)).digest('hex').slice(0,16);
      if(!f.versions[engine])this.enqueue(p,f,'version',engine,undefined,protection);
    }else if(a.op==='grade'||a.op==='gradeBatch'){
      const params=settings(a.params);
      const reqRegions=a.regions!=null?normalizeRegionList(a.regions):null;
      if(reqRegions?.length&&a.op==='gradeBatch')
        throw Error('多对象局部修图暂不支持跨帧批处理 / Multi-object regions are per-frame only');
      if(!Object.values(params).some(Boolean)&&!hasActiveRegionEdits(reqRegions)&&!hasActiveDetailEdits(reqRegions))
        throw Error('请先调整参数、选择预设或设置局部对象参数');
      const reqDetailEng=a.detailEngine===undefined?'auto':a.detailEngine;
      if(typeof reqDetailEng!=='string'||!['auto','chroma','local','drunet','scunet_onnx'].includes(reqDetailEng))
        throw Error('无效的局部降噪引擎 / Invalid local denoise engine');
      const reqDetailGenre=typeof a.detailGenre==='string'&&Object.hasOwn(genres,a.detailGenre)?a.detailGenre:null;
      const reqMask=a.mask!=null&&a.mask.scope!=='full'?a.mask:null;
      if(reqRegions?.length&&reqMask)
        throw Error('多对象局部修图不可与主体/背景单蒙版同时启用 / Cannot combine regions with single mask');
      if(reqMask!==null&&(!['subject','background'].includes(reqMask.scope)||
        typeof reqMask.version!=='string'||!reqMask.version))throw Error('无效的调色范围 / Invalid grade mask');
      if(reqMask){
        if(!hasTone(params))throw Error('分区调色请先调整光线或色彩参数');
      }
      const batch=a.op==='gradeBatch';
      const targets=batch?p.items.filter(f=>f.mark==='edit'):[get(p.items,a.frame)];
      if(!targets.length||targets.some(f=>!f.analysis))throw Error('没有可用选片');
      // A batch preserves each frame's chosen denoiser and replaces the color pass.
      const skipped=[];
      const jobs=targets.map(f=>{
        const base=batch?(f.versions[f.choice]?.qa.grade?.base??f.choice):a.base;
        const qa=typeof base==='string'&&Object.hasOwn(f.versions,base)?f.versions[base].qa:null;
        if(base!=='original'&&(!qa||(!engines.includes(base)&&!qa.psReturn&&!qa.protection)))
          throw Error('找不到调色底图');
        let mask;
        if(reqMask){
          const mv=Object.hasOwn(f.versions,reqMask.version)&&f.versions[reqMask.version];
          if(!mv?.qa?.subject||!mv.file||qa?.cropped||!existsSync(join(dirname(mv.file),'subject.png'))){
            if(!batch)throw Error('找不到匹配的主体蒙版 / Matching mask unavailable');
            skipped.push(f.id);
            return null;
          }
          mask={version:reqMask.version,scope:reqMask.scope};
        }
        // Keep legacy rotated files available without reusing their incorrect pixels.
        const detailMeta=reqRegions?.length&&hasActiveDetailEdits(reqRegions)
          ? {...(reqDetailEng!=='auto'&&{detailEngine:reqDetailEng}),...(reqDetailGenre&&{detailGenre:reqDetailGenre})}
          : {};
        const grade={base,params,...(mask&&{mask}),...(reqRegions?.length&&{regions:reqRegions}),...detailMeta,...(params.straighten&&{rotationVersion:2})};
        const engine='grade-'+createHash('sha256').update(JSON.stringify(grade)).digest('hex').slice(0,16);
        return {f,grade,engine};
      }).filter(Boolean);
      if(batch&&reqMask)result={skipped,matched:jobs.length};
      for(const {f,grade,engine} of jobs){
        if(!f.versions.original)this.enqueue(p,f,'version','original');
        if(!f.versions[engine])this.enqueue(p,f,'version',engine,grade);
      }
    }else if(a.op==='batch'||a.op==='trial'){
      const targets=a.op==='batch'?p.items.filter(f=>f.mark==='edit'):[get(p.items,a.frame)];
      if(!targets.length||targets.some(f=>!f.analysis))throw Error('没有可用选片');
      if(!Array.isArray(a.engines)||!a.engines.length||!a.engines.every(x=>engines.includes(x)))throw Error('请选择处理引擎');
      for(const f of targets){
        for(const e of new Set(['original',...a.engines]))if(!f.versions[e])this.enqueue(p,f,'version',e);
      }
    }else if(a.op==='export'){
      const selected=p.items.filter(f=>f.mark==='edit');
      if(!selected.length)throw Error('请先标记要修照片');
      for(const f of selected)if(!hasOutput(f)){
        if(!f.versions.original)this.enqueue(p,f,'version','original');
        this.enqueue(p,f,'export',f.choice);
      }
    }else if(a.op==='delivery'){
      const options=validateDelivery(a.options);
      if(options.watermark)this.watermarks.get(options.watermark.id);
      const snapshot=this.inventory(p);
      if(!snapshot.length||snapshot.some(row=>!row.ready||!row.sha256))
        throw Error('请先补齐导出 / Export all picks first');
      if(p.jobs.some(j=>j.type==='delivery'&&pending(j)))throw Error('交付任务进行中 / Delivery already queued');
      p.jobs.push({id:randomUUID(),type:'delivery',frame:snapshot[0].id,status:'queued',attempt:0,options,snapshot});
    }else if(a.op==='pack'){
      const rows=this.inventory(p);
      if(!rows.length||rows.some(r=>!r.ready))throw Error('请补齐导出后再汇总');
      this.enqueue(p,get(p.items,rows[0].id),'pack');
    }else if(a.op==='keepBest'){
      const members=p.items.filter(f=>f.analysis&&f.group===a.group);
      if(members.length<2)throw Error('该相似组不足两张照片');
      const best=members.find(f=>f.best)||members.reduce((x,y)=>(x.analysis.score??-1)>=(y.analysis.score??-1)?x:y);
      for(const f of members)f.mark=f===best?'edit':'skip';
    }else if(a.op==='mark'){
      const f=get(p.items,a.frame);
      if(!f.analysis)throw Error('请等待分析完成');
      if(['edit','skip','hold'].includes(a.mark))f.mark=a.mark;
      if(Number.isInteger(a.stars)&&a.stars>=0&&a.stars<=5)f.stars=a.stars;
      if(typeof a.choice==='string'&&Object.hasOwn(f.versions,a.choice))f.choice=a.choice;
    }else if(a.op==='restoreMarks'){
      if(!Array.isArray(a.rows)||!a.rows.length||a.rows.length>5000)throw Error('无效撤销记录');
      for(const row of a.rows){
        const f=get(p.items,row.frame);
        if(!f.analysis)throw Error('请等待分析完成');
        if(!['edit','skip','hold'].includes(row.mark)||!Number.isInteger(row.stars)||row.stars<0||row.stars>5)
          throw Error('无效选片状态');
      }
      for(const row of a.rows){
        const f=get(p.items,row.frame);
        f.mark=row.mark;
        f.stars=row.stars;
      }
    }else if(a.op==='photoshop'){
      this.requirePhotoshop();
      const f=get(p.items,a.frame);
      const version=typeof a.version==='string'?a.version:f.choice;
      if(!f.versions[version]?.file)throw Error('请先生成该 16 位版本');
      this.enqueue(p,f,'photoshop',version);
    }else throw Error('未知操作');
    this.save();
    return result;
  }
  stems(p){
    const key=name=>name.normalize('NFC').toLowerCase();
    const map=new Map();
    for(const f of p.items){
      const stem=key(parse(f.name).name);
      if(map.has(stem))throw Error('同主名冲突，请按机位分项目使用旧版选单');
      map.set(stem,f);
    }
    return map;
  }
  selection(p){
    this.stems(p);
    return p.items.map(f=>({stem:parse(f.name).name,status:{edit:'要修',hold:'待定',skip:'跳过'}[f.mark]}));
  }
  matchSelection(p,rows){
    if(!Array.isArray(rows)||!rows.length)throw Error('空选单');
    const map=this.stems(p);
    const result=new Map();
    for(const row of rows){
      if(!row||typeof row!=='object'||typeof row.stem!=='string'||!row.stem.trim())
        throw Error('选单有重名、缺图或状态无效，请核对来源');
      const f=map.get(row.stem.normalize('NFC').toLowerCase());
      const mark={要修:'edit',待定:'hold',跳过:'skip'}[row.status];
      if(!f||!f.analysis||result.has(f)||typeof mark!=='string')throw Error('选单有重名、缺图或状态无效，请核对来源');
      result.set(f,mark);
    }
    return result;
  }
  async step(){
    if(this.data.paused||this.busy)return false;
    const p=this.data.projects.find(x=>!this.cleaning.has(x)&&x.jobs.some(j=>j.status==='queued'));
    if(!p)return false;
    const j=p.jobs.find(x=>x.status==='queued');
    const f=get(p.items,j.frame);
    if(j.type==='export'&&(f.choice!==j.engine||f.mark!=='edit')){
      j.status='cancelled';this.save();return true;
    }
    if(downstream(j)&&!f.versions.original){
      j.status='blocked';this.save();return true;
    }
    this.busy=true;
    j.status='running';j.started=Date.now();j.attempt++;
    // Sample at dispatch. Automatic crash recovery owns its own provider policy.
    const recoveringCrash=j.attempt===2&&j.retryReason==='ONNX_CHILD_CRASH'&&j.retryPhase==='onnx_first_run_dml';
    if(this.onnxCpuSession&&!recoveringCrash&&isOnnxDenoiseBaseJob(j))j.cpuSession=true;
    else delete j.cpuSession;
    delete j.error;delete j.duration;delete j.code;delete j.lastPhase;delete j.exitCode;delete j.exitSignal;
    const dir=join(this.root,p.id,randomUUID());
    j.folder=dir;
    this.save();
    try{
      if(j.type==='delivery')await deliverBatch(this,p,j,dir);
      else if(j.type==='pack')await this.pack(p,j,dir);
      else if(j.type==='photoshop'){
        this.requirePhotoshop();
        await guard(f);
        const version=f.versions[j.engine],srcFile=version?.file;
        if(!srcFile)throw Error('找不到 16 位源版本');
        const base=version.qa?.grade?.base??j.engine;
        const before=await hash(srcFile);
        const maskVersionKey=!version.qa?.cropped
          ?(version.qa?.grade?.mask?.version
            ||(version.qa?.subject?j.engine:Object.keys(f.versions).findLast(k=>f.versions[k]?.qa?.subject&&f.versions[k]?.file)))
          :null;
        const maskFile=maskVersionKey&&f.versions[maskVersionKey]?.file
          ?join(dirname(f.versions[maskVersionKey].file),'subject.png'):undefined;
        const psOut=await handoffPhotoshop(srcFile,dir,{
          isDenoised:base!=='original',
          maskFile,
          provenance:{
            version:j.engine,
            base,
            sourceSha256:before,
            cropped:Boolean(version.qa?.cropped),
            grade:version.qa?.grade?.params
          }
        },this.psRunner);
        let returned;
        if(psOut.tiff){
          const source=version.qa;
          const details={
            psReturn:{
              base:j.engine,
              sourceSha256:before,
              ...(psOut.hasSubjectMask&&{hasSubjectMask:true,maskSha256:psOut.provenance?.maskSha256})
            },
            denoise:source.denoise
          };
          const candidate=await reviewVersion(f,dir,psOut.tiff,details,
            (source.warnings??[]).filter(w=>w.includes('Subject protection')));
          await guard(f);
          if(await hash(srcFile)!==before)throw Error('Photoshop 输入版本已变更 / Source version changed');
          returned='ps-'+j.id;
          f.versions[returned]=candidate;
        }
        f.photoshop={...psOut,version:j.engine,returned,time:Date.now()};
      }
      else {
        const result=await this.run(f,j,dir,this.engineToggles());
        if(j.type==='scan'){Object.assign(f,result);group(p.items);}
        if(j.type==='version'){
          if(result.recovery){f.recovery=result.recovery;delete result.recovery;}
          f.versions[j.engine]=result;
        }
        if(baseline(j))resumeFrame(p,f);
        if(j.type==='export')f.delivery={...result,time:statSync(result.file).mtimeMs};
      }
      j.status='done';
    }catch(e){
      if(typeof e.code==='string')j.code=e.code;
      j.error=String(e.message).replaceAll(f.source,()=>f.name).slice(0,350);
      const diag=getOnnxExitDiag(e);
      if(diag?.phase)j.lastPhase=diag.phase;
      if(typeof diag?.exitCode==='number'&&diag.exitCode!==0)j.exitCode=diag.exitCode;
      if(diag?.signal)j.exitSignal=diag.signal;
      // Reuse the queue's single retry and new UUID folder. processFrame
      // verifies the source again before creating that folder.
      const retryInference=await canRetryOnnxCrash(e,j,dir,this.runtime);
      if(retryInference){
        j.retryReason='ONNX_CHILD_CRASH';
        if(typeof e.code==='string')j.retryCode=e.code;
        if(diag?.phase)j.retryPhase=diag.phase;
        if(typeof diag?.exitCode==='number'&&diag.exitCode!==0)j.retryExitCode=diag.exitCode;
        if(diag?.signal)j.retrySignal=diag.signal;
        console.warn('[inference] '+j.engine+' child crashed before output, retrying once'+(diag?.phase?' phase='+diag.phase:'')+(typeof diag?.exitCode==='number'&&diag.exitCode!==0?' code='+diag.exitCode:''));
      }
      const retryable=retryInference||(['EBUSY','EMFILE','ENFILE'].includes(e.code)&&j.attempt===1&&!['pack','delivery','photoshop'].includes(j.type));
      j.status=retryable?'queued':'failed';
      if(!retryable&&baseline(j))for(const task of p.jobs){
        if(task.frame===f.id&&downstream(task)&&task.status==='queued')task.status='blocked';
      }
      if(retryable)await new Promise(r=>setTimeout(r,400));
    }
    finally{j.duration=Date.now()-j.started;this.busy=false;this.save();}
    return true;
  }
  async drain(){
    while(await this.step())await new Promise(resolve=>setImmediate(resolve));
  }
  async pack(p,j,dir){
    const rows=this.inventory(p);
    if(!rows.length||rows.some(r=>!r.ready))throw Error('交付不齐，请先补导缺少的照片');
    await mkdir(dir);
    for(const row of rows){
      const f=get(p.items,row.id);
      const file=join(dir,row.filename);
      await copyFile(f.delivery.file,file,1);
      if(await hash(file)!==row.sha256){
        f.delivery.time=-1;throw Error('文件校验失败，请重新导出 '+row.name);
      }
    }
    if(JSON.stringify(rows)!==JSON.stringify(this.inventory(p)))throw Error('选片或版本有变，请重新汇总');
    await writeFile(join(dir,'manifest.json'),JSON.stringify(rows,null,2),{flag:'wx'});
    p.batches.unshift({dir,count:rows.length,created:Date.now()});
  }
  inventory(p){
    return p.items.filter(f=>f.mark==='edit').map(f=>{
      const ready=hasOutput(f);
      return {id:f.id,name:f.name,filename:filename(f),engine:f.choice,ready,recovery:f.recovery?.method,grade:f.versions[f.choice]?.qa.grade,
        ...(ready&&{sha256:f.delivery.sha256,sourceSha256:f.delivery.sourceSha256,width:f.delivery.width,height:f.delivery.height})};
    });
  }
  cacheStats(p){
    return projectCacheStats(this.root,p);
  }
  async clearCache(p){
    this.assertEditable(p);
    this.cleaning.add(p);
    try{
      return await clearUnusedCache(this.root,p,this.recovering?.p===p);
    }finally{
      this.cleaning.delete(p);
      this.save();
    }
  }
  applyBurstFrameEntry(p,batch,entry,binding,bindingError=null){
    if(!canApplyFrameAuto(entry))return {skipped:true};
    const f=p.items.find(x=>x.id===Number(entry.frameId));
    if(!f||!f.analysis)return {failed:true,error:'找不到目标照片 / Target frame missing'};
    // Respect manual skip marks — never hijack photographer culling decisions.
    if(f.mark==='skip'){
      entry.userSkipped=true;
      return {skipped:true};
    }
    if(bindingError||!binding?.baseSha256){
      entry.failed=true;
      entry.error=String(bindingError||'底图绑定校验失败，已跳过该帧 / Base binding verification failed').slice(0,200);
      return {failed:true,error:entry.error};
    }
    if(entry.userCorrected){
      return {skipped:true};
    }
    const base=(f.versions[f.choice]?.qa?.grade?.base??f.choice)||'original';
    const baseVer=Object.hasOwn(f.versions,base)?f.versions[base]:f.versions.original;
    if(!baseVer?.file)return {failed:true,error:'找不到已显影底图 / Missing developed base version'};
    if(binding.baseVersion!==base){
      entry.failed=true;
      entry.error='底图版本在执行期间已切换，请重新生成方案 / Base version changed during apply';
      return {failed:true,error:entry.error};
    }
    if(!entry.sourceSha256||!/^[a-f0-9]{64}$/i.test(entry.sourceSha256)){
      entry.failed=true;
      entry.error='缺少已显影底图指纹，请先显影并重新生成方案 / Missing planned developed-base fingerprint';
      return {failed:true,error:entry.error};
    }
    // Idempotency: if this exact grade version already exists or is pending, do not duplicate!
    const normRegs=normalizeRegionList(entry.objects||[]);
    if(!normRegs.length)return {skipped:true};
    const detailMeta=hasActiveDetailEdits(normRegs)?{detailGenre:Object.hasOwn(genres,p.genre)?p.genre:'general'}:{};
    const grade={base,params:settings({}),regions:normRegs,...detailMeta};
    const engine='grade-'+createHash('sha256').update(JSON.stringify(grade)).digest('hex').slice(0,16);
    if(entry.applied&&entry.appliedGradeEngine===engine&&(f.versions[engine]||p.jobs.some(j=>j.frame===f.id&&j.engine===engine&&pending(j)))){
      return {deduped:true};
    }
    try{
      if(binding.baseSha256!==entry.sourceSha256){
        throw Error('底图已变化，拒绝套用旧定位结果 / Base fingerprint changed');
      }
      const curRev=Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0;
      if(!entry.touchedByBatch&&entry.planDraftRev!==undefined&&curRev!==entry.planDraftRev){
        throw Error('目标照片草稿已手工修改，已跳过自动覆盖 / Draft edited since planning');
      }
      const nextDraft=nextRegionDraft(f.regions,{op:'saveRegions',objects:normRegs,binding});
      if(!entry.touchedByBatch){
        entry.previousDraft=f.regions?structuredClone(f.regions):null;
        entry.draftRevBefore=curRev;
        entry.touchedByBatch=true;
      }
      f.regions=nextDraft;
      entry.draftRevAfter=nextDraft.draftRev;
      entry.appliedGradeEngine=engine;
      entry.applied=true;
      entry.failed=false;
      delete entry.error;
      const beforeIds=new Set(p.jobs.map(j=>j.id));
      if(!f.versions.original)this.enqueue(p,f,'version','original');
      if(!f.versions[engine])this.enqueue(p,f,'version',engine,grade);
      const newIds=p.jobs.filter(j=>!beforeIds.has(j.id)).map(j=>j.id);
      if(newIds.length)entry.createdJobIds=[...(entry.createdJobIds||[]),...newIds];
      return {applied:true,engine};
    }catch(err){
      entry.failed=true;
      entry.error=String(err?.message||'Burst apply failed').slice(0,200);
      return {failed:true,error:entry.error};
    }
  }
  applyBurstOp(p,a){
    const sub=a.burstOp;
    const batches=Array.isArray(p.burstBatches)?p.burstBatches:[];
    const batch=batches.find(b=>b.id===a.batchId);
    if(!batch)throw Error('找不到连拍复用批次 / Burst batch not found');
    const bindings=a.bindingsByFrame&&typeof a.bindingsByFrame==='object'?a.bindingsByFrame:{};
    const bindingErrors=a.bindingErrorsByFrame&&typeof a.bindingErrorsByFrame==='object'?a.bindingErrorsByFrame:{};
    let appliedCount=0, skippedCount=0, failedCount=0, conflictCount=0, restoredCount=0, cancelledJobs=0;
    if(sub==='pilot'){
      const repIds=(batch.representativeFrameIds||[]).slice(0,3).map(Number);
      if(!repIds.length)throw Error('没有可试跑的代表帧 / No representative frames');
      batch.pilotFrameIds=repIds;
      for(const fid of repIds){
        const entry=batch.frames.find(x=>Number(x.frameId)===fid);
        if(!entry)continue;
        if(entry.applied){skippedCount++;continue;}
        const r=this.applyBurstFrameEntry(p,batch,entry,bindings[fid]||null,bindingErrors[fid]||null);
        if(r.applied)appliedCount++;
        else if(r.failed)failedCount++;
        else skippedCount++;
      }
    }else if(sub==='confirmPilot'){
      if(!Array.isArray(batch.pilotFrameIds)||!batch.pilotFrameIds.length){
        throw Error('请先试跑 3 张代表图 / Run the 3-frame pilot first');
      }
      const hasPilotSuccess=batch.pilotFrameIds.some(fid=>
        batch.frames.some(fr=>Number(fr.frameId)===Number(fid)&&(fr.applied||fr.corrected))
      );
      if(!hasPilotSuccess){
        throw Error('代表图均未成功套用，请先修复或换选样片 / No pilot frame succeeded');
      }
      batch.pilotConfirmed=true;
    }else if(sub==='remaining'){
      if(batch.pilotConfirmed!==true){
        throw Error('请先确认代表图试跑结果 / Confirm pilot frames before applying remaining');
      }
      for(const entry of batch.frames){
        if(entry.applied||entry.userSkipped||!canApplyFrameAuto(entry)){
          if(!entry.applied)skippedCount++;
          continue;
        }
        const r=this.applyBurstFrameEntry(p,batch,entry,bindings[entry.frameId]||null,bindingErrors[entry.frameId]||null);
        if(r.applied)appliedCount++;
        else if(r.failed)failedCount++;
        else skippedCount++;
      }
    }else if(sub==='retryFailed'){
      for(const entry of batch.frames){
        if(!entry.failed)continue;
        if(!canApplyFrameAuto(entry)){skippedCount++;continue;}
        const r=this.applyBurstFrameEntry(p,batch,entry,bindings[entry.frameId]||null,bindingErrors[entry.frameId]||null);
        if(r.applied)appliedCount++;
        else if(r.failed)failedCount++;
        else skippedCount++;
      }
    }else if(sub==='skipFrame'){
      const entry=batch.frames.find(x=>Number(x.frameId)===Number(a.frameId));
      if(!entry)throw Error('批次中未找到该照片 / Frame not in batch');
      entry.userSkipped=Boolean(a.skip);
    }else if(sub==='correctFrame'){
      const entry=batch.frames.find(x=>Number(x.frameId)===Number(a.frameId));
      if(!entry)throw Error('批次中未找到该照片 / Frame not in batch');
      const norm=normalizeRegionList(a.objects||[]);
      entry.objects=norm;
      entry.corrected=true;
      entry.applied=false;
      delete entry.appliedGradeEngine;
      entry.failed=false;
      entry.maskSource='manual';
      delete entry.error;
      entry.previewPolygons=norm.map(o=>({id:o.id,name:o.name,locked:isLockedObject(o),polygons:o.polygons||[]}));
    }else if(sub==='rollback'){
      for(const entry of batch.frames){
        const owned=new Set(Array.isArray(entry.createdJobIds)?entry.createdJobIds:[]);
        if(owned.size){
          for(const j of p.jobs){
            if(owned.has(j.id)&&['queued','blocked'].includes(j.status)){
              j.status='cancelled';
              cancelledJobs++;
            }
          }
        }
        if(entry.touchedByBatch){
          const f=p.items.find(x=>x.id===Number(entry.frameId));
          if(f){
            if(Number.isInteger(entry.draftRevAfter)&&f.regions?.draftRev===entry.draftRevAfter){
              if(entry.previousDraft)f.regions=structuredClone(entry.previousDraft);
              else delete f.regions;
              restoredCount++;
            }else if(entry.applied){
              conflictCount++;
            }
          }
        }
        entry.applied=false;
        entry.touchedByBatch=false;
        delete entry.appliedGradeEngine;
        delete entry.createdJobIds;
        delete entry.draftRevBefore;
        delete entry.draftRevAfter;
        delete entry.previousDraft;
      }
      batch.pilotConfirmed=false;
      batch.pilotFrameIds=[];
      batch.rolledBack=true;
    }else{
      throw Error('未知的连拍复用操作 / Unknown burst operation');
    }
    batch.summary=computeBurstSummary(batch);
    return {batch,appliedCount,skippedCount,failedCount,conflictCount,restoredCount,cancelledJobs};
  }
  view(p){
    const projects=this.data.projects.map(x=>{
      const meta=normalizeProjectMeta(x.meta);
      return {id:x.id,name:x.name,count:x.items.length,genre:x.genre??'general',meta};
    });
    const {paused,rev}=this.data;
    if(!p)return {projects,paused,rev};
    const items=p.items.map(f=>{
      const {source,delivery,thumb,preview,versions,analysis,candidate,recovery,photoshop,preference,...rest}=f;
      if(f.regions?.schema!=null&&!isSupportedRegionSchema(f.regions.schema)){
        rest.regions={unsupportedSchema:true,schema:f.regions.schema,objects:[]};
      }
      if(preference)rest.preferenceGenre=preference.genre;
      const a=analysis&&{...analysis,signature:undefined};
      return {...rest,raw:isRaw(source),analysis:a,candidate:candidate?.info,recovery:recovery?.method,
        photoshop:photoshop?{version:photoshop.version,returned:photoshop.returned,time:photoshop.time}:null,
        versions:Object.fromEntries(Object.entries(versions).map(([id,v])=>[id,v.qa]))};
    });
    const bases=new Map();
    for(const j of p.jobs)if(baseline(j))bases.set(j.frame,j.id);
    const jobs=p.jobs.map(({folder,snapshot,...j})=>{
      const frame=j.error&&p.items[j.frame-1];
      if(frame?.source)j.error=j.error.replaceAll(frame.source,()=>frame.name);
      if(frame&&eligible(frame,j)&&bases.get(frame.id)===j.id)j.canRecover=true;
      return j;
    });
    const burstBatches=(p.burstBatches||[]).map(b=>({
      ...b,
      frames:(b.frames||[]).map(({previousDraft,...fr})=>fr)
    }));
    const regionArchives=(p.regionArchives||[]).map(({dirName,...ar})=>ar);
    return {projects,paused,rev,items,jobs,id:p.id,genre:p.genre??'general',name:p.name,meta:normalizeProjectMeta(p.meta),batches:p.batches,sidecars:p.sidecars??[],archives:p.archives??[],regionArchives,regionTemplates:p.regionTemplates??[],burstBatches,lastWorkflow:p.lastWorkflow??null,anomalies:detectAnomalies(p),inventory:this.inventory(p),cache:this.cacheStats(p)};
  }
}
