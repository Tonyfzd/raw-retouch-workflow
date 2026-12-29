import { z } from 'zod';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readFile, writeFile, unlink, rename } from 'node:fs/promises';
import { reviewQa } from './ui/genres.js';
import { engines, localTrials } from './engines.js';
import { planLightroomSync } from './sidecar.js';

const page={offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(30)};
const project=z.uuid(), frame=z.number().int().positive();
const escapeRegex=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const qaVersion=new RegExp(`^(?:${engines.map(escapeRegex).join('|')}|(?:grade|protect)-[0-9a-f]{16}|ps-[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$`);
export const operations={
  projects:z.strictObject(page),
  selection:z.strictObject({project,...page,mark:z.enum(['edit','hold','skip','all']).default('edit')}),
  qa:z.strictObject({project,frame,version:z.string().regex(qaVersion).optional()}),
  trial:z.strictObject({project,frame,engine:z.enum(localTrials),expectedRevision:z.number().int().nonnegative()}),
  sidecar_plan:z.strictObject({
    project,
    ...page,
    mark:z.enum(['edit','all']).default('edit'),
    includeLabel:z.boolean().default(false),
    mergeExisting:z.boolean().default(true)
  })
};
const filename='agent-session.json';
const session=z.strictObject({port:z.number().int().min(1).max(65535),token:z.uuid()});
// Encoder diagnostics can contain paths with spaces, UNC shares or model output.
// Keep them local and expose only a fixed diagnostic through MCP.
const publicFailure='Processing failed. Check the local Studio queue for details.';
export function matchToken(provided,expected){
  if(typeof provided!=='string'||typeof expected!=='string')return false;
  const a=Buffer.from(provided), b=Buffer.from(expected);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export async function clearBridge(root){
  await unlink(join(root,filename)).catch(e=>{if(e.code!=='ENOENT')throw e;});
}
export async function startBridge(server,root){
  const token=randomUUID(), file=join(root,filename);
  const temp=join(root,randomUUID()+'.tmp');
  await writeFile(temp,JSON.stringify({port:server.address().port,token}),{mode:0o600,flag:'wx'});
  await rename(temp,file);
  server.once('close',async()=>{
    try{if(JSON.parse(await readFile(file,'utf8')).token===token)await unlink(file);}
    catch{/* A stale token cannot authorize a later instance. */}
  });
  return token;
}
export function handleStudio(book,body){
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Invalid Studio request');
  const {op,args={}}=body;
  if(typeof op!=='string'||!Object.hasOwn(operations,op))throw Error('Unknown Studio operation');
  const a=operations[op].parse(args);
  const slice=list=>list.slice(a.offset,a.offset+a.limit);
  const revision=book.data.rev;
  if(op==='projects'){
    const projects=book.data.projects;
    return {revision,total:projects.length,projects:slice(projects).map(({id,name,items,genre})=>
      ({id,name,count:items.length,genre:genre??'general'}))};
  }
  const p=book.project(a.project);
  if(op==='selection'){
    const matches=p.items.filter(f=>a.mark==='all'||f.mark===a.mark);
    return {revision,genre:p.genre??'general',total:matches.length,items:slice(matches).map(f=>({
      frame:f.id,name:f.name,mark:f.mark,stars:f.stars,score:f.analysis?.score??null,
      choice:f.choice,recovery:f.recovery?.method,versions:Object.keys(f.versions)
    }))};
  }
  if(op==='sidecar_plan'){
    return planLightroomSync(p,{mark:a.mark,includeLabel:a.includeLabel,mergeExisting:a.mergeExisting}).then(plan=>({
      revision,
      projectId:plan.projectId,
      genre:plan.genre,
      mark:plan.mark,
      includeLabel:plan.includeLabel,
      mergeExisting:plan.mergeExisting,
      total:plan.total,
      withGrade:plan.withGrade,
      withRating:plan.withRating,
      existingCount:plan.existingCount,
      conflictCount:plan.conflictCount,
      warningCount:plan.warningCount,
      blocked:plan.blocked,
      items:slice(plan.items).map(item=>({
        ...item,
        conflicts:(item.conflicts||[]).map(c=>({
          ...c,
          existing:typeof c.existing==='string'&&c.existing.length>120?c.existing.slice(0,117)+'...':c.existing
        }))
      }))
    }));
  }
  const f=p.items.find(i=>i.id===a.frame);
  if(!f)throw Error('Frame not found');
  if(op==='trial'){
    if(f.mark!=='edit')throw Error('Mark this photo as a pick in Studio first');
    if(revision!==a.expectedRevision)throw Error('Studio changed. Refresh selection before retrying.');
    if(!f.versions[a.engine])book.action(p,{op:'trial',frame:f.id,engines:[a.engine]});
    void book.drain();
    return {revision:book.data.rev,frame:f.id,engine:a.engine,ready:!!f.versions[a.engine],paused:book.data.paused};
  }
  const key=a.version??f.choice;
  const qa=Object.hasOwn(f.versions,key)?f.versions[key].qa:null;
  if(!qa){
    const job=p.jobs.findLast(j=>j.type==='version'&&j.frame===f.id&&j.engine===key);
    return {revision,version:key,status:job?.status??'missing',
      ...(job?.status==='failed'&&job.error?{error:publicFailure}:{}),
      ...(job?.status==='failed'&&job.code==='RAW_DECODE'?{code:'RAW_DECODE'}:{}),
      ...(job?.status==='blocked'?{code:'BASE_REQUIRED'}:{})};
  }
  const metrics=s=>s&&({mean:s.mean,noise:s.noise,chroma:s.chroma,bright:s.bright});
  return {revision,version:key,status:'ready',recovery:f.recovery?.method,width:qa.width,height:qa.height,
    ...(qa.cropped?{cropped:true,flatSample:null}:{flatSample:!!f.analysis?.flat}),
    shadow:metrics(qa.shadow),delta:qa.delta,retained:qa.retained,
    review:reviewQa(p.genre??'general',qa,f.versions.original?.qa)};
}
export async function callStudio(root,op,args){
  let info;
  try{info=session.parse(JSON.parse(await readFile(join(root,filename),'utf8')));}
  catch{throw Error('Start ShibaRAW Studio with --agent in this installation');}
  const origin='http://127.0.0.1:'+info.port;
  let response,data;
  const timeoutMs=op==='sidecar_plan'?30_000:7_000;
  try{
    response=await fetch(origin+'/agent',{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),
      headers:{origin,'X-Studio':'local','X-Studio-Session':info.token,'Content-Type':'application/json'},
      body:JSON.stringify({op,args:args??{}})});
    data=await response.json();
  }catch(err){
    if(err?.name==='TimeoutError'||err?.name==='AbortError'){
      throw Error(`ShibaRAW Studio request timed out after ${Math.round(timeoutMs/1000)}s.`);
    }
    throw Error('Unable to reach ShibaRAW Studio. Start it with --agent and retry.');
  }
  if(!response.ok)throw Error(data.error||'Studio request failed');
  return data;
}
