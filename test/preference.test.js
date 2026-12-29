import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Book} from '../studio/book.js'
import {serve} from '../studio/server.js'
import {settings} from '../studio/ui/color.js'
import {optimize} from '../studio/ui/assistant.js'
import {makePreference,preferenceSummary,personalize,comparisonOptions,closestLook} from '../studio/ui/preference.js'

test('a vote stores only winning values on differing controls, including zero',()=>{
 const vote=makePreference('portrait',{temperature:0,contrast:10,cropZoom:2,shadowHue:130},
   {temperature:16,contrast:10,cropZoom:8,shadowHue:230})
 assert.deepEqual(vote,{genre:'portrait',values:{temperature:0}})
 for(const pair of [
   ['bogus',{contrast:4},{}],['portrait',{cropZoom:5},{}],['general',{temperature:101},{}],
   ['general',{temperature:2.5},{}],['general',{},null],['general',{filename:'invalid'},{}]
 ])assert.throws(()=>makePreference(...pair))
})

test('preference survives reopening, replaces per frame, stays independent of delivery and can be withdrawn',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'shiba-vote-'))
 t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
 const b=new Book(dir),p=b.create('private-project')
 const f={id:1,name:'private.jpg',source:join(dir,'private.jpg'),choice:'original',analysis:{},versions:{},mark:'hold'}
 p.items.push(f)
 const vote={op:'setPreference',frame:1,genre:'general',preferred:{contrast:12},other:{}}
 b.action(p,vote)
 assert.throws(()=>b.action(p,{...vote,preferred:{}}))
 assert.equal(f.preference.values.contrast,12)
 b.action(p,{...vote,genre:'landscape',preferred:{temperature:-16}})
 assert.equal(f.choice,'original')
 assert.equal(f.mark,'hold')
 assert.deepEqual(p.jobs,[])
 assert.equal(preferenceSummary([p],'general').count,0)
 assert.equal(b.view(p).items[0].preferenceGenre,'landscape')
 assert.equal(b.view(p).items[0].preference,undefined)
 const {server,book,url}=await serve(dir,{port:0})
 try{
   const read=async()=>await (await fetch(url+'/taste?genre=landscape')).json()
   const taste=await read()
   assert.deepEqual(taste.preferences,{count:1,targets:{temperature:{value:-16,n:1}}})
   assert.equal(taste.samples,0)
   assert.doesNotMatch(JSON.stringify(taste),/private/)
   const project=book.data.projects[0]
   book.action(project,{op:'mark',frame:1,mark:'skip'})
   assert.equal((await read()).preferences.count,0)
   assert.throws(()=>book.action(project,vote))
   book.action(project,{op:'mark',frame:1,mark:'hold'})
   assert.equal((await read()).preferences.count,1)
   book.action(project,{op:'clearPreference',frame:1})
   assert.deepEqual((await read()).preferences,{count:0,targets:{}})
   assert.equal(new Book(dir).data.projects[0].items[0].preference,undefined)
 }finally{server.closeAllConnections();server.close()}
})

test('sparse medians isolate genres and cap adjustment without changing unrelated controls',()=>{
 const frame=(values,genre='general')=>({preference:{genre,values}})
 const summary=preferenceSummary([{items:[frame({temperature:12,exposure:160}),frame({temperature:18})]},
   {items:[frame({temperature:-100,contrast:88}),frame({temperature:-90},'portrait')]}],'general')
 assert.equal(summary.count,3)
 assert.deepEqual(summary.targets.temperature,{value:12,n:3})
 const params=settings({cropZoom:12,straighten:-7,vibrance:17})
 assert.deepEqual(personalize(params,summary),{...params,temperature:7,contrast:12,exposure:6})
 assert.equal(params.temperature,0)
 const options=[0,4,12].map(temperature=>({params:settings({temperature})}))
 assert.equal(closestLook(options,summary),2)
 assert.equal(closestLook(options.slice(0,2),{count:1,targets:{temperature:{value:2,n:1}}}),null)
 assert.equal(closestLook(options),null)
})

test('compare rejected rounds, keep framing fixed, deduplicate and discard unrelated bases',async()=>{
 const params=settings({cropZoom:10})
 const result=await optimize({params,rounds:2,render:()=>({stats:{blackPct:1,whitePct:0,contrast:28}}),
   proposal:()=>({delta:{temperature:12}}),review:()=>({preferCandidate:false,delta:{temperature:6}})})
 assert.equal(result.kept,0)
 const d={params:{...params,cropZoom:7},base:'original',genre:null,
   assistantResult:{...result,base:'original',genre:null,scope:'full'}}
 const {options,current}=comparisonOptions(d)
 assert.equal(current,0)
 assert.deepEqual(options.map(o=>o.params.temperature),[0,12,6])
 assert.ok(options.every(o=>o.params.cropZoom===7))
 assert.equal(comparisonOptions({...d,base:'local'}).options.length,1)
})

test('one-click personalization is opt-in and cannot bypass highlight rejection',async()=>{
 const options={params:settings(),rounds:1,proposal:()=>({delta:{contrast:4}}),
   render:p=>({stats:{blackPct:0,whitePct:0,contrast:28},highlights:{width:4,height:4,
     data:new Uint8ClampedArray(64).fill(p.temperature?255:120)}}),
   review:()=>({preferCandidate:true,delta:{}})}
 const defaults=await optimize(options)
 assert.equal(defaults.params.contrast,4)
 assert.equal(defaults.params.temperature,0)
 const preferences={count:1,targets:{temperature:{value:32,n:1}}}
 const guarded=await optimize({...options,preferences})
 assert.equal(guarded.params.temperature,0)
 assert.equal(guarded.alternatives.length,1)
 const safe=await optimize({...options,preferences,render:()=>options.render(settings())})
 assert.equal(safe.params.temperature,11)
 assert.equal(safe.params.contrast,4)
})
