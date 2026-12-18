import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { serve } from '../studio/server.js';
import { callStudio, matchToken } from '../studio/bridge.js';
import { servers } from '../agent/clients.js';
import { capabilities, runEngine } from '../studio/engines.js';
import { genres, reviewQa } from '../studio/ui/genres.js';
import { dict } from '../studio/ui/i18n.js';
import { dng } from './fixtures/dng.js';

test('Subject thresholds distinguish a weak aircraft edge from acceptable noise; missing is not zero',async()=>{
  const sample={delta:3,retained:86,shadow:{chroma:1.4}};
  const base={shadow:{chroma:0.4}};
  assert.deepEqual(reviewQa('airshow',sample,base).flags,['soft']);
  assert.deepEqual(reviewQa('general',sample,base).flags,[]);
  assert.deepEqual(reviewQa('night',{...sample,current:sample.shadow,base:base.shadow}).flags,['luma','chroma']);
  assert.deepEqual(reviewQa('portrait',{delta:0,retained:0},base).flags,['soft']);
  assert.deepEqual(reviewQa('general',{}).unavailable,['luma','edge','chroma']);
  assert.throws(()=>reviewQa('unknown',sample,base));
  for(const key of Object.keys(genres)){
    for(const lang of ['zh','en'])assert.ok(dict[lang]['genre_'+key]);
    if(key!=='general')await readFile(new URL('../.agents/skills/shibaraw-'+key+'/SKILL.md',import.meta.url));
  }
});
test('Adapters report local availability and block unregistered engines',async()=>{
  const caps=capabilities(null,'');
  assert.deepEqual(caps.filter(c=>c.available).map(c=>c.id),['local','refine','median']);
  assert.equal(capabilities([]).find(c=>c.id==='scunet').available,false);
  assert.equal(capabilities(['ai_denoise_models_win']).find(c=>c.id==='scunet').available,true);
  await assert.rejects(runEngine('overcast','unused','unused'),/Unknown engine/);
});
test('Studio bridge requires opt-in, a current token and a picked frame at the expected revision',{timeout:20000},async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'shiba-bridge-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const post=(url,token,body)=>fetch(url+'/agent',{method:'POST',
    headers:{origin:url,'X-Studio':'local','X-Studio-Session':token},body:JSON.stringify(body)});
  const off=await serve(root,{port:0});
  assert.equal((await post(off.url,'fake',{})).status,400);
  off.server.close();
  const {book,server,url}=await serve(root,{port:0,agent:true});
  const client=new Client({name:'bridge-check',version:'1'});
  try{
    const {token}=JSON.parse(await readFile(join(root,'agent-session.json'),'utf8'));
    assert.equal((await post(url,'wrong',{op:'projects',args:{}})).status,400);
    assert.equal((await post(url,token,{op:'deleteProject',args:{}})).status,400);
    assert.equal((await post(url,token,{op:'projects',args:{path:'untrusted'}})).status,400);
    const p=book.create('Demo');
    const path=join(root,'sample.dng');
    await writeFile(path,dng());
    book.add(p,[{name:'sample.dng',file:path}]);
    await book.drain();
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[join(import.meta.dirname,'..','agent','server.js')],
      env:{RETOUCH_ROOT:root,RETOUCH_STUDIO:'1',RETOUCH_STUDIO_DIR:root}
    }));
    const call=async(op,args={})=>{
      const response=await client.callTool({name:'studio_'+op,arguments:args});
      const text=response.content[0].text;
      if(response.isError)throw Error(text);
      assert.ok(!text.includes(token)&&!text.includes(JSON.stringify(root).slice(1,-1)));
      return JSON.parse(text);
    };
    const {projects,revision}=await call('projects');
    const project=projects[0].id, frame=1, trial={project,frame,engine:'local',expectedRevision:revision};
    assert.equal(project,p.id);
    assert.equal((await call('selection',{project})).total,0);
    await assert.rejects(call('trial',trial),/pick/);
    book.action(p,{op:'mark',frame,mark:'edit'});
    book.action(p,{op:'genre',genre:'airshow'});
    await assert.rejects(call('trial',trial),/Refresh selection/);
    await assert.rejects(call('trial',{...trial,engine:'guided'}));
    const current=await call('selection',{project});
    assert.equal(current.items[0].name,'sample.dng');
    await call('trial',{...trial,expectedRevision:current.revision});
    while(book.busy||p.jobs.some(j=>j.status==='queued'))await new Promise(r=>setTimeout(r,20));
    const qa=await call('qa',{project,frame,version:'local'});
    assert.equal(qa.status,'ready');
    assert.equal(qa.review.genre,'airshow');
    assert.equal(qa.width,240);
    assert.equal(p.items[0].choice,'original');
    assert.equal(p.items[0].delivery,undefined);
    assert.deepEqual(await readFile(path),dng());
    // Failed version job surfaces a path-redacted error via studio_qa.
    p.jobs.push({id:'fail-1',type:'version',engine:'median',frame,status:'failed',attempt:1,error:'Decode failed at '+path+' private folders/secret-name'});
    const failedQa=await call('qa',{project,frame,version:'median'});
    assert.equal(failedQa.status,'failed');
    assert.match(failedQa.error,/Studio queue/);
    assert.ok(!failedQa.error.includes(root)&&!failedQa.error.includes('secret-name'));
  } finally{
    await client.close();
    await new Promise(resolve=>server.close(resolve));
  }
});

