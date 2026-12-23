import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { protectRegion, normalizeRegions } from '../studio/protect.js';
import sharp from 'sharp';
import { installed, probabilityMask, size, verify } from '../subject/model.js';
import { edgeLift } from '../studio/edge-lift.js';
import { hash } from '../studio/process.js';
import { serve } from '../studio/server.js';

test('Subject detection rejects corrupt weights, blank, non-finite and full-frame maps',()=>{
  assert.throws(()=>verify(Buffer.alloc(size)),/checksum/);
  const scores=new Float32Array(320*320);
  for(const v of [.01,1,NaN,Infinity]){
    scores.fill(v);
    scores[0]=0;
    assert.throws(()=>probabilityMask(scores),/Uncertain/);
  }
  scores.fill(.01);
  scores.fill(.97,0,320*80);
  const {bytes,coverage}=probabilityMask(scores);
  assert.equal(coverage,25);
  assert.equal(bytes[100],255);
  assert.equal(bytes.at(-1),0);
});

test('Edge lift ignores isolated noise, respects channel limits and responds to a reliable gradient',()=>{
  const a=new Uint16Array(27).fill(3000);
  a.fill(51000,12,15);
  assert.equal(edgeLift(a,12,9,2),0);
  a.fill(3100,12,15);
  a.fill(3400,15,18);
  assert.equal(edgeLift(a,12,9,2),0);
  a.fill(50000,15,18);
  a.fill(30000,12,15);
  const light=edgeLift(a,12,9,1),moderate=edgeLift(a,12,9,2);
  assert.ok(light>0 && moderate>light && moderate<=1280);
  a[12]=65535;
  assert.equal(edgeLift(a,12,9,2),0);
});

async function fixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'subject-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const {server,url,book}=await serve(root,{port:0});
  t.after(()=>server.close());
  const file=join(root,'test.tif');
  const drawing=Buffer.from('<svg width="640" height="420" xmlns="http://www.w3.org/2000/svg"><rect width="640" height="420" fill="#cadfec"/><ellipse cx="300" cy="230" rx="138" ry="95" fill="#b05535"/><ellipse cx="290" cy="110" rx="75" ry="52" fill="#b05535"/><circle cx="310" cy="108" r="18"/><path d="M355 90L420 115L355 130Z" fill="#d99431"/></svg>');
  await sharp(drawing).toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  const before=await hash(file);
  const p=book.create('Test');
  book.add(p,[{file,name:'test.tif'}]);
  await book.drain();
  const act=async(op,args)=>{
    book.action(p,{op,frame:1,...args});
    await book.drain();
    const j=p.jobs.at(-1);
    assert.equal(j.status,'done',j.error);
    return j.engine;
  };
  await act('trial',{engines:['local']});
  await act('mark',{choice:'local',mark:'edit'});
  return {p,f:p.items[0],act,book,url,before,file};
}

test('Adaptive jobs freeze the genre, distinguish levels and keep the original selection',async t=>{
  const {p,f,act,book,file,before}=await fixture(t);
  const opts={mode:'frame',base:'local',adaptive:{genre:'astro',level:'balanced'}};
  const key=await act('protect',opts);
  const count=p.jobs.length;
  book.action(p,{op:'protect',frame:1,...opts});
  assert.equal(p.jobs.length,count);
  opts.adaptive.genre='architecture';
  const second=await act('protect',opts);
  const third=await act('protect',{...opts,adaptive:{...opts.adaptive,level:'light'}});
  assert.equal(new Set([key,second,third]).size,3);
  assert.equal(f.versions[key].qa.protection.adaptive.genre,'astro');
  assert.equal(f.versions[second].qa.protection.adaptive.genre,'architecture');
  assert.equal(f.versions[third].qa.protection.adaptive.level,'light');
  assert.equal(f.choice,'local');
  assert.equal(await hash(file),before);
});

test('Manual adaptive sharpening remains available offline, validates options and keeps the original choice',async t=>{
  const {p,f,act,book,file,before}=await fixture(t);
  const args={base:'local',center:[.5,.5],radius:.2};
  for(const bad of [
    {strength:-1},{strength:3},{strength:'1'},{mode:'other'},{mode:'subject',center:null}
  ])
    assert.throws(()=>book.action(p,{op:'protect',frame:1,...args,...bad}));
  const circle={center:[.5,.5],radius:.2};
  const submit=opts=>book.action(p,{op:'protect',frame:1,base:'local',...opts});
  for(const [regions,reason] of [
    [[],/Invalid protection regions/],
    [Array(25).fill(circle),/Invalid protection regions/],
    [[{...circle,op:'subtract'}],/Manual mode requires/],
    [[{...circle,op:'xor'}],/Invalid protection region/],
    [[circle,{...circle,center:[1.1,.5]}],/Invalid protection region/],
    [[{...circle,radius:NaN}],/Invalid protection region/]
  ]) assert.throws(()=>submit({regions}),reason);
  assert.throws(()=>submit({...circle,regions:[circle]}),/Conflicting region/);
  assert.equal(normalizeRegions({regions:Array(24).fill(circle)}).length,24);
  if(!installed())assert.throws(()=>book.action(p,{op:'protect',frame:1,base:'local',mode:'subject'}),/setup:subject/);
  const key=await act('protect',{...args,strength:1});
  const count=p.jobs.length;
  submit({strength:1,regions:[circle]});
  assert.equal(p.jobs.length,count);
  assert.equal(f.versions[key].qa.protection.strength,1);
  assert.equal(f.versions[key].qa.subject,undefined);
  assert.equal(f.choice,'local');
  assert.equal(await hash(file),before);

  // Multiple additive circles + subtractive erasure in manual mode
  const multi=await act('protect',{
    base:'local',strength:0,
    regions:[
      {center:[.25,.5],radius:.18,op:'add'},
      {center:[.75,.5],radius:.18,op:'add'},
      {center:[.25,.5],radius:.08,op:'subtract'}
    ]
  });
  assert.equal(f.versions[multi].qa.protection.regions.length,3);
  assert.equal(await hash(file),before);
});

