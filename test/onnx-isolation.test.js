import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import sharp from 'sharp';
import { DENOISE_MODELS, hasNativeOrt, isModelInstalled } from '../denoise/models.js';
import { createSession } from '../denoise/onnx.js';
import { MAX_ONNX_PHASE_EVENTS, isCpuRetry, isValidOnnxPhase, runWithOnnxPhase, emitOnnxPhase } from '../denoise/onnx-phases.js';
import { Book } from '../studio/book.js';
import { canRetryOnnxCrash, isNativeOnnxVersionJob, shouldIsolateOnnxJob, executeInChildProcess, getOnnxExitDiag } from '../studio/onnx-runner.js';

const WIN_ELECTRON={platform:'win32',versions:{electron:'35.7.5'}};
const WIN_NODE={platform:'win32',versions:{node:'22.12.0'}};
const MAC_ELECTRON={platform:'darwin',versions:{electron:'35.7.5'}};

describe('ONNX isolation routing',()=>{
  it('restricts CPU recovery to the second isolated attempt after a DirectML first-run crash',async()=>{
    const job={type:'version',engine:'scunet_onnx',attempt:2,retryReason:'ONNX_CHILD_CRASH',retryPhase:'onnx_first_run_dml'};
    const probe=extra=>runWithOnnxPhase(()=>{},async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      return isCpuRetry();
    },{...job,...extra});
    assert.deepEqual(await Promise.all([
      probe({}),probe({engine:'drunet'}),probe({attempt:1}),probe({attempt:3}),
      probe({retryReason:'EBUSY'}),probe({retryPhase:'worker_start'}),
      probe({type:'export'}),probe({type:'scan'}),
      probe({protection:{mode:'subject'}}),probe({grade:{}}),probe({engine:'local'}),
    ]),[true,true,false,false,false,false,false,false,false,false,false]);
    assert.equal(isCpuRetry(),false);
  });

  it('uses native CPU only and blocks WASM fallback during CPU retry',async()=>{
    const retryJob={type:'version',engine:'drunet',attempt:2,retryReason:'ONNX_CHILD_CRASH',retryPhase:'onnx_first_run_dml'};
    const retryPhases=[];
    await assert.rejects(
      runWithOnnxPhase(phase=>retryPhases.push(phase),()=>createSession(DENOISE_MODELS.drunet,new Uint8Array([0,1,2,3]),1000,emitOnnxPhase),retryJob),
      /Native CPU retry unavailable/,
    );
    assert.equal(retryPhases.includes('onnx_session_create_dml'),false);
    assert.equal(retryPhases.includes('onnx_session_create_wasm'),false);
    if(hasNativeOrt()){
      assert.deepEqual(retryPhases,['onnx_session_create_cpu']);
    }

    if(process.platform==='win32'&&hasNativeOrt()){
      const normalPhases=[];
      await assert.rejects(
        runWithOnnxPhase(phase=>normalPhases.push(phase),()=>createSession(DENOISE_MODELS.drunet,new Uint8Array([0,1,2,3]),1000,emitOnnxPhase),{type:'version',engine:'drunet',attempt:1}),
      );
      assert.equal(normalPhases[0],'onnx_session_create_dml');
      assert.equal(normalPhases[1],'onnx_session_create_cpu');
    }
  });
  it('isolates drunet, scunet_onnx, and subject protection on Windows Electron only',()=>{
    const isolated=[
      {type:'version',engine:'drunet'},
      {type:'version',engine:'scunet_onnx'},
      {type:'version',engine:'protect-abc',protection:{base:'drunet',mode:'subject'}},
    ];
    for(const job of isolated){
      assert.equal(isNativeOnnxVersionJob(job),true);
      assert.equal(shouldIsolateOnnxJob(job,WIN_ELECTRON),true);
      assert.equal(shouldIsolateOnnxJob(job,WIN_NODE),false);
      assert.equal(shouldIsolateOnnxJob(job,MAC_ELECTRON),false);
    }
  });

  it('keeps non-ONNX versions and non-version jobs on ordinary workers',()=>{
    const kept=[
      {type:'export',engine:'drunet'},
      {type:'version',engine:'original'},
      {type:'version',engine:'bm3d'},
      {type:'version',engine:'protect-1',protection:{base:'drunet',mode:'frame'}},
      {type:'version',engine:'protect-2',protection:{base:'drunet',regions:[{center:[0.5,0.5],radius:0.2}]}},
      {type:'version',engine:'grade-1',grade:{base:'drunet',mask:{version:'protect-abc',scope:'subject'},params:{}}},
    ];
    for(const job of kept){
      assert.equal(isNativeOnnxVersionJob(job),false);
      assert.equal(shouldIsolateOnnxJob(job,WIN_ELECTRON),false);
    }
  });
});

