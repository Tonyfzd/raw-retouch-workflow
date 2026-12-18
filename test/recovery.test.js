import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, appendFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Book } from '../studio/book.js';
import { processFrame } from '../studio/process.js';
import { sameFrame, eligible } from '../studio/recovery.js';
import { handleStudio } from '../studio/bridge.js';
import { serve } from '../studio/server.js';
import { recoveryDialog } from '../studio/ui/recovery.js';
import { dng } from './fixtures/dng.js';

const timestamp='2025:05:10 10:02:03';
async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'studio dng-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  // Simulate a camera with a readable preview but an unsupported full decode.
  const file=join(root,'burst.nef'), side=join(root,'burst.xmp');
  const raw=Buffer.concat([dng({timestamp}),Buffer.from('test-source')]);
  await writeFile(file,raw);
  await writeFile(side,'original settings');
  const b=new Book(root,async(f,j,dir)=>{
    if(f.id===1&&j.engine==='original'&&j.type==='version')
      throw Object.assign(Error('Unsupported compression'),{code:'RAW_DECODE'});
    return processFrame(f,j,dir);
  });
  const p=b.create('Flight');
  await writeFile(join(root,'other.dng'),dng());
  b.add(p,[{file,name:'burst.nef'},{file:join(root,'other.dng'),name:'other.dng'}]);
  await b.drain();
  for(const f of p.items)b.action(p,{op:'mark',frame:f.id,mark:'edit'});
  b.action(p,{op:'batch',engines:['local']});
  b.action(p,{op:'export'});
  await b.drain();
  const job=p.jobs.find(j=>j.frame===1&&j.engine==='original');
  const blocked=p.jobs.filter(j=>j.status==='blocked');
  assert.equal(blocked.length,2);
  assert.ok(blocked.every(j=>j.frame===1&&j.attempt===0));
  assert.ok(p.items[1].delivery);
  assert.ok(b.view(p).jobs.find(j=>j.id===job.id).canRecover);
  return {root,b,p,raw,file,side,job,blocked};
}

test('Recovery validates metadata, requires review, survives restart and keeps files private',async t=>{
  const {root,p,raw,file,side,job}=await fixture(t);
  const {url,server,book}=await serve(root,{port:0});
  t.after(()=>server.listening?new Promise(resolve=>server.close(resolve)):undefined);
  const project=book.project(p.id),f=project.items[0];
  const endpoint=url+'/recover?id='+p.id+'&job='+job.id;
  const post=(op,body='',id='')=>fetch(endpoint+'&op='+op+'&candidate='+id,{
    method:'POST',headers:{origin:url,'x-studio':'local'},body});
  assert.equal((await fetch(endpoint+'&op=manual',{method:'POST',body:'invalid'})).status,400);
  assert.equal((await post('manual',Buffer.from('not a DNG'))).status,400);
  assert.equal((await post('manual',raw)).status,400);
  assert.equal((await post('manual',dng())).status,400);
  assert.equal((await post('manual',dng({timestamp:'2025:05:10 10:02:04'}))).status,400);
  const dims=f.sensor;
  f.sensor={width:480,height:320};
  assert.equal((await post('manual',dng({timestamp}))).status,400);
  f.sensor=dims;
  assert.equal((await post('manual',dng({timestamp}))).status,200);
  const c=f.candidate.info;
  assert.equal(c.method,'manual');
  assert.ok(!f.versions.original);
  const state=JSON.stringify(book.view(project));
  assert.ok(!state.includes('input.dng')&&!state.includes(f.candidate.sha));
  assert.equal((await fetch(url+'/photo?id='+p.id+'&f=1&type=candidate&v='+c.id)).status,200);
  assert.equal((await post('accept','','wrong')).status,400);
  assert.throws(()=>book.action(project,{op:'retry',job:job.id}),/Review/);
  await appendFile(f.candidate.version.file,'modified');
  assert.equal((await post('accept','',c.id)).status,400);
  assert.equal((await post('reject','',c.id)).status,200);
  assert.equal(f.candidate,undefined);
  assert.equal((await post('manual',dng({timestamp}))).status,200);
  const candidate=f.candidate.info.id;
  await appendFile(side,' changed');
  assert.equal((await post('accept','',candidate)).status,400);
  assert.ok(!f.versions.original);
  await writeFile(side,'original settings');
  await new Promise(resolve=>server.close(resolve));
  const next=new Book(root), restored=next.project(p.id);
  const qa=version=>handleStudio(next,{op:'qa',args:{project:p.id,frame:1,version}});
  assert.equal(qa('local').code,'BASE_REQUIRED');
  assert.equal(qa('original').code,'RAW_DECODE');
  next.action(restored,{op:'pause'});
  await next.recover(restored,job.id,'accept',candidate);
  await next.drain();
  assert.equal(qa('local').status,'queued');
  assert.equal(qa('original').recovery,'manual');
  next.action(restored,{op:'resume'});
  await next.drain();
  assert.equal(qa('local').status,'ready');
  assert.equal(qa('original').width,240);
  assert.ok(next.inventory(restored).every(r=>r.ready));
  assert.equal(next.inventory(restored)[0].recovery,'manual');
  assert.deepEqual(await readFile(file),raw);
  assert.equal(await readFile(side,'utf8'),'original settings');
});

