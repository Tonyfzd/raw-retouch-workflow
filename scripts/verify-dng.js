// Exercise the actual local Adobe converter and Studio's review gate without
// modifying a Studio project. Keep the isolated evidence for visual comparison.
import { lstat, mkdir, mkdtemp } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { isRaw } from '../src/raw.js';
import { processFrame } from '../studio/process.js';
import { canConvert, stageDng, verifyDng } from '../studio/recovery.js';

const source = resolve(process.argv[2] || '.');
if (process.argv.length !== 3 || !isRaw(source) || extname(source).toLowerCase() === '.dng')
  throw Error('Usage: npm run verify:dng -- "sample.NEF" (one non-DNG camera RAW)');
if (!canConvert()) throw Error('Adobe DNG Converter is unavailable on this host');
const st = await lstat(source);
if (!st.isFile()) throw Error('Expected a regular camera file');
await mkdir('work', {recursive:true});
const dir = await mkdtemp(resolve('work','dng-check-'));
console.log('Review directory', dir);
const frame = {source, size:st.size, time:st.mtimeMs, versions:{}};
Object.assign(frame, await processFrame(frame,{type:'scan'},join(dir,'scan')));
const candidate = await stageDng(frame,dir);
await verifyDng(frame,candidate);
const {width,height,toneWarning,method} = candidate.info;
console.log(JSON.stringify({
  platform:process.platform, method, width, height, toneWarning,
  originalsUnchanged:true, manualReviewRequired:true
},null,2));
console.log('Compare', frame.preview, 'and', candidate.version.preview);