describe('executeInChildProcess IPC lifecycle',()=>{
  const root=mkdtempSync(join(tmpdir(),'shibaraw-onnx-ipc-'));
  after(()=>rmSync(root,{recursive:true,force:true}));

  const writeChild=(name,src)=>{
    const p=join(root,name);
    writeFileSync(p,src,'utf8');
    return p;
  };

  it('awaits clean exit 0 before resolving and preserves advanced IPC types',async()=>{
    const mod=writeChild('clean.mjs',`
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.on('message', m => {
        process.send({
          type: 'result',
          id: m.id,
          value: { argvLen: process.argv.length, runAsNode: process.env.ELECTRON_RUN_AS_NODE, bytes: new Uint8Array([7, 9]) },
        });
        setTimeout(() => { writeFileSync(join(m.dir, 'exited'), '1'); process.disconnect(); }, 60);
      });
      process.send({ type: 'ready' });
    `);
    const res=await executeInChildProcess({id:'f1'},{type:'version',engine:'drunet'},root,null,{modulePath:mod});
    assert.equal(existsSync(join(root,'exited')),true);
    assert.equal(res.argvLen,2);
    assert.equal(res.runAsNode,'1');
    assert.deepEqual([...res.bytes],[7,9]);
  });

  it('rejects if child exits non-zero after sending result',async()=>{
    const mod=writeChild('unclean.mjs',`
      process.on('message', m => {
        process.send({ type: 'result', id: m.id, value: { ok: true } }, () => {
          process.stderr.write('dml teardown fault');
          process.exitCode = 2;
          process.disconnect();
        });
      });
      process.send({ type: 'ready' });
    `);
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'scunet_onnx'},root,null,{modulePath:mod}),
      err=>err.code==='ONNX_CHILD_UNCLEAN_EXIT'&&!err.message.includes('dml teardown fault'),
    );
  });

  it('propagates structured child error and code after exit',async()=>{
    const mod=writeChild('err.mjs',`
      process.on('message', m => {
        process.send({ type: 'error', id: m.id, error: '保护区底图缺失', code: 'E_BASE' }, () => process.disconnect());
      });
      process.send({ type: 'ready' });
    `);
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'protect-1',protection:{base:'drunet',mode:'subject'}},root,null,{modulePath:mod}),
      err=>err.code==='E_BASE'&&err.message==='保护区底图缺失',
    );
  });

  it('rejects on early EOF without result',async()=>{
    const mod=writeChild('eof.mjs',`
      process.on('message', () => process.disconnect());
      process.send({ type: 'ready' });
    `);
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:mod}),
      {code:'ONNX_CHILD_NO_RESULT'},
    );
  });

  it('kills hung child and rejects on premature IPC disconnect',async()=>{
    const mod=writeChild('disconnect-hang.mjs',`
      process.on('message', () => { process.disconnect(); setInterval(() => {}, 1000); });
      process.send({ type: 'ready' });
    `);
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:mod,exitTimeoutMs:120}),
      {code:'ONNX_CHILD_IPC_DISCONNECT'},
    );
  });

  it('rejects without leaking stderr on crash before result',async()=>{
    const mod=writeChild('crash.mjs',`
      process.on('message', () => { process.stderr.write('ort init failed'); process.exit(3); });
      process.send({ type: 'ready' });
    `);
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:mod}),
      err=>err.code==='ONNX_CHILD_CRASH'&&!err.message.includes('ort init failed'),
    );
  });

  it('preserves the actual source guard error before any output is created',async()=>{
    const file=writeChild('changed.txt','changed');
    const dir=join(root,'unwritten');
    await assert.rejects(
      executeInChildProcess({source:file,size:0,time:0},{type:'version',engine:'drunet'},dir,null),
      {code:'SOURCE_CHANGED'},
    );
    assert.equal(existsSync(dir),false);
  });

  it('bounds a stalled synthetic probe and keeps the last safe phase without triggering crash retry',async()=>{
    const mod=writeChild('stall.mjs',`
      process.on('message',m=>process.send({type:'phase',phase:'onnx_first_run_dml',id:m.id}));
      process.send({type:'ready'});
    `);
    const job={type:'version',attempt:1,engine:'drunet'};
    const err=await executeInChildProcess({},job,root,null,{modulePath:mod,runtime:WIN_ELECTRON,runTimeoutMs:500}).catch(e=>e);
    assert.equal(err.code,'ONNX_CHILD_RUN_TIMEOUT');
    assert.equal(getOnnxExitDiag(err).phase,'onnx_first_run_dml');
    assert.equal(await canRetryOnnxCrash(err,job,join(root,'absent'),WIN_ELECTRON),false);
  });

  it('rejects a stalled startup',async()=>{
    const mod=writeChild('no-start.mjs','setInterval(()=>{},1000);');
    await assert.rejects(
      executeInChildProcess({},{},root,null,{modulePath:mod,startupTimeoutMs:150}),
      {code:'ONNX_CHILD_STARTUP_TIMEOUT'},
    );
  });

  it('rejects a reported success if the process hangs during teardown',async()=>{
    const mod=writeChild('no-exit.mjs',`
      process.on('message', m => process.send({type:'result',id:m.id,value:42}));
      process.send({type:'ready'});
    `);
    await assert.rejects(
      executeInChildProcess({},{},root,null,{modulePath:mod,exitTimeoutMs:150}),
      {code:'ONNX_CHILD_EXIT_TIMEOUT'},
    );
  });

  it('allows one fresh Windows denoiser attempt only on a real pre-result crash without artifacts',async()=>{
    const mod=writeChild('retry.mjs',`
      process.on('message', () => process.exit(3));
      process.send({type:'ready'});
    `);
    const job={type:'version',engine:'drunet',attempt:1};
    const dir=mkdtempSync(join(root,'output-'));
    const error=await executeInChildProcess({},job,dir,null,{modulePath:mod}).catch(e=>e);
    const retry=(extra={},runtime=WIN_ELECTRON)=>canRetryOnnxCrash(error,{...job,...extra},dir,runtime);
    assert.equal(await retry(),true);
    assert.equal(await retry({engine:'scunet_onnx'}),true);
    assert.equal(await retry({attempt:2}),false);
    assert.equal(await retry({cpuSession:true}),false);
    assert.equal(await retry({protection:{mode:'subject'}}),false);
    assert.equal(await retry({type:'export'}),false);
    assert.equal(await retry({},WIN_NODE),false);
    assert.equal(await retry({},MAC_ELECTRON),false);
    assert.equal(await canRetryOnnxCrash({code:'ONNX_CHILD_CRASH'},job,dir,WIN_ELECTRON),false);
    writeFileSync(join(dir,'partial.tif'),'partial');
    assert.equal(await retry(),false);
  });

  it('rejects cleanly on spawn error',async()=>{
    await assert.rejects(
      executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{execPath:join(root,'missing-electron.exe')}),
      err=>err.code==='ENOENT'||err.code==='ONNX_CHILD_ERROR',
    );
  });

  it('enforces fixed phase allowlist, dedup, bounds, and no-op outside isolated scope',()=>{
    assert.equal(isValidOnnxPhase('onnx_first_run_dml'),true);
    for(const bad of ['','C:\\Users\\alice\\fixture.raw','freeform message','__proto__','constructor',null,42,{phase:'worker_start'}]){
      assert.equal(isValidOnnxPhase(bad),false);
    }
    emitOnnxPhase('onnx_first_run_dml');

    const seen=[];
    runWithOnnxPhase(phase=>{
      seen.push(phase);
      if(seen.length===2)throw new Error('sink failure must not break rendering');
    },()=>{
      emitOnnxPhase('C:\\secret\\file.nef');
      emitOnnxPhase('worker_start');
      emitOnnxPhase('worker_start');
      for(let i=0;i<MAX_ONNX_PHASE_EVENTS+20;i++){
        emitOnnxPhase(i%2===0?'onnx_load_model':'onnx_read_input');
      }
      emitOnnxPhase('onnx_write_output');
    });
    assert.equal(seen.length,MAX_ONNX_PHASE_EVENTS);
    assert.equal(seen[0],'worker_start');
    assert.equal(seen.includes('onnx_write_output'),false);
  });

  it('captures last valid phase and numeric exit code on simulated crash after phase',async()=>{
    const nativeCode=4294930435;
    const expectedCode=process.platform==='win32'?nativeCode:(nativeCode&0xff);
    const mod=writeChild('crash-phase.mjs',`
      process.on('message', m => {
        if (m.isolated !== true) process.exit(99);
        process.send({ type: 'phase', id: m.id, phase: 'worker_start' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_session_create_dml' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' }, () => process.exit(${nativeCode}));
      });
      process.send({ type: 'ready' });
    `);
    const job={type:'version',engine:'scunet_onnx',attempt:1};
    const dir=mkdtempSync(join(root,'phase-crash-'));
    const err=await executeInChildProcess({},job,dir,null,{modulePath:mod,runtime:WIN_ELECTRON}).catch(e=>e);
    assert.equal(err.code,'ONNX_CHILD_CRASH');
    const diag=getOnnxExitDiag(err);
    assert.deepEqual(diag,{phase:'onnx_first_run_dml',exitCode:expectedCode,signal:null});
    assert.equal(await canRetryOnnxCrash(err,job,dir,WIN_ELECTRON),true);
  });

  it('ignores invalid, spoofed, wrong-id, pre-ready, and privacy-violating phase messages',async()=>{
    const mod=writeChild('invalid-phase.mjs',`
      process.send({ type: 'phase', id: null, phase: 'worker_start' });
      process.on('message', m => {
        process.send({ type: 'phase', id: 'wrong-id', phase: 'onnx_write_output' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_session_create_dml', file: 'C:\\\\private\\\\photo.NEF', pixels: new Uint8Array([1, 2, 3]) });
        process.send({ type: 'phase', id: m.id, phase: 'C:\\\\private\\\\photo.NEF freeform' });
        process.send({ type: 'phase', id: m.id, phase: 42 });
        process.send({ type: 'phase', id: m.id, phase: '__proto__' }, () => process.exit(7));
      });
      process.send({ type: 'ready' });
    `);
    const err=await executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:mod,runtime:WIN_ELECTRON}).catch(e=>e);
    assert.equal(err.code,'ONNX_CHILD_CRASH');
    const diag=getOnnxExitDiag(err);
    assert.deepEqual(diag,{phase:'onnx_session_create_dml',exitCode:7,signal:null});
    assert.deepEqual(Object.keys(diag).sort(),['exitCode','phase','signal']);
    assert.equal(err.message.includes('photo.NEF'),false);
  });

  it('never interprets progress phase messages as a result',async()=>{
    const mod=writeChild('phase-no-result.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_start', value: { spoofed: true } });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml', error: 'spoofed' }, () => process.disconnect());
      });
      process.send({ type: 'ready' });
    `);
    const err=await executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:mod,runtime:WIN_ELECTRON}).catch(e=>e);
    assert.equal(err.code,'ONNX_CHILD_NO_RESULT');
    assert.deepEqual(getOnnxExitDiag(err),{phase:'onnx_first_run_dml',exitCode:0,signal:null});
  });

  it('bounds phase floods and resolves cleanly on success after valid phases',async()=>{
    const okMod=writeChild('phase-ok.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_start' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_done' });
        process.send({ type: 'result', id: m.id, value: { ok: 'done' } });
        process.send({ type: 'phase', id: m.id, phase: 'worker_done' }, () => process.disconnect());
      });
      process.send({ type: 'ready' });
    `);
    const res=await executeInChildProcess({},{type:'version',engine:'scunet_onnx'},root,null,{modulePath:okMod,runtime:WIN_ELECTRON});
    assert.deepEqual(res,{ok:'done'});

    const floodMod=writeChild('phase-flood.mjs',`
      process.on('message', m => {
        for (let i = 0; i < ${MAX_ONNX_PHASE_EVENTS + 10}; i++) {
          process.send({ type: 'phase', id: m.id, phase: i % 2 === 0 ? 'worker_start' : 'onnx_load_model' });
        }
        process.send({ type: 'phase', id: m.id, phase: 'onnx_write_output' }, () => process.exit(9));
      });
      process.send({ type: 'ready' });
    `);
    const err=await executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:floodMod,runtime:WIN_ELECTRON}).catch(e=>e);
    assert.equal(err.code,'ONNX_CHILD_CRASH');
    assert.notEqual(getOnnxExitDiag(err).phase,'onnx_write_output');
  });

  it('disables phase breadcrumbs for non-Windows and non-isolated workers while relaying isolated child phases',async()=>{
    const macMod=writeChild('mac-phase.mjs',`
      process.on('message', m => {
        if (m.isolated !== false) process.exit(98);
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' }, () => process.exit(5));
      });
      process.send({ type: 'ready' });
    `);
    const macErr=await executeInChildProcess({},{type:'version',engine:'drunet'},root,null,{modulePath:macMod,runtime:MAC_ELECTRON}).catch(e=>e);
    assert.equal(macErr.code,'ONNX_CHILD_CRASH');
    assert.deepEqual(getOnnxExitDiag(macErr),{phase:null,exitCode:5,signal:null});

    const changedFile=writeChild('non-isolated-guard.txt','changed');
    const dirA=join(root,'non-isolated-dir');
    const msgs=await new Promise((resolve,reject)=>{
      const out=[];
      const w=new Worker(new URL('../studio/worker.js',import.meta.url),{
        workerData:{f:{source:changedFile,size:0,time:0},job:{type:'version',engine:'drunet'},dir:dirA,engineToggles:null},
        execArgv:[],
      });
      w.on('message',m=>out.push(m));
      w.once('error',reject);
      w.once('exit',()=>resolve(out));
    });
    assert.equal(msgs.length,1);
    assert.equal(msgs.some(m=>m?.type==='phase'),false);
    assert.equal(msgs[0].code,'SOURCE_CHANGED');

    const dirB=join(root,'isolated-guard-dir');
    const isoErr=await executeInChildProcess(
      {source:changedFile,size:0,time:0},
      {type:'version',engine:'drunet'},
      dirB,
      null,
      {runtime:WIN_ELECTRON},
    ).catch(e=>e);
    assert.equal(isoErr.code,'SOURCE_CHANGED');
    assert.equal(getOnnxExitDiag(isoErr).phase,'worker_start');
  });

  it('captures pre-retry phase and native exit code in Book and preserves retry diagnostics after retry succeeds',async()=>{
    const nativeCode=4294930435;
    const expectedCode=process.platform==='win32'?nativeCode:(nativeCode&0xff);
    const crashMod=writeChild('book-crash.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_start' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' }, () => process.exit(${nativeCode}));
      });
      process.send({ type: 'ready' });
    `);
    const okMod=writeChild('book-ok.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_start' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' });
        process.send({ type: 'phase', id: m.id, phase: 'worker_done' });
        process.send({ type: 'result', id: m.id, value: { file: m.f.source, qa: { width: 10, height: 10, warnings: [] }, preview: m.f.source } }, () => process.disconnect());
      });
      process.send({ type: 'ready' });
    `);

    const bookRoot=mkdtempSync(join(root,'book-retry-'));
    const srcFile=join(bookRoot,'sample.tif');
    writeFileSync(srcFile,'stub');
    let calls=0;
    const book=new Book(bookRoot,(f,job,dir,toggles)=>{
      calls++;
      return executeInChildProcess(f,job,dir,toggles,{
        modulePath:calls===1?crashMod:okMod,
        runtime:WIN_ELECTRON,
      });
    },{runtime:WIN_ELECTRON});

    const p=book.create('Retry Test');
    const frame={id:1,source:srcFile,name:'sample.tif',time:1,size:4,versions:{original:{file:srcFile,qa:{}}},choice:'original',mark:'edit',stars:0,analysis:{score:80}};
    p.items.push(frame);
    book.enqueue(p,frame,'version','scunet_onnx');
    book.save();

    assert.equal(await book.step(),true);
    const [j]=p.jobs;
    assert.equal(j.status,'queued');
    assert.equal(j.attempt,1);
    assert.equal(j.code,'ONNX_CHILD_CRASH');
    assert.equal(j.lastPhase,'onnx_first_run_dml');
    assert.equal(j.exitCode,expectedCode);
    assert.equal(j.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(j.retryCode,'ONNX_CHILD_CRASH');
    assert.equal(j.retryPhase,'onnx_first_run_dml');
    assert.equal(j.retryExitCode,expectedCode);

    assert.equal(await book.step(),true);
    assert.equal(j.status,'done');
    assert.equal(j.attempt,2);
    assert.equal(j.error,undefined);
    assert.equal(j.code,undefined);
    assert.equal(j.lastPhase,undefined);
    assert.equal(j.exitCode,undefined);
    assert.equal(j.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(j.retryCode,'ONNX_CHILD_CRASH');
    assert.equal(j.retryPhase,'onnx_first_run_dml');
    assert.equal(j.retryExitCode,expectedCode);

    const viewJob=book.view(p).jobs[0];
    assert.equal(viewJob.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(viewJob.retryCode,'ONNX_CHILD_CRASH');
    assert.equal(viewJob.retryPhase,'onnx_first_run_dml');
    assert.equal(viewJob.retryExitCode,expectedCode);

    const stored=JSON.parse(readFileSync(join(bookRoot,'studio.json'),'utf8'));
    const storedJob=stored.projects[0].jobs[0];
    assert.equal(storedJob.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(storedJob.retryCode,'ONNX_CHILD_CRASH');
    assert.equal(storedJob.retryPhase,'onnx_first_run_dml');
    assert.equal(storedJob.retryExitCode,expectedCode);

    // Spoofed error properties without parent symbol cannot trigger retry or inject diagnostics.
    const spoofRoot=mkdtempSync(join(root,'book-spoof-'));
    const spoofBook=new Book(spoofRoot,async()=>{
      throw Object.assign(new Error('spoofed'),{code:'ONNX_CHILD_CRASH',lastPhase:'C:\\secret.nef',exitCode:999});
    },{runtime:WIN_ELECTRON});
    const sp=spoofBook.create('Spoof Test');
    const sf={id:1,source:srcFile,name:'sample.tif',time:1,size:4,versions:{original:{file:srcFile,qa:{}}},choice:'original',mark:'edit',stars:0,analysis:{score:80}};
    sp.items.push(sf);
    spoofBook.enqueue(sp,sf,'version','drunet');
    spoofBook.save();
    assert.equal(await spoofBook.step(),true);
    const [sj]=sp.jobs;
    assert.equal(sj.status,'failed');
    assert.equal(sj.attempt,1);
    assert.equal(sj.lastPhase,undefined);
    assert.equal(sj.exitCode,undefined);
    assert.equal(sj.retryReason,undefined);
    assert.equal(sj.retryPhase,undefined);
    assert.equal(sj.retryExitCode,undefined);
  });

  it('clears stale failure diagnostics on manual retry and retryAll while keeping retry evidence',async()=>{
    const uncleanMod=writeChild('manual-retry-unclean.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_done' });
        process.send({ type: 'result', id: m.id, value: { ok: true } }, () => {
          process.exitCode = 2;
          process.disconnect();
        });
      });
      process.send({ type: 'ready' });
    `);
    const bookRoot=mkdtempSync(join(root,'book-manual-retry-'));
    const srcFile=join(bookRoot,'sample.tif');
    writeFileSync(srcFile,'stub');
    const st=statSync(srcFile);
    const book=new Book(bookRoot,(f,job,dir,toggles)=>executeInChildProcess(f,job,dir,toggles,{
      modulePath:uncleanMod,
      runtime:WIN_ELECTRON,
    }),{runtime:WIN_ELECTRON});

    const p=book.create('Manual Retry Diag');
    const f1={id:1,source:srcFile,name:'a.tif',time:st.mtimeMs,size:st.size,versions:{original:{file:srcFile,qa:{}}},choice:'original',mark:'edit',stars:0,analysis:{score:80}};
    const f2={id:2,source:srcFile,name:'b.tif',time:st.mtimeMs,size:st.size,versions:{original:{file:srcFile,qa:{}}},choice:'original',mark:'edit',stars:0,analysis:{score:80}};
    p.items.push(f1,f2);
    book.enqueue(p,f1,'version','drunet');
    book.enqueue(p,f2,'version','scunet_onnx');
    book.save();

    assert.equal(await book.step(),true);
    assert.equal(await book.step(),true);
    const [j1,j2]=p.jobs;
    j1.retryReason='ONNX_CHILD_CRASH';
    j1.retryPhase='onnx_first_run_dml';
    j1.retryExitCode=4294930435;
    book.save();

    assert.equal(j1.status,'failed');
    assert.equal(j1.code,'ONNX_CHILD_UNCLEAN_EXIT');
    assert.equal(j1.lastPhase,'worker_done');
    assert.equal(j1.exitCode,2);
    assert.equal(j2.status,'failed');
    assert.equal(j2.code,'ONNX_CHILD_UNCLEAN_EXIT');

    book.action(p,{op:'pause'});
    book.action(p,{op:'retry',job:j1.id});
    const v1=book.view(p).jobs[0];
    assert.equal(v1.status,'queued');
    assert.equal(v1.error,undefined);
    assert.equal(v1.code,undefined);
    assert.equal(v1.lastPhase,undefined);
    assert.equal(v1.exitCode,undefined);
    assert.equal(v1.exitSignal,undefined);
    assert.equal(v1.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(v1.retryPhase,'onnx_first_run_dml');
    assert.equal(v1.retryExitCode,4294930435);

    book.action(p,{op:'retryAll'});
    const v2=book.view(p).jobs[1];
    assert.equal(v2.status,'queued');
    assert.equal(v2.error,undefined);
    assert.equal(v2.code,undefined);
    assert.equal(v2.lastPhase,undefined);
    assert.equal(v2.exitCode,undefined);
    assert.equal(v2.exitSignal,undefined);
  });

  it('recovers a first-run DML crash on native CPU via worker isolation without switching subsequent frames',{
    skip:process.platform!=='win32'||!hasNativeOrt()||!isModelInstalled('drunet'),
  },async()=>{
    const crashMod=writeChild('e2e-dml-crash.mjs',`
      process.on('message', m => {
        process.send({ type: 'phase', id: m.id, phase: 'worker_start' });
        process.send({ type: 'phase', id: m.id, phase: 'onnx_first_run_dml' }, () => process.exit(4294930435));
      });
      process.send({ type: 'ready' });
    `);
    const bookRoot=mkdtempSync(join(root,'book-e2e-cpu-'));
    const src1=join(bookRoot,'f1.jpg');
    const src2=join(bookRoot,'f2.jpg');
    await sharp({create:{width:96,height:64,channels:3,background:{r:90,g:110,b:130}}}).jpeg({quality:95}).toFile(src1);
    await sharp({create:{width:96,height:64,channels:3,background:{r:70,g:85,b:100}}}).jpeg({quality:95}).toFile(src2);

    const baseRunner=new Book(mkdtempSync(join(root,'book-helper-'))).run;
    let drunetCalls=0;
    const secondPhases=[];
    const book=new Book(bookRoot,(f,job,dir,toggles)=>{
      if(job.type==='version'&&job.engine==='drunet'){
        drunetCalls++;
        return executeInChildProcess(f,job,dir,toggles,{
          ...(drunetCalls===1&&{modulePath:crashMod}),
          onPhase:phase=>{if(f.id===2&&job.attempt===1)secondPhases.push(phase);},
          runtime:WIN_ELECTRON,
        });
      }
      return baseRunner(f,job,dir,toggles);
    },{runtime:WIN_ELECTRON});

    const p=book.create('E2E CPU Recovery');
    book.add(p,[{file:src1,name:'f1.jpg'},{file:src2,name:'f2.jpg'}]);
    await book.drain();

    book.action(p,{op:'trial',frame:1,engines:['drunet']});
    await book.drain();
    const j1=p.jobs.find(j=>j.frame===1&&j.engine==='drunet');
    assert.equal(j1.status,'done');
    assert.equal(j1.attempt,2);
    assert.equal(j1.retryReason,'ONNX_CHILD_CRASH');
    assert.equal(j1.retryPhase,'onnx_first_run_dml');
    assert.match(p.items[0].versions.drunet?.qa?.denoise?.method??'',/^drunet\(cpu,/);

    book.action(p,{op:'trial',frame:2,engines:['drunet']});
    await book.drain();
    const j2=p.jobs.find(j=>j.frame===2&&j.engine==='drunet');
    assert.equal(j2.status,'done');
    // Verify the actual provider order even when DML is unavailable or crashes.
    assert.ok(secondPhases.includes('onnx_session_create_dml'));
    assert.ok(j2.attempt===1||j2.attempt===2);
    if(j2.attempt===2)assert.equal(j2.retryReason,'ONNX_CHILD_CRASH');
    assert.match(p.items[1].versions.drunet?.qa?.denoise?.method??'',/^drunet\((dml|cpu),/);
  });
});