test('Blocked work respects a changed pick, cancellation and native retry',async t=>{
  const {b,p,job,blocked}=await fixture(t);
  b.action(p,{op:'mark',frame:1,mark:'skip'});
  b.action(p,{op:'cancel',job:blocked[0].id});
  b.run=processFrame;
  b.action(p,{op:'retry',job:job.id});
  await b.drain();
  assert.equal(job.status,'done');
  assert.ok(blocked.every(j=>j.status==='cancelled'));
  assert.ok(!p.items[0].delivery&&!p.items[0].versions.local);
});

test('Cancelling a native retry clears its waiting dependencies',async t=>{
  const {b,p,job,blocked}=await fixture(t);
  b.action(p,{op:'retryAll'});
  b.action(p,{op:'cancel',job:job.id});
  assert.ok(blocked.every(j=>j.status==='cancelled'));
  assert.equal(job.status,'cancelled');
});

test('Only pixel decode failures qualify. Reject missing EXIF, aspect, camera and exposure mismatches',()=>{
  const f={source:'a.NEF',analysis:{},versions:{},camera:'Nikon Z f',width:2000,height:1333,exif:{time:100,iso:200}};
  const j={type:'version',engine:'original',status:'failed',code:'RAW_DECODE'};
  for(const code of ['RAW_OPEN','RAW_LIMIT','RAW_TIMEOUT','ENOSPC','SOURCE_CHANGED',undefined])
    assert.equal(eligible(f,{...j,code}),false);
  assert.equal(eligible({...f,source:'a.dng'},j),false);
  assert.equal(sameFrame(f,f.camera,f.exif,6064,4040),true);
  assert.equal(sameFrame(f,'Nikon Z 6',f.exif,6064,4040),false);
  assert.equal(sameFrame(f,f.camera,null,6064,4040),false);
  assert.equal(sameFrame(f,f.camera,{time:100,iso:400},6064,4040),false);
  assert.equal(sameFrame(f,f.camera,f.exif,4040,6064),false);
});

test('Bilingual recovery UI always offers manual upload and escapes shot names',()=>{
  for(const english of [true,false]){
    const opts={english,frame:{name:'<img onerror=1>'},btn:op=>'['+op+']',esc:s=>String(s).replaceAll('<','&lt;')};
    const manual=recoveryDialog(opts);
    assert.ok(manual.includes('id="dngFile"')&&!manual.includes('convertDng'));
    assert.ok(recoveryDialog({...opts,convert:true}).includes('[convertDng]'));
    const html=recoveryDialog({...opts,photo:'/left',candidate:{url:'/right',method:'manual',toneWarning:true}});
    assert.ok(html.includes(english?'white balance':'白平衡'));
    assert.equal(html.match(/<img src=/g).length,2);
    assert.ok(html.includes('[acceptDng]')&&html.includes('[rejectDng]')&&!html.includes('<img onerror'));
  }
});
