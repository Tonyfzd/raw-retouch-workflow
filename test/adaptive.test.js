import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {genres,reviewQa} from '../studio/ui/genres.js';
import {dict} from '../studio/ui/i18n.js';
import {presets,settings} from '../studio/ui/color.js';
import {exportRecipe,parseRecipe} from '../studio/ui/xmp.js';
import {ProfileStore} from '../studio/profile.js';
import {grade} from '../src/grade.js';
import {protectRegion,normalizeAdaptive} from '../studio/protect.js';
import {detailWeight} from '../studio/adaptive.js';

const categories=['astro','architecture','wildlife','macro'];
async function temp(t){
  const root=await mkdtemp(join(tmpdir(),'shibaraw-detail-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}

test('Genre-specific QA, looks, bilingual controls and profiles round-trip without fallback',async t=>{
  const store=new ProfileStore(await temp(t));
  for(const genre of categories){
    const {minEdge,maxEdge,maxDelta,maxChromaDelta}=genres[genre];
    const sample={delta:maxDelta,retained:minEdge,current:{chroma:maxChromaDelta},base:{chroma:0}};
    assert.deepEqual(reviewQa(genre,sample).flags,[]);
    assert.deepEqual(reviewQa(genre,{...sample,retained:maxEdge+1}).flags,['halo']);
    assert.deepEqual(reviewQa(genre,{...sample,retained:minEdge-1}).flags,['soft']);
    const [name,params]=presets[genre];
    assert.equal(grade(genre).look.name,name);
    for(const lang of ['en','zh']){
      assert.ok(dict[lang]['preset_'+genre]);
      assert.ok(dict[lang]['hint_'+genre]);
    }
    const recipe=parseRecipe(exportRecipe({genre,name,params}));
    assert.deepEqual(recipe.params,settings(params));
    assert.equal(recipe.genre,genre);
    assert.equal(store.save(recipe).genre,genre);
    const bundle=store.exportBundle(store.list().find(item=>item.name===name).id);
    assert.equal(store.importBundle({...bundle,name:name+' B'}).genre,genre);
  }
});

function weight(genre,patch){
  const rgb=new Uint16Array(patch.flatMap(y=>[y,y,y]));
  return detailWeight(rgb,12,9,genre);
}
test('Faint star clusters, a window mullion and diagonal strands survive better than isolated impulses',()=>{
  const impulse=[900,900,900,900,30000,900,900,900,900];
  const star=[950,2400,950,2400,7500,2400,950,2400,950];
  const mullion=[7000,25000,7000,7000,25000,7000,7000,25000,7000];
  const strand=[22000,17500,17500,17500,22000,17500,17500,17500,22000];
  for(const genre of Object.keys(genres)){
    for(const patch of [impulse,star,mullion,strand,Array(9).fill(0),Array(9).fill(65535)]){
      const w=weight(genre,patch);
      assert.ok(w>=0&&w<=1,genre+' weight out of range');
    }
    assert.equal(weight(genre,impulse),0,genre+' restored single hot pixel');
  }
  assert.ok(weight('astro',star)>.6);
  assert.ok(weight('architecture',mullion)>.8);
  assert.ok(weight('wildlife',strand)>.55);
  assert.ok(weight('macro',strand)>.55);
  assert.ok(weight('astro',star)>weight('night',star));
});

test('Low contrast grain is not mistaken for thin structural detail',()=>{
  let seed=32;
  const noise=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed>>>22)-512};
  for(const genre of categories){
    let gain=0;
    for(let n=0;n<512;n++)gain+=weight(genre,Array.from({length:9},()=>4000+noise()))**2;
    assert.ok(gain/512<.01,genre);
  }
});

test('Only valid explicit settings can request whole-frame processing',()=>{
  const adaptive={genre:'astro',level:'balanced'};
  for(const options of [{mode:'frame'},{mode:'frame',adaptive,radius:.2},
    {adaptive:null},{adaptive:{...adaptive,genre:'constructor'}},{adaptive:{...adaptive,level:'max'}}])
    assert.throws(()=>normalizeAdaptive(options));
  assert.deepEqual(normalizeAdaptive({mode:'frame',adaptive}),adaptive);
  assert.equal(normalizeAdaptive({mode:'subject'}),undefined);
});

test('Color editor remembers genre when applying, undoing and saving a profile',async t=>{
  // Exercise editor commands without starting a browser or writing a user profile.
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:{addEventListener(){}}});
  t.after(()=>{if(prior)Object.defineProperty(globalThis,'document',prior);else delete globalThis.document});
  const {gradePage,toneCommand}=await import('../studio/ui/editor.js');
  const saved=[];
  const profile={id:'example',name:'Test',genre:'macro',params:presets.macro[1]};
  const opts={
    f:{id:1,analysis:{},choice:'original',versions:{original:{}},name:'trial.tif'},
    id:'test',state:{genre:'general',profiles:[profile]},engines:{original:'Original'},
    photo:()=>'',icon:()=>'',btn:(_,text)=>text,esc:s=>s,render(){},toast(){},
    ask:async()=>'Saved',action:async(op,args)=>{assert.equal(op,'saveProfile');saved.push(args.profile)}
  };
  const html=gradePage(opts);
  for(const genre of categories)assert.ok(html.includes(dict.zh['preset_'+genre]));
  await toneCommand('preset','architecture');
  await toneCommand('applyProfile',profile.id);
  await toneCommand('saveProfile');
  await toneCommand('undo');
  await toneCommand('saveProfile');
  await toneCommand('redo');
  await toneCommand('saveProfile');
  assert.deepEqual(saved.map(p=>p.genre),['macro','architecture','macro']);
  assert.deepEqual(saved[1].params,settings(presets.architecture[1]));
  assert.equal(opts.state.genre,'general');
});

test('Full-frame and manual detail blending keep 16-bit RGB, ICC, dimensions and unmasked pixels',async t=>{
  const dir=await temp(t),width=320,height=240;
  const render=async (name,background)=>{
    const file=join(dir,name+'.tif');
    await sharp({create:{width,height,channels:3,background}}).toColourspace('rgb16')
      .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
    return file;
  };
  const source=await render('source','#211f23'),clean=await render('clean','#151218');
  const profile=(await sharp(source).metadata()).icc;
  const read=async path=>{
    const m=await sharp(path).metadata();
    assert.deepEqual([m.width,m.height,m.channels,m.depth],[width,height,3,'ushort']);
    assert.ok(m.icc.equals(profile));
    const buf=await sharp(path,{ignoreIcc:true}).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer();
    return new Uint16Array(buf.buffer,buf.byteOffset,buf.byteLength/2);
  };
  const original=await read(source),smooth=await read(clean),i=(width*120+160)*3;
  const run=async (level,options)=>{
    const file=join(dir,level+(options.mode||'circle')+'.tif');
    await protectRegion(source,clean,file,{...options,adaptive:{genre:'macro',level}});
    return read(file);
  };
  const a=await run('light',{mode:'frame'}),b=await run('balanced',{mode:'frame'}),c=await run('strong',{mode:'frame'});
  assert.ok(smooth[i]<=c[i]&&c[i]<=b[i]&&b[i]<a[i]&&a[i]<original[i]);
  const masked=await run('light',{center:[.5,.5],radius:.2});
  assert.equal(masked[i],a[i]);
  assert.deepEqual(masked.slice(0,3),smooth.slice(0,3));
});
