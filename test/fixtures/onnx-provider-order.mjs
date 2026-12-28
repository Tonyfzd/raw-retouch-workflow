// Keep real provider initialization and teardown out of the long-lived IPC suite.
// Any assertion, timeout or abnormal exit must fail the parent test.
import assert from 'node:assert/strict';
import { DENOISE_MODELS, hasNativeOrt } from '../../denoise/models.js';
import { createSession } from '../../denoise/onnx.js';
import { runWithOnnxPhase, emitOnnxPhase } from '../../denoise/onnx-phases.js';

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

const sessionJob={type:'version',engine:'scunet_onnx',attempt:1,cpuSession:true};
const sessionPhases=[];
await assert.rejects(
  runWithOnnxPhase(phase=>sessionPhases.push(phase),()=>createSession(DENOISE_MODELS.scunet_onnx,new Uint8Array([0,1,2,3]),1000,emitOnnxPhase),sessionJob),
  /Native CPU mode unavailable/,
);
assert.equal(sessionPhases.includes('onnx_session_create_dml'),false);
assert.equal(sessionPhases.includes('onnx_session_create_wasm'),false);
if(hasNativeOrt()){
  assert.deepEqual(sessionPhases,['onnx_session_create_cpu']);
}

if(process.platform==='win32'&&hasNativeOrt()){
  const normalPhases=[];
  await assert.rejects(
    runWithOnnxPhase(phase=>normalPhases.push(phase),()=>createSession(DENOISE_MODELS.drunet,new Uint8Array([0,1,2,3]),1000,emitOnnxPhase),{type:'version',engine:'drunet',attempt:1}),
  );
  assert.equal(normalPhases[0],'onnx_session_create_dml');
  assert.equal(normalPhases[1],'onnx_session_create_cpu');
}
