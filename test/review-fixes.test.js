import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { serve } from '../studio/server.js';
import { reviewVersion } from '../studio/process.js';
import { reviewQa } from '../studio/ui/genres.js';
import { quadGridHtml } from '../studio/ui/quad.js';
import { fromXmp, toXmp } from '../studio/ui/xmp.js';
import { settings } from '../studio/ui/color.js';

async function workspace(t) {
  const root=await mkdtemp(join(tmpdir(),'studio-review-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}
async function fixture(book,root,count=1,chart=false) {
  const p=book.create('Review');
  const files=[];
  for(let n=0;n<count;n++){
    const name=n+'.tif',file=join(root,name);
    const pixels=new Uint16Array(360*240*3);
    for(let y=0;y<240;y++)for(let x=0;x<360;x++){
      const marker=chart&&x>=246&&x<258&&y>=114&&y<126;
      pixels.set(marker?[64000,4000,2000]:[41373,36331,30126],(y*360+x)*3);
    }
    await sharp(pixels,{raw:{width:360,height:240,channels:3}})
      .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
    files.push({file,name});
  }
  book.add(p,files);
  await book.drain();
  const run=async(op,options={})=>{
    const result=book.action(p,{frame:1,op,...options});
    await book.drain();
    for(const job of p.jobs)assert.equal(job.status,'done',job.error);
    return result;
  };
  await run('trial',{engines:['original']});
  return {p,run,f:p.items[0]};
}
async function rgb(file) {
  const {data,info}=await sharp(file).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer({resolveWithObject:true});
  return {pixels:new Uint16Array(data.buffer,data.byteOffset,data.byteLength/2),...info};
}

test('16-bit straightening keeps every channel uniform to the corners, including offset crops',async t=>{
  const root=await workspace(t);
  const {f,run}=await fixture(new Book(root),root);
  const ref=(await rgb(f.versions.original.file)).pixels;
  for(const [straighten,cropZoom,cropX,cropY] of [[60,10,0,0],[-60,10,0,0],[150,0,50,-50],[-150,0,-50,50]]){
    await run('grade',{base:'original',params:{straighten,cropAspect:4,cropZoom,cropX,cropY}});
    const {file,qa}=Object.values(f.versions).at(-1);
    assert.equal(qa.grade.rotationVersion,2);
    const {pixels,width,height}=await rgb(file);
    assert.equal(width,height);
    assert.ok(width>140);
    for(let i=0;i<pixels.length;i++){
      if(Math.abs(pixels[i]-ref[i%3])>30)assert.fail('Unexpected sample at '+i+' for angle '+straighten);
    }
  }
});

test('asymmetric chart rotates the expected direction without shifting its centre',async t=>{
  const root=await workspace(t);
  const {f,run}=await fixture(new Book(root),root,1,true);
  for(const straighten of [60,-60]){
    await run('grade',{base:'original',params:{straighten}});
    const {pixels,width,height}=await rgb(Object.values(f.versions).at(-1).file);
    let n=0,x=0,y=0;
    for(let i=0;i<width*height;i++)if(pixels[3*i]>54000){n++;x+=i%width;y+=Math.floor(i/width);}
    assert.ok(n>115&&n<165);
    const angle=straighten*Math.PI/1800;
    assert.ok(Math.abs(x/n-width/2-72*Math.cos(angle))<2);
    assert.ok(Math.abs(y/n-height/2-72*Math.sin(angle))<2);
  }
});

test('masked batch skips absent or different masks and retains the chosen mask through cleanup and restart',async t=>{
  const root=await workspace(t),book=new Book(root);
  const {p,run,f}=await fixture(book,root,3);
  const version='protect-0123456789abcdef',mask={version,scope:'subject'};
  for(const item of p.items){
    await run('mark',{frame:item.id,choice:'original',mark:'edit'});
    await run('trial',{frame:item.id,engines:['local']});
    const key=item.id===2?'protect-aaaaaaaaaaaaaaaa':version;
    const v=item.versions[key]=item.versions.local;
    delete item.versions.local;
    v.qa.subject={coverage:50};
    if(item.id!==3){
      const data=Buffer.alloc(360*240);
      for(let i=0;i<data.length;i++)if(i%360<180)data[i]=255;
      await sharp(data,{raw:{width:360,height:240,channels:1}}).png().toFile(join(dirname(v.file),'subject.png'));
    }
  }
  const before=p.items.map(item=>Object.keys(item.versions));
  const params={exposure:80};
  assert.throws(()=>book.action(p,{frame:2,op:'grade',base:'original',params,mask}),/Matching mask/);
  assert.throws(()=>book.action(p,{op:'gradeBatch',params,mask:{scope:'invalid'}}),/Invalid grade/);
  assert.deepEqual(await run('gradeBatch',{params,mask}),{matched:1,skipped:[2,3]});
  for(const i of [1,2])assert.deepEqual(Object.keys(p.items[i].versions),before[i]);
  const choice=Object.keys(f.versions).at(-1);
  assert.deepEqual(f.versions[choice].qa.grade.mask,mask);
  const {pixels}=await rgb(f.versions[choice].file);
  assert.ok(pixels[90*3]>50000&&Math.abs(pixels[270*3]-41373)<30);
  await run('mark',{choice,mark:'edit'});
  await book.clearCache(p);
  const reopened=new Book(root),project=reopened.data.projects[0];
  assert.ok(project.items[0].versions[version]);
  reopened.action(project,{op:'grade',frame:1,params:{exposure:50},base:'original',mask:{...mask,scope:'background'}});
  await reopened.drain();
  assert.equal(project.jobs.at(-1).status,'done');
  const after=await rgb(Object.values(project.items[0].versions).at(-1).file);
  assert.ok(after.pixels[270*3]>45000&&Math.abs(after.pixels[90*3]-41373)<30);
});

test('cropped QA reports current patch only and excludes unaligned panes from linked zoom',async t=>{
  const root=await workspace(t);
  const {server,url,book}=await serve(root,{port:0});
  try{
    const {p,run,f}=await fixture(book,root);
    await run('grade',{base:'original',params:{cropZoom:20,exposure:100}});
    const key=Object.keys(f.versions).at(-1);
    const qa=f.versions[key].qa,base=f.versions.original.qa;
    assert.equal(qa.delta,null);
    assert.equal(qa.retained,null);
    assert.deepEqual(reviewQa('general',qa,base).unavailable,['luma','edge','chroma']);
    const res=await fetch(url+'/qa?id='+p.id+'&f=1&v='+key+'&x=0.5&y=0.5');
    assert.equal(res.status,200);
    const patch=await res.json();
    assert.equal(patch.cropped,true);
    assert.ok(Number.isFinite(patch.current.mean));
    for(const k of ['base','delta','retained'])assert.equal(patch[k],null);
    const slots=['original',key];
    const html=quadGridHtml({frame:{versions:{original:base,[key]:qa}},slots,allVersions:slots,zoom:2,
      labelOf:String,photoUrl:(_,mode,v)=>mode+'/'+v,reviewQaFn:reviewQa,genre:'general',t:String,esc:String});
    assert.ok(html.includes('crop/original')&&html.includes('view/'+key));
    assert.equal(html.match(/pannable/g).length,1);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('Photoshop return and further grades inherit crop geometry and still reject an unexpected resize',async t=>{
  const root=await workspace(t);
  const book=new Book(root,undefined,{photoshop:true,psRunner:async dir=>{
    for(const ext of ['psd','jpg'])await writeFile(join(dir,'natural.'+ext),'mock');
    await copyFile(join(dir,'source.tif'),join(dir,'natural.tif'));
  }});
  const {run,f}=await fixture(book,root);
  await run('grade',{base:'original',params:{cropZoom:20}});
  const version=Object.keys(f.versions).at(-1);
  await run('photoshop',{version});
  const base=f.photoshop.returned;
  assert.equal(f.versions[base].qa.psReturn.base,version);
  await run('grade',{base,params:{contrast:10}});
  for(const {qa} of [f.versions[base],Object.values(f.versions).at(-1)]){
    assert.deepEqual([qa.width,qa.height,qa.cropped,qa.delta,qa.retained],[288,192,true,null,null]);
  }
  await assert.rejects(reviewVersion(f,root,f.versions.original.file,{psReturn:{base:version}}),/Version size changed/);
});

test('Studio XMP restores framing and fine blends, respecting Adobe changes and ignoring invalid extensions',()=>{
  for(const mono of [1,30,49,50,99,100]){
    const s=settings({contrast:5,cropZoom:10,cropAspect:4,cropX:-34,cropY:19,straighten:60,mono,fade:15,shadowHue:150});
    const xml=toXmp(s);
    assert.deepEqual(fromXmp(xml).params,s);
    const standard=fromXmp(xml.replace('urn:shibaraw:grade:1','urn:unrelated')).params;
    assert.equal(standard.straighten,0);
    assert.equal(standard.mono,mono>=50?100:0);
    assert.equal(fromXmp(xml.replace('shiba:cropZoom="10"','shiba:cropZoom="999"')).params.cropZoom,0);
  }
  const xml=toXmp({mono:30,fade:2});
  assert.equal(fromXmp(xml).params.fade,2);
  assert.equal(fromXmp(xml.replace('ConvertToGrayscale="False"','ConvertToGrayscale="True"')).params.mono,100);
  assert.notEqual(fromXmp(xml.replace(/0,\s*1<\/rdf:li>/,'0, 12</rdf:li>')).params.fade,2);
});
