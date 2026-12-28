// Compile the same vector used by Studio to multi-resolution native icons.
import sharp from 'sharp';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../studio/ui/shibaraw.svg', import.meta.url));
const dir = new URL('./build/',import.meta.url);
await mkdir(dir,{recursive:true});
const images = new Map();
for (const size of [16,24,32,48,64,128,256,512,1024]) {
  images.set(size,await sharp(source).resize(size,size).png().toBuffer());
}

const small = [...images].filter(([size]) => size <= 256);
const header = Buffer.alloc(6 + small.length*16);
header.writeUInt16LE(1,2);
header.writeUInt16LE(small.length,4);
let offset=header.length;
for (const [index,[size,png]] of small.entries()) {
  const pos=6+index*16;
  header[pos]=header[pos+1]=size===256?0:size;
  header.writeUInt16LE(1,pos+4);
  header.writeUInt16LE(32,pos+6);
  header.writeUInt32LE(png.length,pos+8);
  header.writeUInt32LE(offset,pos+12);
  offset+=png.length;
}
await writeFile(new URL('icon.ico',dir),Buffer.concat([header,...small.map(([,png])=>png)]));

function chunk(tag,data) {
  const h=Buffer.alloc(8);
  h.write(tag,0,'ascii');
  h.writeUInt32BE(8+data.length,4);
  return Buffer.concat([h,data]);
}
const types={icp4:16,icp5:32,icp6:64,ic07:128,ic08:256,ic09:512,ic10:1024};
const entries=Object.entries(types).map(([tag,size])=>chunk(tag,images.get(size)));
await writeFile(new URL('icon.icns',dir),chunk('icns',Buffer.concat(entries)));
