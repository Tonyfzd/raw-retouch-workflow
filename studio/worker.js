import { parentPort, workerData } from 'node:worker_threads';
import { processFrame } from './process.js';

const {f,job,dir,engineToggles}=workerData;
try{
  parentPort.postMessage({value:await processFrame(f,job,dir,engineToggles)});
}catch(e){
  parentPort.postMessage({error:String(e.message),code:e.code});
}finally{
  parentPort.close();
}
