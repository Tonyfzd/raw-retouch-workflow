import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, writeFile, rm, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { compose16 } from '../src/prepare.js';
import { Book } from '../studio/book.js';
import { samples } from '../studio/demo.js';
import { dng } from './fixtures/dng.js';
import { serve } from '../studio/server.js';
import { hash, parseExif } from '../studio/process.js';
import { group, inspectPatch } from '../studio/vision.js';
import { dict, getLang, setLang, t } from '../studio/ui/i18n.js';
import { presets, groups } from '../studio/ui/color.js';

async function setup(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'raw-studio-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const b=new Book(root);
  return {root,b,p:b.create('测试拍摄')};
}
// A synthetic Nikon type 3 note with an independent TIFF byte order.
function jpegExif(label){
  const b=Buffer.alloc(144);
  b.write('Exif\0\0II');b.writeUInt16LE(42,8);b.writeUInt32LE(8,10);
  function field(p,id,type,count,value){
    b.writeUInt16LE(id,p);b.writeUInt16LE(type,p+2);
    b.writeUInt32LE(count,p+4);b.writeUInt32LE(value,p+8);
  }
  b.writeUInt16LE(3,14);
  field(16,0x10f,2,6,50);b.write('NIKON\0',56);
  field(28,0x112,3,1,6);
  field(40,0x8769,4,1,56);
  b.writeUInt16LE(1,62);field(64,0x927c,7,64,74);
  b.write('Nikon\0\x02\x11\0\0MM',80);
  b.writeUInt16BE(42,92);b.writeUInt32BE(8,94);
  b.writeUInt16BE(1,98);b.writeUInt16BE(4,100);b.writeUInt16BE(2,102);
  b.writeUInt32BE(8,104);b.writeUInt32BE(28,108);b.write(label,118);
  return b;
}
test('Nikon JPEG quality requires a valid maker tag and never guesses from bytes',()=>{
  for(const label of ['BASIC','NORMAL','FINE'])
    assert.equal(parseExif(jpegExif(label)).jpegQuality,label);
  const invalid=jpegExif('FINE');
  invalid.writeUInt32BE(0xffffffff,108);
  for(const b of [invalid,jpegExif('OTHER'),jpegExif('FINE').subarray(0,123)]){
    assert.equal(parseExif(b).jpegQuality,undefined);
    assert.equal(parseExif(b).camera,'NIKON');
  }
});
test('Standalone FINE JPEG keeps orientation and source through adaptive grading and export',async t=>{
  const {root,b,p}=await setup(t);
  const file=join(root,'portrait.JPG');
  const jpg=await sharp({create:{width:320,height:160,channels:3,background:'#416589'}})
    .jpeg({quality:96}).toBuffer();
  const exif=jpegExif('FINE');
  const app=Buffer.from([255,225,0,0]);app.writeUInt16BE(exif.length+2,2);
  await writeFile(file,Buffer.concat([jpg.subarray(0,2),app,exif,jpg.subarray(2)]));
  const before=await hash(file);
  b.add(p,[{file,name:'portrait.JPG'}]);await b.drain();
  const [f]=p.items;
  assert.deepEqual([f.kind,f.jpegQuality,f.width,f.height],['jpeg','FINE',160,320]);
  const run=async action=>{
    b.action(p,{frame:f.id,...action});await b.drain();
    assert.deepEqual(p.jobs.filter(j=>j.error),[]);
    return Object.keys(f.versions).at(-1);
  };
  await run({op:'trial',engines:['local']});
  const base=await run({op:'protect',mode:'frame',base:'local',adaptive:{genre:'wildlife',level:'light'}});
  const choice=await run({op:'grade',base,params:presets.wildlife[1]});
  assert.equal(f.choice,'original');
  const m=await sharp(f.versions[choice].file).metadata();
  assert.deepEqual([m.width,m.height,m.depth,m.hasProfile],[160,320,'ushort',true]);
  await run({op:'mark',choice,mark:'edit'});await run({op:'export'});
  const output=await sharp(f.delivery.file).metadata();
  assert.deepEqual([output.format,output.width,output.height],['jpeg',160,320]);
  assert.equal(await hash(file),before);
});
test('Studio ranks synthetic pairs, remembers choices and reconciles deliveries',async t=>{
  const {root,b,p}=await setup(t);
  const files=(await samples(join(root,'input'))).slice(0,4);
  const inputHash=await hash(files[0].file);
  b.add(p,files);
  await b.drain();
  const [f,g,h,k]=p.items;
  assert.equal(f.group,g.group);
  assert.equal(h.group,k.group);
  assert.notEqual(g.group,h.group);
  assert.ok(f.analysis.focus>g.analysis.focus&&k.analysis.focus>h.analysis.focus);
  assert.equal(f.suggest,'pick');
  assert.equal(g.mark,'hold');
  assert.throws(()=>b.action(p,{op:'selection',rows:[{stem:'RIDGE_101',status:'要修'},{stem:'missing',status:'要修'}]}));
  assert.equal(f.mark,'hold');
  b.action(p,{op:'selection',rows:[{stem:'ridge_101',status:'要修'}]});
  b.action(p,{op:'mark',frame:1,stars:4});
  assert.equal(b.selection(p)[0].status,'要修');
  assert.equal(new Book(root).project(p.id).items[0].stars,4);
  const opts={op:'batch',engines:['local','median']};
  b.action(p,opts);b.action(p,opts);
  assert.equal(p.jobs.length,7);
  await b.drain();
  assert.deepEqual(p.jobs.filter(j=>j.error),[]);
  assert.deepEqual(Object.keys(f.versions),['original','local','median']);
  assert.equal(f.versions.median.qa.width,1350);
  assert.ok(f.versions.local.qa.shadow.noise<=f.versions.original.qa.shadow.noise);
  assert.throws(()=>b.action(p,{op:'pack'}));
  b.action(p,{op:'mark',frame:1,choice:'local'});
  b.action(p,{op:'export'});await b.drain();
  assert.equal(b.inventory(p)[0].ready,true);
  b.action(p,{op:'mark',frame:1,choice:'median'});
  assert.equal(b.inventory(p)[0].ready,false);
  b.action(p,{op:'export'});await b.drain();
  b.action(p,{op:'pack'});await b.drain();
  assert.equal(p.batches.length,1);
  const [r]=JSON.parse(await readFile(join(p.batches[0].dir,'manifest.json')));
  assert.equal(await hash(join(p.batches[0].dir,r.filename)),r.sha256);
  assert.equal(await hash(files[0].file),inputHash);
  await writeFile(f.delivery.file,'tampered');
  assert.equal(b.inventory(p)[0].ready,false);
  assert.throws(()=>b.action(p,{op:'pack'}));
});
test('Studio isolates failed imports, pauses, recovers interruption and develops sensor data',async t=>{
  const {root,b,p}=await setup(t);
  const add=async(name,bytes)=>{
    const file=join(root,name);
    await writeFile(file,bytes);
    b.add(p,[{name,file}]);
  };
  b.action(p,{op:'pause'});
  await add('坏图.jpg','bad');
  await add('真实显影.DNG',dng());
  await add('纯色.jpg',await sharp({create:{width:160,height:160,channels:3,background:'#777'}}).jpeg().toBuffer());
  await b.drain();assert.equal(p.jobs[0].status,'queued');
  b.action(p,{op:'resume'});
  p.jobs[0].status='running';b.save();
  const resumed=new Book(root), project=resumed.project(p.id);
  assert.ok(resumed.data.paused);
  assert.equal(project.jobs[0].status,'failed');
  resumed.action(project,{op:'retry',job:project.jobs[0].id});
  resumed.action(project,{op:'resume'});await resumed.drain();
  assert.deepEqual(project.jobs.map(j=>j.status),['failed','done','done']);
  assert.equal(project.items[2].analysis.focus,null);
  resumed.action(project,{op:'trial',frame:2,engines:['original']});
  await resumed.drain();
  assert.equal(project.items[1].versions.original.qa.width,240);
  assert.equal(project.items[1].width,120);
});
test('Loopback server imports only local requests and never serves arbitrary files',async t=>{
  const {root}=await setup(t);
  const {server,url,book}=await serve(root,{port:0});
  t.after(()=>server.close());
  const csp=(await fetch(url)).headers.get('content-security-policy');
  assert.match(csp,/img-src [^;]*blob:/);
  assert.doesNotMatch(csp,/default-src [^;]*blob:/);
  const options={method:'POST',headers:{origin:url,'X-Studio':'local'},body:JSON.stringify({op:'create',name:'Shoot'})};
  assert.equal((await fetch(url+'/action',{...options,headers:{...options.headers,origin:'https://example.org'}})).status,400);
  assert.equal((await fetch(url+'/studio.json')).status,400);
  const {id}=await (await fetch(url+'/action',options)).json();
  const upload=name=>fetch(url+'/file?id='+id+'&name='+encodeURIComponent(name),{...options,body:dng()});
  assert.equal((await upload('../unsafe.dng')).status,400);
  assert.equal((await upload('相机.dng')).status,200);
  while(book.busy)await new Promise(r=>setTimeout(r,20));
  const state=await (await fetch(url+'/state?id='+id)).json();
  assert.equal(state.items[0].source,undefined);
  assert.equal(state.jobs[0].status,'done');
  assert.ok((await readdir(join(root,id))).length);
  assert.equal((await fetch(url+'/photo?id='+id+'&type=thumb&f=1')).headers.get('content-type'),'image/jpeg');
});
test('Studio supports backup, rename, retryAll, clearJobs and safe project deletion',async t=>{
  const {root,b,p}=await setup(t);
  const external=await realpath(await mkdtemp(join(tmpdir(),'raw-studio-src-')));
  t.after(()=>rm(external,{recursive:true,force:true}));
  const src=join(external,'source.dng');
  await writeFile(src,dng());
  b.action(p,{op:'rename',name:'航展试拍'});
  assert.equal(p.name,'航展试拍');
  const backup=JSON.parse(await readFile(join(root,'studio.json.bak'),'utf8'));
  assert.equal(backup.schema,2);
  b.add(p,[{name:'source.dng',file:src}]);
  const bad=join(root,'broken.jpg');
  await writeFile(bad,'not-an-image');
  b.add(p,[{name:'broken.jpg',file:bad}]);
  await b.drain();
  assert.deepEqual(p.jobs.map(j=>j.status),['done','failed']);
  b.action(p,{op:'retryAll'});
  assert.equal(p.jobs[1].status,'queued');
  await b.drain();
  assert.equal(p.jobs[1].status,'failed');
  b.action(p,{op:'clearJobs'});
  assert.deepEqual(p.jobs.map(j=>j.status),['failed']);
  p.jobs[0].status='running';
  await assert.rejects(b.deleteProject(p.id),/正在运行/);
  p.jobs[0].status='failed';
  const id=p.id;
  p.id='other-folder';
  await assert.rejects(b.deleteProject(p.id),/目录异常/);
  p.id=id;
  p.jobs[0].error='could not read '+bad;
  assert.ok(!JSON.stringify(b.view(p).jobs).includes(JSON.stringify(bad).slice(1,-1)));
  const next=await b.deleteProject(p.id);
  assert.equal(next,'');
  assert.equal(b.data.projects.length,0);
  await assert.rejects(readdir(join(root,p.id)));
  assert.deepEqual(await readFile(src),dng());
});
test('Studio extracts EXIF, emits focus hotspots, splits distant bursts and supports keepBest',async t=>{
  // Build a minimal little-endian EXIF buffer with camera, ISO, shutter, aperture, focal length and DateTimeOriginal.
  const buf=Buffer.alloc(256);
  buf.write('Exif\0\0II',0,'ascii');
  buf.writeUInt16LE(42,8); buf.writeUInt32LE(8,10);
  const base=6;
  // IFD0 at offset 8 (4 entries): Make, Model, ExifIFD
  buf.writeUInt16LE(3,base+8);
  const writeEntry=(at,tag,type,count,val)=>{
    buf.writeUInt16LE(tag,at); buf.writeUInt16LE(type,at+2);
    buf.writeUInt32LE(count,at+4); buf.writeUInt32LE(val,at+8);
  };
  buf.write('Nikon\0',base+100,'ascii');
  buf.write('Nikon Z f\0',base+110,'ascii');
  writeEntry(base+10,0x010f,2,6,100);
  writeEntry(base+22,0x0110,2,10,110);
  writeEntry(base+34,0x8769,4,1,130);
  // ExifIFD at offset 130 (5 entries)
  buf.writeUInt16LE(5,base+130);
  buf.writeUInt32LE(1,base+200); buf.writeUInt32LE(500,base+204); // 1/500s
  buf.writeUInt32LE(28,base+208); buf.writeUInt32LE(10,base+212); // f/2.8
  buf.writeUInt32LE(200,base+216); buf.writeUInt32LE(1,base+220); // 200mm
  buf.write('2026:12:16 14:30:00\0',base+224,'ascii');
  writeEntry(base+132,0x829a,5,1,200);
  writeEntry(base+144,0x829d,5,1,208);
  writeEntry(base+156,0x8827,3,1,3200);
  writeEntry(base+168,0x920a,5,1,216);
  writeEntry(base+180,0x9003,2,20,224);
  const meta=parseExif(buf);
  assert.equal(meta.camera,'Nikon Z f');
  assert.equal(meta.exif.iso,3200);
  assert.equal(meta.exif.aperture,2.8);
  assert.equal(meta.exif.focal,200);
  assert.ok(Math.abs(meta.exif.shutter-0.002)<1e-6);
  assert.equal(meta.exif.time,Math.round(Date.UTC(2026,11,16,14,30,0)/1000));
  assert.equal(parseExif(Buffer.from('invalid')),null);

  // Time-aware burst splitting: identical signature > 5 min apart splits into separate groups.
  const sig=Array(96).fill(100);
  const items=[
    {id:1,exif:{time:1000},analysis:{signature:sig,score:80,focus:80,white:0,dark:0}},
    {id:2,exif:{time:1010},analysis:{signature:sig,score:65,focus:65,white:0,dark:0}},
    {id:3,exif:{time:2000},analysis:{signature:sig,score:70,focus:70,white:0,dark:0}}
  ];
  group(items);
  assert.equal(items[0].group,items[1].group);
  assert.notEqual(items[0].group,items[2].group);

  // Focus hotspots and keepBest action.
  const {root,b,p}=await setup(t);
  const files=(await samples(join(root,'input'))).slice(0,2);
  b.add(p,files);
  await b.drain();
  const [sharpFrame,softFrame]=p.items;
  assert.ok(Array.isArray(sharpFrame.analysis.hotspots)&&sharpFrame.analysis.hotspots.length>=1);
  for(const h of sharpFrame.analysis.hotspots){
    assert.ok(h.x>=0&&h.y>=0&&h.w>0&&h.h>0&&h.x+h.w<=1.01&&h.y+h.h<=1.01);
  }
  b.action(p,{op:'keepBest',group:sharpFrame.group});
  assert.equal(sharpFrame.mark,'edit');
  assert.equal(softFrame.mark,'skip');
});
test('Studio separates chroma noise, runs 16-bit refine composite and serves custom /qa patches',async t=>{
  const {root}=await setup(t);
  const w=200,h=200;
  const clean=new Uint16Array(w*h*3).fill(90*257);
  const chromaNoisy=new Uint16Array(w*h*3);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const i=(y*w+x)*3;
    const alt=((x+y)&1)?24:-24;
    chromaNoisy[i]=(90+alt)*257; chromaNoisy[i+1]=(90-alt)*257; chromaNoisy[i+2]=90*257;
  }
  const fClean=join(root,'clean.tif'), fChroma=join(root,'chroma.tif');
  await sharp(clean,{raw:{width:w,height:h,channels:3}}).toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(fClean);
  await sharp(chromaNoisy,{raw:{width:w,height:h,channels:3}}).toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(fChroma);
  const patch=await inspectPatch(fChroma,[0.5,0.5],fClean);
  assert.ok(patch.current.chroma>patch.base.chroma+5);
  assert.ok(patch.warnings.some(msg=>msg.includes('彩噪')));

  const {server,url,book}=await serve(root,{port:0});
  t.after(()=>server.close());
  const p=book.create('精修测试');
  const files=(await samples(join(root,'in2'))).slice(0,1);
  book.add(p,files);
  await book.drain();
  book.action(p,{op:'trial',frame:1,engines:['refine']});
  await book.drain();
  const v=p.items[0].versions.refine;
  assert.ok(v&&v.qa.shadow.chroma!=null);
  const meta=await sharp(v.file).metadata();
  assert.deepEqual([meta.format,meta.depth,meta.channels],['tiff','ushort',3]);
  const okRes=await fetch(url+`/qa?id=${p.id}&f=1&v=refine&x=0.5&y=0.5`);
  assert.equal(okRes.status,200);
  const qaJson=await okRes.json();
  assert.equal(typeof qaJson.base.chroma,'number');
  assert.equal(typeof qaJson.current.noise,'number');
  assert.equal((await fetch(url+`/qa?id=${p.id}&f=1&v=refine&x=2&y=0.5`)).status,400);
  assert.equal((await fetch(url+`/qa?id=${p.id}&f=1&v=refine`)).status,400);
  const i18nRes=await fetch(url+'/i18n.js');
  assert.equal(i18nRes.status,200);
  assert.match(i18nRes.headers.get('content-type'),/javascript/);
  const refRes=await fetch(url+'/reference.js');
  assert.equal(refRes.status,200);
  assert.match(refRes.headers.get('content-type'),/javascript/);
});
test('Refine honors 16-bit mask opacity and leaves unmasked edges alone',async t=>{
  const {root}=await setup(t);
  const width=32,height=32,raw={width,height,channels:3};
  const rgb=new Uint16Array(width*height*3).fill(24000);
  const mask=new Uint16Array(width*height*4);
  for(let i=0;i<width*height;i++){
    if(i%width>=16)rgb.fill(40000,3*i,3*i+3);
    if(i<width*height/2)mask[4*i+3]=65535;
  }
  await sharp(rgb,{raw}).toColourspace('rgb16').withIccProfile('srgb')
    .tiff({compression:'lzw'}).toFile(join(root,'source.tif'));
  await sharp(rgb,{raw}).toColourspace('rgb16').png().toFile(join(root,'smooth.png'));
  await sharp(mask,{raw:{...raw,channels:4}}).toColourspace('rgb16').png().toFile(join(root,'edges.png'));
  const output=await compose16(root,join(root,'out.tif'),{mix:0,edges:29});
  const data=await sharp(output).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer();
  const pixels=new Uint16Array(data.buffer,data.byteOffset,data.length/2);
  assert.ok(pixels[3*(width*8+16)]>41000);
  assert.equal(pixels[3*(width*24+16)],40000);
});
test('Studio bilingual i18n dictionary stays in sync across zh and en',()=>{
  const zhKeys=Object.keys(dict.zh).sort(), enKeys=Object.keys(dict.en).sort();
  assert.deepEqual(zhKeys,enKeys);
  for(const id of Object.keys(presets))assert.ok(dict.en['preset_'+id],'missing preset_'+id);
  for(let i=0;i<groups.length;i++){
    assert.ok(dict.en['grp_'+i],'missing grp_'+i);
    for(const k of Object.keys(groups[i][1]))assert.ok(dict.en['tone_'+k],'missing tone_'+k);
  }
  const prev=getLang();
  try{
    setLang('en');
    assert.equal(t('diskFree',{n:42}),'42 GB free');
    setLang('zh');
    assert.equal(t('diskFree',{n:42}),'本机可用 42 GB');
  }finally{setLang(prev);}
});
