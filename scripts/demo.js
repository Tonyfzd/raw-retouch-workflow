import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { run } from '../cli.js';

const root = join(import.meta.dirname,'..','work');
await mkdir(root,{recursive:true});
const dir = await mkdtemp(join(root,'demo-'));
const previews = join(dir,'previews');
await mkdir(previews);
const width = 960, height = 640;
const data = new Uint16Array(width * height * 3);
let seed = 42;
for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
  seed = (Math.imul(1664525,seed)+1013904223) >>> 0;
  const line = Math.abs(Math.hypot(x-620,y-320)-170)<2 || Math.abs(y-100-.4*x)<1;
  const v = (line ? 160 : 27+90*x/width) + (seed/2**32-.5)*17;
  const i = (y*width+x)*3;
  data.set([v*257,(v+11)*257,(v+22)*257],i);
}
const raw = {width,height,channels:3};
const file = join(dir,'target.tif');
await sharp(data,{raw}).toColourspace('rgb16').withIccProfile('srgb')
  .tiff({compression:'lzw'}).toFile(file);
const job = join(dir,'job');
await run(['prepare',file,job]);
await run(['compare',file,join(job,'smooth.png'),join(dir,'compare'),'190','320']);
for (const [i,f] of [file,join(job,'smooth.png')].entries())
  await sharp(f).png().toFile(join(previews,'frame-'+i+'.png'));
await run(['cull',previews,join(dir,'sheet')]);
console.log(dir);
