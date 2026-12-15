import { readdir, writeFile, readFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import sharp from 'sharp';

export async function page(out, view, data) {
  const read = file => readFile(new URL('../views/' + file, import.meta.url), 'utf8');
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>' + await read('style.css') + '</style>' +
    (await read(view + '.htm')).replace('/*DATA*/', () => json) + '</html>';
  await writeFile(join(out, 'index.html'), html);
}

export async function cull(folder, out) {
  const entries = await readdir(folder, {withFileTypes: true});
  const files = entries.filter(e => e.isFile() && /\.(jpe?g|png)$/i.test(e.name))
    .map(e => e.name).sort((a,b) => a.localeCompare(b, 'en', {numeric:true}));
  if (!files.length) throw Error('没有 JPEG/PNG 预览');
  const seen = new Set(), cards = [];
  for (const file of files) {
    const stem = parse(file).name;
    const key = stem.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw Error('重复文件主名 ' + stem);
    seen.add(key);
    const thumb = cards.length + '.jpg';
    await sharp(join(folder, file)).autoOrient()
      .resize({width: 1400, height: 1400, fit:'inside', withoutEnlargement:true})
      .jpeg({quality:92}).toFile(join(out, thumb));
    cards.push({stem, thumb});
  }
  await page(out, 'cull', cards);
}

// Count local maxima in a 100 x 100 patch with a 3 px measurement border.
// Resolve plateaus consistently. These counts are only a visual review aid.
export function peaks(buf) {
  if (buf.length !== 106*106) throw Error('灰度样区尺寸错误');
  let sum = 0, bright = 0, strong = 0;
  const w = 106;
  const ring = [-3,3,-3*w,3*w,-2*w-2,-2*w+2,2*w-2,2*w+2];
  const near = [-w-1,-w,-w+1,-1,1,w-1,w,w+1];
  for (let y = 3; y < 103; y++) for (let x = 3; x < 103; x++) {
    const i = y*w+x, v = buf[i];
    sum += v;
    if (near.some(d => d < 0 ? buf[i+d] >= v : buf[i+d] > v)) continue;
    const delta = v - ring.reduce((s,d) => s + buf[i+d], 0) / 8;
    if (delta >= 5) bright++;
    if (delta >= 12) strong++;
  }
  return {mean: Math.round(sum/1000)/10, bright, strong};
}

export async function compare(before, after, out, x, y) {
  const meta = await Promise.all([before,after].map(f => sharp(f).metadata()));
  const {width, height} = meta[0];
  if (meta.some(m => m.width !== width || m.height !== height || (m.orientation ?? 1) !== 1))
    throw Error('请提供相同尺寸、已旋正且构图对齐的图像');
  if (![x,y].every(Number.isInteger) || x<3 || y<3 || x+103>width || y+103>height)
    throw Error('样区越界，100×100 样区外需要 3 像素余量');
  const w = Math.min(900,width), h = Math.min(620,height);
  const left = Math.max(0, Math.min(width-w, x+50-Math.floor(w/2)));
  const top = Math.max(0, Math.min(height-h, y+50-Math.floor(h/2)));
  const stats = [];
  for (const [i,file] of [before,after].entries()) {
    await sharp(file).resize({width:1800, withoutEnlargement:true})
      .jpeg({quality:94}).toFile(join(out, i+'.jpg'));
    await sharp(file).extract({left,top,width:w,height:h}).png().toFile(join(out,i+'.png'));
    const rgb = await sharp(file).extract({left:x-3,top:y-3,width:106,height:106})
      .removeAlpha().toColourspace('srgb').raw().toBuffer();
    const gray = Buffer.alloc(106*106);
    for (let j = 0; j < gray.length; j++)
      gray[j] = Math.round(.299*rgb[3*j] + .587*rgb[3*j+1] + .114*rgb[3*j+2]);
    stats.push(peaks(gray));
  }
  const data = {width,height,x,y,left,top,w,h,stats};
  await writeFile(join(out,'report.json'), JSON.stringify(data,null,2));
  await page(out, 'compare', data);
}