test('Bridge clears stale sessions when disabled, handles offline Studio and forwards RETOUCH_STUDIO_DIR',async t=>{
  assert.equal(matchToken('abc','abc'),true);
  assert.equal(matchToken('abc','abcd'),false);
  assert.equal(matchToken(undefined,'abc'),false);

  const root=await realpath(await mkdtemp(join(tmpdir(),'shiba-stale-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const sessionFile=join(root,'agent-session.json');
  await writeFile(sessionFile,JSON.stringify({port:1,token:'11111111-1111-4111-8111-111111111111'}));
  await assert.rejects(callStudio(root,'projects',{}),/Unable to reach ShibaRAW Studio/);

  const plain=await serve(root,{port:0,agent:false});
  plain.server.close();
  await assert.rejects(readFile(sessionFile,'utf8'));

  const prev={s:process.env.RETOUCH_STUDIO,d:process.env.RETOUCH_STUDIO_DIR};
  try{
    process.env.RETOUCH_STUDIO='1';
    process.env.RETOUCH_STUDIO_DIR=root;
    const cfg=await servers(root);
    assert.equal(cfg.raw_retouch.env.RETOUCH_STUDIO,'1');
    assert.equal(cfg.raw_retouch.env.RETOUCH_STUDIO_DIR,root);
  }finally{
    if(prev.s===undefined)delete process.env.RETOUCH_STUDIO; else process.env.RETOUCH_STUDIO=prev.s;
    if(prev.d===undefined)delete process.env.RETOUCH_STUDIO_DIR; else process.env.RETOUCH_STUDIO_DIR=prev.d;
  }
});

test('Both Studio guides match the thresholds used by the UI and MCP',async()=>{
  for(const file of ['studio.md','studio.en.md']){
    const guide=await readFile(new URL('../docs/'+file,import.meta.url),'utf8');
    for(const [key,{maxDelta,minEdge,maxEdge,maxChromaDelta}] of Object.entries(genres)){
      if(key==='general')continue;
      const row=guide.split('\n').find(line=>line.includes('/shibaraw-'+key+'/SKILL.md'));
      assert.ok(row?.includes(`| \`${key}\` | ${maxDelta} | ${minEdge}-${maxEdge}% | ${maxChromaDelta} |`),file+' '+key);
    }
  }
});
