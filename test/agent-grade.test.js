import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {createGradeAgent} from '../studio/agent-grade.js'
import {measure,localGrade,adjust,optimize} from '../studio/ui/assistant.js'
import {settings} from '../studio/ui/color.js'
import {setLang} from '../studio/ui/i18n.js'
import {serve} from '../studio/server.js'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const stats={mean:128,contrast:32,saturation:45,whitePct:0,blackPct:1}
const base={provider:'agy',consent:true,genre:'portrait',stats,lang:'zh'}
test('Studio serves the grading UI and denies untrusted or unconfirmed agent calls',async ctx=>{
 const dir=await mkdtemp(join(tmpdir(),'shiba-grading-'))
 ctx.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
 const {server,url}=await serve(dir,{port:0})
 try{
   assert.equal((await (await fetch(url+'/ping')).json()).api,3)
   assert.match((await fetch(url+'/assistant.js')).headers.get('content-type'),/javascript/)
   for(const origin of ['http://other.invalid',url]){
     const res=await fetch(url+'/grade-agent',{method:'POST',headers:{origin,'X-Studio':'local'},body:JSON.stringify({...base,consent:false})})
     assert.equal(res.status,400)
     assert.match((await res.json()).error,origin===url?/Invalid grading request/:/Local requests only/)
   }
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
})
test('reference importer lives next to master looks and both assistant roles default to local',async ctx=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,'document')
 Object.defineProperty(globalThis,'document',{configurable:true,value:{documentElement:{},addEventListener(){}}})
 ctx.after(()=>{setLang('zh');if(prior)Object.defineProperty(globalThis,'document',prior);else delete globalThis.document})
 const {gradePage}=await import('../studio/ui/editor.js')
 for(const [lang,caption] of [['zh','导入参考作品'],['en','Import reference']]){
   setLang(lang)
   const html=gradePage({id:'test',f:{id:1,analysis:{},choice:'original',versions:{},name:'test.jpg'},
     state:{},engines:{original:'Original'},photo:()=>'',icon:()=>'',esc:s=>s,btn:(op,text)=>`<button data-do="${op}">${text}</button>`})
   const master=html.slice(html.indexOf('class="master-strip"'),html.indexOf('class="preset-track"'))
   assert.ok(master.includes(caption))
   assert.ok(master.includes('id="refInput"'))
   assert.equal(html.match(/data-do="tone-ref"/g).length,1)
   for(const id of ['gradeProvider','gradeReviewer'])assert.match(html.split('id="'+id+'"')[1].split('</select>')[0],/value="local" selected/)
 }
})
test('local grading preserves crop, constrains changes and protects intentional dark scenes',()=>{
 const data=new Uint8ClampedArray([30,30,30,255,80,80,80,255])
 assert.equal(measure(data).mean,55)
 const {delta}=localGrade(data,'astro')
 assert.ok(delta.exposure<=8)
 const out=adjust(settings({contrast:99,cropZoom:10}),delta)
 assert.equal(out.contrast,100)
 assert.equal(out.cropZoom,10)
})
test('agent only receives validated metrics or a re-encoded bounded JPEG with no metadata',async()=>{
 const calls=[]
 const grade=createGradeAgent(async (...args)=>{
   calls.push(args)
   return '{"delta":{"contrast":3},"reason":"Gentle"}'
 })
 for(const invalid of [{consent:false},{image:'x'},{provider:'shell'},{file:'a'},{stats:{...stats,prompt:'hello'}},{provider:'codex'}]){
   await assert.rejects(grade({...base,...invalid}))
 }
 assert.equal(calls.length,0)
 assert.equal((await grade(base)).delta.contrast,3)
 assert.equal(calls[0][2],null)
 const image=await sharp({create:{width:8,height:8,channels:3,background:'red'}}).withMetadata().jpeg().toBuffer()
 await grade({...base,provider:'codex',image:image.toString('base64')})
 const metadata=await sharp(calls[1][2]).metadata()
 assert.equal(metadata.exif,undefined)
 assert.equal(metadata.width,8)
})
test('malformed, unbounded or non-color agent edits are rejected and lock is released',async()=>{
 const grade=createGradeAgent(async()=>answers.shift())
 const answers=['broken','{"delta":{"saturation":36},"reason":"x"}','{"delta":{"cropZoom":3},"reason":"x"}','{"delta":{},"reason":"ok"}']
 for(let i=0;i<3;i++)await assert.rejects(grade(base),/Invalid grading response/)
 assert.equal((await grade(base)).reason,'ok')
})

test('review compares two previews, rejects incomplete verdicts and never sends imagery for stats',async()=>{
 const image=(await sharp({create:{width:20,height:15,channels:3,background:'blue'}}).jpeg().toBuffer()).toString('base64')
 const verdict={preferCandidate:false,score:60,reason:'keep',delta:{}}
 const agent=createGradeAgent(async(id,prompt,buffer)=>{
   assert.match(prompt,/Independently compare/)
   if(id==='codex')assert.equal((await sharp(buffer).metadata()).width,640)
   else assert.equal(buffer,null)
   return JSON.stringify(verdict)
 })
 await assert.rejects(agent({...base,incumbent:{image,stats}}))
 assert.deepEqual(await agent({...base,incumbent:{stats}}),verdict)
 assert.deepEqual(await agent({...base,provider:'codex',image,incumbent:{image,stats}}),verdict)
 delete verdict.score
 await assert.rejects(agent({...base,incumbent:{stats}}),/Invalid grading response/)
})

test('bounded review keeps the winning round, refuses cumulative clipping and cancels before further work',async()=>{
 const opts={
   params:settings(),rounds:3,
   render:p=>({stats:{...stats,whitePct:p.exposure/10}}),
   proposal:()=>({delta:{exposure:8},reason:'test'}),
   review:()=>({preferCandidate:true,delta:{exposure:7},reason:'test'})
 }
 const winner=await optimize(opts)
 assert.equal(winner.kept,1)
 assert.equal(winner.params.exposure,8)
 assert.equal(winner.history.length,3)
 const rejected=await optimize({...opts,review:()=>({preferCandidate:false,delta:{},reason:'reject'})})
 assert.equal(rejected.kept,0)
 assert.deepEqual(rejected.params,settings())
 assert.equal(rejected.history.length,1)
 await assert.rejects(optimize({...opts,rounds:4}))
 const cancelled=new AbortController()
 await assert.rejects(optimize({...opts,signal:cancelled.signal,review:()=>{cancelled.abort()}}),{name:'AbortError'})
})

test('a rejected local proposal can be retried at reduced strength within the limit',async()=>{
 const earlier=await optimize({params:settings(),rounds:2,render:p=>({stats:{...stats,whitePct:p.exposure/10}}),
   proposal:()=>({delta:{exposure:16}}),review:()=>({preferCandidate:true,delta:{},score:70,reason:'ok'})})
 assert.equal(earlier.kept,2)
 assert.equal(earlier.params.exposure,8)
})
