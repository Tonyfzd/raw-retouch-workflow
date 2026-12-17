import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';
import { index } from '../src/grade.js';
import { settings, presets, transform, autoLight } from '../studio/ui/color.js';

test('Grade controls match the reference looks and validate input',()=>{
  assert.deepEqual(Object.keys(presets),index.looks.map(v=>v.id));
  for(const [name,values] of Object.values(presets)){
    assert.ok(name);
    const c=settings(values);
    const rgb=new Uint16Array([257*60,257*110,257*190]);
    const rgba=new Uint8ClampedArray([60,110,190,255]);
    transform(rgb,3,c);
    transform(rgba,4,c);
    assert.ok(rgb.every((v,i)=>Math.abs(v/257-rgba[i])<=.51));
    assert.equal(rgba[3],255);
  }
  const p=new Uint16Array([171,20141,58980]);
  transform(p,3,settings());
  assert.deepEqual([...p],[171,20141,58980]);
  transform(p,3,settings({mono:100}));
  assert.ok(p.every(v=>v===p[0]));
  for(const v of [{exposure:201},{memo:'file'},{mono:-1},{contrast:NaN},{blue:1.2}])
    assert.throws(()=>settings(v));
  assert.ok(autoLight([25,30,25,255]).exposure>0);
  assert.ok(autoLight([230,240,230,255]).exposure<0);
});

test('Studio saves full resolution color versions, syncs only picks and exports the chosen grade',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'shiba-tone-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const b=new Book(dir),p=b.create('试片');
  const file=join(dir,'input.tif');
  await sharp({create:{width:320,height:160,channels:3,background:'#456885'}})
    .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  const initial=await hash(file);
  b.add(p,[{name:'a.tif',file},{name:'b.tif',file}]);
  await b.drain();
  const [a,other]=p.items;
  const request={op:'grade',frame:1,base:'original',params:{exposure:55}};
  assert.throws(()=>b.action(p,{...request,base:'missing'}));
  assert.throws(()=>b.action(p,{...request,params:{contrast:120}}));
  b.action(p,request);b.action(p,request);await b.drain();
  assert.deepEqual(p.jobs.filter(j=>j.error),[]);
  const key=Object.keys(a.versions).at(-1);
  assert.ok(key.startsWith('grade-'));
  assert.equal(a.choice,'original');assert.equal(a.mark,'hold');
  assert.equal(Object.keys(a.versions).length,2);
  b.action(p,request);assert.equal(p.jobs.length,4);
  const graded=a.versions[key];
  const m=await sharp(graded.file).metadata();
  assert.deepEqual([m.width,m.height,m.depth,m.hasProfile],[320,160,'ushort',true]);
  const sample=async path=>Array.from((await sharp(path).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer()).subarray(0,6));
  const rgb=async file=>new Uint16Array(Uint8Array.from(await sample(file)).buffer);
  const before=await rgb(a.versions.original.file);
  const result=await rgb(graded.file);
  transform(before,3,settings(request.params));
  assert.ok(before.every((n,i)=>Math.abs(n-result[i])<8),'16-bit values must match the transform');
  b.action(p,{op:'mark',frame:1,choice:key,mark:'edit'});
  b.action(p,{op:'export'});await b.drain();
  assert.equal(b.inventory(p)[0].ready,true);
  b.action(p,{op:'batch',engines:['local']});await b.drain();
  b.action(p,{op:'mark',frame:1,choice:'local'});
  b.action(p,{op:'gradeBatch',params:{mono:100}});await b.drain();
  assert.deepEqual(p.jobs.filter(j=>j.error),[]);
  const newer=Object.keys(a.versions).at(-1);
  assert.equal(a.versions[newer].qa.grade.base,'local');
  assert.equal(a.choice,'local');assert.deepEqual(other.versions,{});
  b.action(p,{op:'mark',frame:1,choice:newer});
  assert.equal(b.inventory(p)[0].ready,false);
  b.action(p,{op:'export'});await b.drain();
  b.action(p,{op:'pack'});await b.drain();
  const rows=JSON.parse(await readFile(join(p.batches[0].dir,'manifest.json')));
  assert.equal(rows[0].grade.params.mono,100);
  assert.equal(rows[0].engine,newer);
  assert.equal(await hash(file),initial);
  assert.equal(new Book(dir).project(p.id).items[0].choice,newer);
});
