import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isValidOnnxPhase, MAX_ONNX_PHASE_EVENTS } from '../denoise/onnx-phases.js';

const WORKER_MODULE=fileURLToPath(new URL('./worker.js',import.meta.url));

let active=false;
let finished=false;
let activeId=null;
let activeWorker=null;

function stopWorker(){
  const w=activeWorker;
  activeWorker=null;
  if(w)w.terminate().catch(()=>{});
}

function finish(msg,exitCode){
  if(finished)return;
  finished=true;
  process.exitCode=exitCode;
  process.off('message',onMessage);
  stopWorker();
  const done=err=>{
    if(err)process.exitCode=1;
    if(process.connected)process.disconnect();
  };
  if(typeof process.send==='function'&&process.connected){
    try{
      process.send(msg,done);
      return;
    }catch{
      process.exitCode=1;
    }
  }else{
    process.exitCode=1;
  }
  if(process.connected)process.disconnect();
}

function onMessage(msg){
  if(!msg||msg.type!=='run'||active||finished)return;
  active=true;
  activeId=msg.id??null;
  process.off('message',onMessage);
  const isolated=msg.isolated===true;
  let report=null;
  let workerErr=null;
  let phaseCount=0;
  let lastPhase=null;
  let worker;
  try{
    worker=new Worker(WORKER_MODULE,{
      workerData:{f:msg.f,job:msg.job,dir:msg.dir,engineToggles:msg.engineToggles,isolated},
      execArgv:[],
    });
  }catch(err){
    finish({type:'error',id:activeId,error:String(err?.message??err),code:err?.code||'ONNX_WORKER_SPAWN'},1);
    return;
  }
  activeWorker=worker;
  worker.on('message',m=>{
    if(!m||typeof m!=='object')return;
    if(m.type==='phase'){
      if(!isolated||finished||phaseCount>=MAX_ONNX_PHASE_EVENTS)return;
      if(!isValidOnnxPhase(m.phase)||m.phase===lastPhase)return;
      phaseCount++;
      lastPhase=m.phase;
      if(typeof process.send==='function'&&process.connected){
        try{process.send({type:'phase',id:activeId,phase:m.phase});}catch{}
      }
      return;
    }
    if(report===null&&('value' in m||'error' in m))report=m;
  });
  worker.on('error',err=>{if(!workerErr)workerErr=err;});
  worker.on('messageerror',err=>{if(!workerErr)workerErr=err;});
  worker.once('exit',code=>{
    if(activeWorker===worker)activeWorker=null;
    worker.removeAllListeners();
    if(finished)return;
    if(workerErr){
      finish({type:'error',id:activeId,error:String(workerErr?.message??workerErr),code:workerErr?.code||'ONNX_WORKER_ERROR'},1);
      return;
    }
    if(code!==0){
      const hasErr=report&&typeof report==='object'&&'error' in report;
      finish({type:'error',id:activeId,error:hasErr?String(report.error):`ONNX worker exited with code ${code}`,code:hasErr?report.code:'ONNX_WORKER_EXIT'},1);
      return;
    }
    if(report&&typeof report==='object'&&'value' in report){
      finish({type:'result',id:activeId,value:report.value},0);
      return;
    }
    if(report&&typeof report==='object'&&'error' in report){
      finish({type:'error',id:activeId,error:String(report.error),code:report.code},0);
      return;
    }
    finish({type:'error',id:activeId,error:'ONNX worker exited without result',code:'ONNX_WORKER_NO_RESULT'},1);
  });
}

function onDisconnect(){
  if(finished)return;
  finished=true;
  process.exitCode=1;
  process.off('message',onMessage);
  stopWorker();
}

process.on('disconnect',onDisconnect);

if(typeof process.send!=='function'){
  process.stderr.write('onnx-child requires an IPC channel\n');
  process.exitCode=1;
}else{
  process.on('message',onMessage);
  const failReady=()=>{
    if(finished)return;
    finished=true;
    process.exitCode=1;
    process.off('message',onMessage);
    if(process.connected)process.disconnect();
  };
  try{process.send({type:'ready'},err=>{if(err)failReady();});}
  catch{failReady();}
}