test('Ordered region edits blend distinct 16-bit inputs, feather boundaries and restore erased detail',async t=>{
  const root=await mkdtemp(join(tmpdir(),'blend-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const make=async (name,background)=>{
    const path=join(root,name+'.tif');
    await sharp({create:{width:640,height:420,channels:3,background}})
      .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(path);
    return path;
  };
  const original=await make('original','#edbcaf'),clean=await make('clean','#222835');
  const output=join(root,'out.tif');
  const add={center:[.5,.5],radius:.4};
  const erase={...add,radius:.25,op:'subtract'};
  const restore={...add,radius:.1};
  await protectRegion(original,clean,output,{regions:[add,erase,restore]});
  const readPx=async pth=>{
    const {data,info}=await sharp(pth,{ignoreIcc:true}).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer({resolveWithObject:true});
    const u=new Uint16Array(data.buffer,data.byteOffset,data.byteLength/2);
    return (x,y)=>{const i=(y*info.width+x)*3;return [u[i],u[i+1],u[i+2]];};
  };
  const light=(await readPx(original))(0,0),dark=(await readPx(clean))(0,0);
  const out=await readPx(output);
  assert.notDeepEqual(light,dark);
  assert.deepEqual(out(320,210),light);
  assert.deepEqual(out(380,210),dark);
  assert.deepEqual(out(432,210),light);
  assert.ok(out(467,210).every((v,i)=>v>dark[i]&&v<light[i]));
  assert.deepEqual(out(500,210),dark);
  const reversed=join(root,'reversed.tif');
  await protectRegion(original,clean,reversed,{regions:[add,restore,erase]});
  assert.deepEqual((await readPx(reversed))(320,210),dark);
});

test('Benchmark worker refuses an existing output directory before writing',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bench-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const script=join(import.meta.dirname,'../scripts/v11-subject-bench.js');
  const result=spawnSync(process.execPath,[script,'--worker','--stage','protect','--out',root,script,script],{encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/EEXIST/);
});

test('Real CPU inference, multi-add and subtract edits, mask preview and grade survive a cache pass',
  {skip:installed()?false:'Opt in with npm run setup:subject'},async t=>{
    const {p,f,act,book,url,file,before}=await fixture(t);
    const opts={mode:'subject',base:'local',strength:1};
    const ai=await act('protect',opts);
    const combined=await act('protect',{...opts,center:[.1,.1],radius:.1});
    assert.notEqual(ai,combined);
    assert.equal(f.choice,'local');
    assert.equal(f.versions[ai].qa.subject.model,'u2netp');
    const mask=async key=>{
      const r=await fetch(url+'/photo?id='+p.id+'&type=mask&f=1&v='+key);
      assert.equal(r.headers.get('content-type'),'image/png');
      return sharp(Buffer.from(await r.arrayBuffer())).greyscale().raw().toBuffer();
    };
    const first=await mask(ai),second=await mask(combined);
    assert.ok(first[230*640+300]>220);
    assert.ok(first[42*640+64]<10);
    assert.equal(second[42*640+64],255);
    assert.ok(second.every((v,i)=>v>=first[i]));

    // A lone eraser must not be saved as a legacy additive circle.
    const erase={center:[300/640,230/420],radius:.08,op:'subtract'};
    const erased=await act('protect',{...opts,regions:[erase]});
    const reduced=await mask(erased);
    assert.deepEqual(f.versions[erased].qa.protection.regions,[erase]);
    assert.equal(reduced[230*640+300],0);
    assert.ok(reduced.every((v,i)=>v<=first[i]));
    assert.equal(reduced[108*640+310],first[108*640+310]);
    const foreground=reduced.reduce((count,v)=>count+Number(v>=128),0);
    assert.equal(f.versions[erased].qa.subject.coverage,Math.round(1000*foreground/reduced.length)/10);
    assert.equal(f.choice,'local');

    // Multi-region AI refinement: add two missed corners AND erase a center patch
    const refined=await act('protect',{
      ...opts,
      adaptive:{genre:'wildlife',level:'balanced'},
      regions:[
        {center:[.1,.1],radius:.1,op:'add'},
        {center:[.9,.1],radius:.1,op:'add'},
        erase
      ]
    });
    const third=await mask(refined);
    assert.equal(f.versions[refined].qa.protection.adaptive.genre,'wildlife');
    assert.equal(third[42*640+64],255);
    assert.equal(third[42*640+576],255);
    assert.equal(third[230*640+300],0);
    assert.ok(f.versions[refined].qa.protection.regions.length===3);

    const grade=await act('grade',{base:combined,params:{exposure:10}});
    await act('mark',{choice:grade});
    await book.clearCache(p);
    assert.ok(!f.versions[ai]);
    assert.ok(!f.versions[refined]);
    assert.ok(f.versions.local);
    assert.deepEqual(await mask(combined),second);
    assert.equal(await hash(file),before);
  });
