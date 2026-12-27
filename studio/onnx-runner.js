import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isOnnxDenoiseBaseJob, isValidOnnxPhase, MAX_ONNX_PHASE_EVENTS } from '../denoise/onnx-phases.js';

const DEFAULT_CHILD_MODULE=fileURLToPath(new URL('./onnx-child.js',import.meta.url));
const DEFAULT_STARTUP_TIMEOUT_MS=30_000;
const DEFAULT_EXIT_TIMEOUT_MS=15_000;
const CRASH_BEFORE_RESULT=Symbol('onnxChildCrashBeforeResult');
const EXIT_DIAG=Symbol('onnxChildExitDiag');
const SIGNAL_RE=/^SIG[A-Z0-9_]{1,16}$/;

export function isNativeOnnxVersionJob(job){
  if(!job||job.type!=='version')return false;
  if(job.protection)return job.protection.mode==='subject';
  return isOnnxDenoiseBaseJob(job);
}

export function isWindowsElectronRuntime(runtime=process){
  return runtime.platform==='win32'&&Boolean(runtime.versions?.electron);
}

export function shouldIsolateOnnxJob(job,runtime=process){
  return isWindowsElectronRuntime(runtime)&&isNativeOnnxVersionJob(job);
}

// Only the parent can set this symbol. An error code supplied over IPC
// cannot cause the queue to replay a job or overwrite an existing output.
export async function canRetryOnnxCrash(err,job,dir,runtime=process){
  if(!err?.[CRASH_BEFORE_RESULT]||job?.attempt!==1||job.cpuSession===true||job.protection||job.grade||
     !shouldIsolateOnnxJob(job,runtime)||!dir)return false;
  let st;
  try{st=await lstat(dir);}
  catch(e){return e.code==='ENOENT';}
  if(!st.isDirectory()||st.isSymbolicLink())return false;
  try{return (await readdir(dir)).length===0;}
  catch{return false;}
}

function makeError(message,code){
  const err=new Error(message);
  if(code)err.code=code;
  return err;
}

function attachExitDiag(err,phase,exitCode,signal){
  err[EXIT_DIAG]=Object.freeze({
    phase:isValidOnnxPhase(phase)?phase:null,
    exitCode:typeof exitCode==='number'&&Number.isSafeInteger(exitCode)?exitCode:null,
    signal:typeof signal==='string'&&SIGNAL_RE.test(signal)?signal:null,
  });
  return err;
}

export function getOnnxExitDiag(err){
  return err?.[EXIT_DIAG]??null;
}

