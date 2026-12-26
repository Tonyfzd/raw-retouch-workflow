import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canRetryOnnxCrash, isNativeOnnxVersionJob, shouldIsolateOnnxJob, executeInChildProcess } from '../studio/onnx-runner.js';

const WIN_ELECTRON={platform:'win32',versions:{electron:'35.7.5'}};
const WIN_NODE={platform:'win32',versions:{node:'22.12.0'}};
const MAC_ELECTRON={platform:'darwin',versions:{electron:'35.7.5'}};

describe('ONNX isolation routing',()=>{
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
});
