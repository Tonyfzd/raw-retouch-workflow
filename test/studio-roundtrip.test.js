import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';

test('All browser modules parse, including translation tables', async () => {
  const dir = join(import.meta.dirname, '..', 'studio', 'ui');
  for (const file of await readdir(dir)) {
    if (file.endsWith('.js')) execFileSync(process.execPath, ['--check', join(dir, file)]);
  }
});

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'shiba-rc-')));
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:4}));
  const file = join(dir, 'input.tif');
  const data = new Uint16Array(200*160*3);
  for (let i=0; i<data.length; i++) data[i] = (i*3457)%60000+2000;
  await sharp(data,{raw:{width:200,height:160,channels:3}}).toColourspace('rgb16')
    .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  const before = await hash(file);
  const book = new Book(dir, undefined, {photoshop:true, psRunner:async folder => {
    await writeFile(join(folder,'natural.psd'),'mock');
    await writeFile(join(folder,'natural.jpg'),'mock');
    await copyFile(join(folder,'source.tif'),join(folder,'natural.tif'));
  }});
  const p = book.create('Round trip');
  book.add(p,[{file,name:'input.tif'}]);
  await book.drain();
  const f = p.items[0];
  const act = async (op, args={}) => {
    book.action(p,{op,frame:1,...args});
    await book.drain();
    for (const j of p.jobs) assert.notEqual(j.status,'failed',j.error);
    return p.jobs.at(-1).engine;
  };
  await act('trial',{engines:['median']});
  await act('mark',{mark:'edit',choice:'median'});
  return {book, p, f, act, file, before};
}

test('Protection preserves original and denoised 16-bit samples on either side of a feathered ring', async t => {
  const {book,p,f,act,file,before} = await fixture(t);
  const region = {base:'median',center:[.5,.5],radius:.25};
  for (const bad of [{base:'original'},{base:'missing'},{center:[1.2,0]},{center:[NaN,0]},{radius:0},{radius:.51}])
    assert.throws(()=>book.action(p,{op:'protect',frame:1,...region,...bad}));
  const key = await act('protect',region);
  assert.deepEqual(f.versions[key].qa.protection,region);
  assert.equal(f.choice,'median');
  const pixels = async k => {
    const pipe = sharp(f.versions[k].file,{ignoreIcc:true});
    const m = await pipe.metadata();
    assert.ok(m.icc && m.depth==='ushort');
    const buf = await pipe.toColourspace('rgb16').raw({depth:'ushort'}).toBuffer();
    return new Uint16Array(buf.buffer,buf.byteOffset,buf.length/2);
  };
  const [base,clean,result] = await Promise.all(['original','median',key].map(pixels));
  let blended=0;
  for (let i=0; i<result.length; i++) {
    const pixel=Math.floor(i/3), d=Math.hypot(pixel%200-99.5,Math.floor(pixel/200)-79.5);
    if (d<=30) assert.equal(result[i],base[i]);
    else if (d>=40) assert.equal(result[i],clean[i]);
    else {
      assert.ok(result[i]>=Math.min(base[i],clean[i]) && result[i]<=Math.max(base[i],clean[i]));
      if (result[i]!==clean[i] && result[i]!==base[i]) blended++;
    }
  }
  assert.ok(blended>0);
  const grade = await act('grade',{base:key,params:{exposure:30}});
  assert.equal(f.versions[grade].qa.grade.base,key);
  await act('mark',{choice:grade});
  await book.clearCache(p);
  for (const k of [grade,key,'median']) assert.ok(f.versions[k]);
  assert.equal(await hash(file),before);
});

test('A protection circle clipped by a corner keeps the correct pixel coordinates and ICC', async t => {
  const {f,act} = await fixture(t);
  const key = await act('protect',{base:'median',center:[1,0],radius:.5});
  const original = f.versions.original.file, clean = f.versions.median.file;
  const result = f.versions[key].file;
  assert.deepEqual((await sharp(result).metadata()).icc,(await sharp(original).metadata()).icc);
  const patch = (file,left) => sharp(file,{ignoreIcc:true})
    .extract({left,top:0,width:32,height:32}).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer();
  assert.notDeepEqual(await patch(original,168),await patch(clean,168));
  assert.deepEqual(await patch(result,168),await patch(original,168));
  assert.deepEqual(await patch(result,0),await patch(clean,0));
});

test('Repeated Photoshop returns keep both PSD folders and require explicit delivery selection', async t => {
  const {book,p,f,act,file,before} = await fixture(t);
  const outputs=[];
  for (const version of ['original','median']) {
    await act('photoshop',{version});
    outputs.push(f.photoshop);
    assert.equal(f.choice,'median');
    assert.equal(f.versions[f.photoshop.returned].qa.psReturn.base,version);
    assert.equal(book.view(p).items[0].photoshop.dir,undefined);
  }
  const [first,second]=outputs;
  assert.notEqual(first.returned,second.returned);
  await act('mark',{choice:first.returned});
  const grade=await act('gradeBatch',{params:{mono:100}});
  assert.equal(f.versions[grade].qa.grade.base,first.returned);
  await act('mark',{choice:grade});
  await act('export');
  assert.equal(f.delivery.sourceSha256,await hash(f.versions[grade].file));
  await act('mark',{choice:'original'});
  await book.clearCache(p);
  for (const {psd,tiff,returned} of outputs) {
    assert.ok(await hash(psd));
    assert.equal(f.versions[returned].file,tiff);
    assert.ok(await hash(tiff));
  }
  assert.equal(await hash(file),before);
});
