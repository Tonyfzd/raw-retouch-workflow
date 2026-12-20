import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, realpath, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { parseCamera, resolveCameraDisplay, renderJpeg } from '../studio/frame.js';
import { hash } from '../studio/process.js';

async function project(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'studio-batch-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const book=new Book(root), p=book.create('PRIVATE_SESSION');
  for(const [width,height] of [[1440,960],[960,1440],[600,600]]){
    const name='PRIVATE_NAME_'+width+'.jpg', file=join(root,name);
    await sharp({create:{width,height,channels:3,background:'#6589aa'}})
      .withExif({IFD0:{Artist:'PRIVATE_AUTHOR',Make:'NIKON CORPORATION',Model:'NIKON Z f'},
        IFD3:{GPSLatitudeRef:'N',GPSLatitude:'10/1 20/1 30/1'}})
      .jpeg().toFile(file);
    book.add(p,[{name,file}]);
  }
  await book.drain();
  for(const f of p.items.slice(0,2))book.action(p,{op:'mark',frame:f.id,mark:'edit'});
  book.action(p,{op:'export'});
  await book.drain();
  assert.ok(book.inventory(p).every(r=>r.ready));
  return {root,book,p};
}

const request=()=>({op:'delivery',options:{sizes:[0,1080],border:true,info:true}});

test('framed and plain JPEGs rotate pixels before dropping EXIF orientation',async ()=>{
  const input=await sharp({create:{width:480,height:240,channels:3,background:'red'}})
    .composite([{input:{create:{width:240,height:240,channels:3,background:'blue'}},left:240,top:0}])
    .withMetadata({orientation:6}).jpeg().toBuffer();
  for(const border of [false,true]){
    const output=await renderJpeg(input,null,{}, {border,longEdge:360});
    const meta=await sharp(output).metadata();
    assert.deepEqual([meta.width,meta.height,meta.orientation],[180,360,undefined]);
    const pixel=async top=>sharp(output).extract({left:90,top,width:1,height:1}).raw().toBuffer();
    assert.ok((await pixel(90))[0]>240);
    assert.ok((await pixel(270))[2]>240);
  }
});

test('A queued delivery survives restart, uses only picks and publishes anonymous verified sRGB files',async t=>{
  const {root,book,p}=await project(t);
  const sources=()=>Promise.all(p.items.map(f=>hash(f.source)));
  const before=await sources();
  book.action(p,{op:'pause'});
  book.action(p,request());
  const restored=new Book(root), next=restored.project(p.id);
  restored.action(next,{op:'resume'});
  await restored.drain();
  assert.equal(next.jobs.at(-1).status,'done',next.jobs.at(-1).error);
  const dir=next.batches[0].dir;
  const manifest=await readFile(join(dir,'manifest.json'),'utf8');
  assert.doesNotMatch(manifest,/PRIVATE_|serialnumber|GPSLatitude|Artist/i);
  const files=(await readdir(dir,{recursive:true})).filter(n=>/\.jpg$/i.test(n));
  assert.equal(files.length,4);
  const dims=[];
  for(const name of files){
    const path=join(dir,name), m=await sharp(path).metadata();
    assert.doesNotMatch(name,/PRIVATE_/);
    assert.ok(m.icc&&!m.exif&&!m.iptc&&!m.xmp);
    assert.ok(manifest.includes(await hash(path)));
    dims.push(m.width+'x'+m.height);
  }
  assert.deepEqual(dims.sort(),['1080x720','1440x960','720x1080','960x1440']);
  assert.deepEqual(await sources(),before);
});

test('A changed selection cannot silently replace the approved batch',async t=>{
  const {book,p}=await project(t);
  book.action(p,request());
  book.action(p,{op:'mark',frame:1,mark:'skip'});
  await book.drain();
  assert.equal(p.batches.length,0);
  assert.notEqual(p.jobs.at(-1).status,'done');
});

test('Reject invalid specs, path injection and inconsistent base files',async t=>{
  const {book,p}=await project(t);
  for(const sizes of [[],[1080,1080],[2049],['../danger'],[null]]){
    assert.throws(()=>book.action(p,{op:'delivery',options:{sizes,border:false,info:false}}));
  }
  book.action(p,request());
  await writeFile(p.items[0].delivery.file,'broken');
  await book.drain();
  assert.equal(p.batches.length,0);
});

