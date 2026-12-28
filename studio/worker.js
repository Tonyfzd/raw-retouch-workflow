import { parentPort, workerData } from 'node:worker_threads';
import { emitOnnxPhase, isValidOnnxPhase, runWithOnnxPhase } from '../denoise/onnx-phases.js';
import { processFrame } from './process.js';

const {f,job,dir,engineToggles,isolated}=workerData;
const reportPhase=isolated===true&&parentPort
  ? phase=>{if(isValidOnnxPhase(phase))parentPort.postMessage({type:'phase',phase});}
  : null;
try{
  const value=reportPhase
    ? await runWithOnnxPhase(reportPhase,async()=>{
        emitOnnxPhase('worker_start');
        const result=await processFrame(f,job,dir,engineToggles);
        emitOnnxPhase('worker_done');
        return result;
      },job)
    : await processFrame(f,job,dir,engineToggles);
  parentPort.postMessage({value});
}catch(e){
  parentPort.postMessage({error:String(e.message),code:e.code});
}finally{
  parentPort.close();
}
