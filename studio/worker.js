import { parentPort, workerData } from 'node:worker_threads';
import { processFrame } from './process.js';

const {f,job,dir}=workerData;
try{
  parentPort.postMessage({value:await processFrame(f,job,dir)});
}catch(e){
  parentPort.postMessage({error:String(e.message),code:e.code});
}