test('parseCamera strips repeated brand prefixes and 16-bit framed output has no premultiplied shadow halo',async t=>{
  assert.deepEqual(parseCamera('NIKON CORPORATION NIKON Z f'),{id:'nikon',brand:'Nikon',model:'Z f',recognized:true});
  assert.deepEqual(parseCamera('Canon Canon EOS R5'),{id:'canon',brand:'Canon',model:'EOS R5',recognized:true});
  assert.deepEqual(parseCamera('LEICA CAMERA AG LEICA Q3'),{id:'leica',brand:'Leica',model:'Q3',recognized:true});
  assert.deepEqual(parseCamera('SONY ILCE-7M4'),{id:'sony',brand:'SONY',model:'ILCE-7M4',recognized:true});
  assert.deepEqual(parseCamera('OM Digital Solutions OM-1'),{id:'om-system',brand:'OM System',model:'OM-1',recognized:true});
  assert.deepEqual(parseCamera('Phase One IQ4 150MP'),{id:'camera',brand:'',model:'Phase One IQ4 150MP',recognized:false});

  // Free icon & camera model overrides
  assert.deepEqual(
    resolveCameraDisplay({camera:''},{brandIcon:'auto',cameraLabel:'Leica M11-P'}),
    {iconId:'leica',brand:'Leica',model:'M11-P'}
  );
  assert.deepEqual(
    resolveCameraDisplay({camera:'NIKON CORPORATION NIKON Z f'},{brandIcon:'hasselblad',cameraLabel:'X2D 100C'}),
    {iconId:'hasselblad',brand:'Hasselblad',model:'X2D 100C'}
  );
  assert.deepEqual(
    resolveCameraDisplay({camera:'UnknownCam 9000'},{brandIcon:'auto',cameraLabel:''}),
    {iconId:'camera',brand:'',model:'UnknownCam 9000'}
  );
  assert.deepEqual(
    resolveCameraDisplay({camera:'NIKON CORPORATION NIKON Z f'},{brandIcon:'none',cameraLabel:'My Custom Cam'}),
    {iconId:'none',brand:'',model:'My Custom Cam'}
  );

  const root=await realpath(await mkdtemp(join(tmpdir(),'studio-frame-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const w=600,h=400;
  const raw16=new Uint16Array(w*h*3);
  for(let i=0;i<w*h;i++){
    raw16[i*3]=30000;
    raw16[i*3+1]=35000;
    raw16[i*3+2]=42000;
  }
  const src=join(root,'uniform16.tif');
  await sharp(raw16,{raw:{width:w,height:h,channels:3}})
    .pipelineColourspace('rgb16').toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(src);

  const jpeg=await renderJpeg(src,null,{camera:'NIKON CORPORATION NIKON Z f'},{longEdge:600,border:true,info:false});
  const {data,info}=await sharp(jpeg).raw().toBuffer({resolveWithObject:true});
  const ci=(Math.floor(info.height/2)*info.width+Math.floor(info.width/2))*info.channels;
  const baseR=data[ci],baseG=data[ci+1],baseB=data[ci+2];
  let maxExcess=0;
  for(let i=0;i<data.length;i+=info.channels){
    maxExcess=Math.max(maxExcess,data[i]-baseR,data[i+1]-baseG,data[i+2]-baseB);
  }
  assert.ok(maxExcess<=10,`expected clean shadow without bright halo ring, got maxExcess=${maxExcess}`);

  // Graphic emblem brands render cleanly without throwing
  for(const [brandIcon,cameraLabel] of [['leica','Q3'],['hasselblad','X2D 100C'],['camera','Custom Cam'],['xiaomi','14 Ultra']]){
    const out=await renderJpeg(src,null,{camera:'',exif:{focal:50,aperture:1.4,shutter:1/500,iso:100}},
      {longEdge:600,border:true,info:true,brandIcon,cameraLabel});
    const m=await sharp(out).metadata();
    assert.equal(m.width,600);
    assert.equal(m.height,400);
  }
});

test('Optional signature watermark validates SVG safety, overlays cleanly and keeps manifest private',async t=>{
  const {book,p}=await project(t);
  await assert.rejects(
    ()=>book.watermarks.save('bad.svg',Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))
  );
  await assert.rejects(
    ()=>book.watermarks.save('ext.svg',Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/x.png"/></svg>'))
  );
  const safeSvg=Buffer.from('<svg width="200" height="60" viewBox="0 0 200 60" xmlns="http://www.w3.org/2000/svg"><text x="10" y="42" font-size="32" fill="#ffffff">PRIVATE_SIG</text></svg>');
  await assert.rejects(()=>book.watermarks.save('mislabeled.png',safeSvg), /format mismatch/);
  const wm=await book.watermarks.save('PRIVATE_WATERMARK_NAME.svg',safeSvg);
  assert.equal(book.watermarks.list().length,1);

  book.action(p,{op:'delivery',options:{
    sizes:[1080],border:true,info:true,brandIcon:'leica',cameraLabel:'M11',
    watermark:{id:wm.id,position:'bottom-right',scale:20,opacity:85}
  }});
  await book.drain();
  assert.equal(p.jobs.at(-1).status,'done',p.jobs.at(-1).error);
  const manifest=await readFile(join(p.batches[0].dir,'manifest.json'),'utf8');
  assert.doesNotMatch(manifest,/PRIVATE_WATERMARK_NAME|[A-Z]:[\\/]/i);
  assert.ok(manifest.includes(wm.sha256));
  const m=await sharp(join(p.batches[0].dir,'1080','0001.jpg')).metadata();
  assert.equal(m.width,1080);
  assert.ok(m.icc&&!m.exif&&!m.xmp&&!m.iptc);
});