export function executeInChildProcess(f,job,dir,engineToggles,opts={}){
  const{
    modulePath=DEFAULT_CHILD_MODULE,
    execPath=process.execPath,
    env,
    startupTimeoutMs=DEFAULT_STARTUP_TIMEOUT_MS,
    exitTimeoutMs=DEFAULT_EXIT_TIMEOUT_MS,
    runtime=process,
    onPhase,
    // Synthetic probe only. A user's full-size render has no fixed deadline.
    runTimeoutMs=0,
  }=opts;
  const capturePhases=runtime.platform==='win32';

  return new Promise((resolve,reject)=>{
    const id=randomUUID();
    let settled=false;
    let dispatched=false;
    let outcome=null;
    let lastPhase=null;
    let phaseCount=0;

    let startupTimer=null;
    let runTimer=null;
    let exitTimer=null;

    const child=fork(modulePath,[],{
      execPath,
      execArgv:[],
      env:{...process.env,...env,ELECTRON_RUN_AS_NODE:'1'},
      stdio:['ignore','ignore','ignore','ipc'],
      serialization:'advanced',
      windowsHide:true,
    });

    // Keep image paths and native diagnostics out of the shared job log.
    const diag=stage=>{
      if(process.env.SHIBARAW_EXIT_DIAG==='1')
        console.error('[inference] pid='+child.pid+' '+stage);
    };
    const clearTimers=()=>{
      if(runTimer){clearTimeout(runTimer);runTimer=null;}
      if(startupTimer){clearTimeout(startupTimer);startupTimer=null;}
      if(exitTimer){clearTimeout(exitTimer);exitTimer=null;}
    };

    const terminateChild=()=>{
      try{if(child.connected)child.disconnect();}catch{}
      try{if(child.exitCode===null&&child.signalCode===null)child.kill();}catch{}
      child.unref?.();
    };

    const settle=(fn,val)=>{
      if(settled)return;
      settled=true;
      clearTimers();
      child.off('message',onMessage);
      child.off('disconnect',onDisconnect);
      child.off('error',onError);
      child.off('close',onClose);
      child.once('error',()=>{});
      fn(val);
    };

    const armExitTimer=(code,msg)=>{
      if(runTimer){clearTimeout(runTimer);runTimer=null;}
      if(exitTimer||exitTimeoutMs<=0)return;
      exitTimer=setTimeout(()=>{
        terminateChild();
        settle(reject,attachExitDiag(makeError(msg,code),lastPhase,null,null));
      },exitTimeoutMs);
      exitTimer.unref?.();
    };

    if(startupTimeoutMs>0){
      startupTimer=setTimeout(()=>{
        terminateChild();
        settle(reject,makeError('ONNX 子进程启动超时','ONNX_CHILD_STARTUP_TIMEOUT'));
      },startupTimeoutMs);
      startupTimer.unref?.();
    }

    function onMessage(msg){
      if(settled||!msg||typeof msg!=='object')return;
      if(msg.type==='ready'&&!dispatched){
        dispatched=true;
        diag('ready');
        if(startupTimer){clearTimeout(startupTimer);startupTimer=null;}
        if(!child.connected){
          armExitTimer('ONNX_CHILD_IPC_DISCONNECT','ONNX 子进程 IPC 通道已断开');
          return;
        }
        if(Number.isSafeInteger(runTimeoutMs)&&runTimeoutMs>0&&runTimeoutMs<=2147483647){
          runTimer=setTimeout(()=>{
            terminateChild();
            settle(reject,attachExitDiag(makeError('ONNX 诊断推理超时','ONNX_CHILD_RUN_TIMEOUT'),lastPhase,null,null));
          },runTimeoutMs);
          runTimer.unref?.();
        }
        try{
          child.send({type:'run',id,f,job,dir,engineToggles,isolated:capturePhases},err=>{
            if(err&&!settled&&!outcome){
              terminateChild();
              settle(reject,makeError(`ONNX 子进程 IPC 发送失败: ${err.message}`,err.code||'ONNX_CHILD_IPC_SEND'));
            }
          });
        }catch(err){
          terminateChild();
          settle(reject,makeError(`ONNX 子进程 IPC 发送失败: ${err.message}`,err.code||'ONNX_CHILD_IPC_SEND'));
        }
        return;
      }
      if(msg.type==='phase'){
        if(capturePhases&&dispatched&&!outcome&&msg.id===id&&
           phaseCount<MAX_ONNX_PHASE_EVENTS&&isValidOnnxPhase(msg.phase)){
          phaseCount++;
          if(msg.phase!==lastPhase){
            lastPhase=msg.phase;
            if(typeof onPhase==='function')try{onPhase(lastPhase);}catch{}
            diag('phase '+msg.phase);
          }
        }
        return;
      }
      if(msg.type==='result'&&msg.id===id&&!outcome){
        if(startupTimer){clearTimeout(startupTimer);startupTimer=null;}
        outcome={ok:true,value:msg.value};
        armExitTimer('ONNX_CHILD_EXIT_TIMEOUT','ONNX 子进程返回结果后未按期退出');
        return;
      }
      if(msg.type==='error'&&(msg.id===id||msg.id==null)&&!outcome){
        if(startupTimer){clearTimeout(startupTimer);startupTimer=null;}
        outcome={ok:false,error:makeError(String(msg.error||'ONNX 子进程处理失败'),msg.code)};
        armExitTimer('ONNX_CHILD_EXIT_TIMEOUT','ONNX 子进程报错后未按期退出');
      }
    }

    function onDisconnect(){
      if(settled||outcome)return;
      if(startupTimer){clearTimeout(startupTimer);startupTimer=null;}
      armExitTimer('ONNX_CHILD_IPC_DISCONNECT','ONNX 子进程 IPC 异常断开');
    }

    function onError(err){
      if(settled)return;
      terminateChild();
      settle(reject,makeError(`ONNX 子进程通信错误: ${err.message}`,err.code||'ONNX_CHILD_ERROR'));
    }

    function onClose(code,signal){
      if(settled)return;
      diag('close '+code);
      if(outcome?.ok){
        if(code===0&&signal===null)return settle(resolve,outcome.value);
        const status=signal?`signal ${signal}`:`code ${code}`;
        return settle(reject,attachExitDiag(makeError(`ONNX 子进程退出异常 (${status})`,'ONNX_CHILD_UNCLEAN_EXIT'),lastPhase,code,signal));
      }
      if(outcome&&!outcome.ok)return settle(reject,attachExitDiag(outcome.error,lastPhase,code,signal));
      if(code===0&&signal===null)return settle(reject,attachExitDiag(makeError('ONNX 子进程已退出但未返回结果','ONNX_CHILD_NO_RESULT'),lastPhase,code,signal));
      const status=signal?`signal ${signal}`:`code ${code}`;
      const err=attachExitDiag(makeError(`ONNX 子进程异常退出 (${status})`,'ONNX_CHILD_CRASH'),lastPhase,code,signal);
      err[CRASH_BEFORE_RESULT]=dispatched;
      settle(reject,err);
    }

    child.on('message',onMessage);
    child.on('disconnect',onDisconnect);
    child.on('error',onError);
    child.on('close',onClose);
  });
}
