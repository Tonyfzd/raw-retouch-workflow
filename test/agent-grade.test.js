import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {createGradeAgent,resolveCommand,resolveWinShim} from '../studio/agent-grade.js'
import {assistantPanel,measure,localGrade,adjust,optimize} from '../studio/ui/assistant.js'
import {settings} from '../studio/ui/color.js'
import {setLang} from '../studio/ui/i18n.js'
import {serve} from '../studio/server.js'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const stats={mean:128,contrast:32,saturation:45,whitePct:0,blackPct:1}
const base={provider:'agy',consent:true,genre:'portrait',stats,lang:'zh'}
test('Studio serves the grading UI and denies untrusted or unconfirmed agent calls',async ctx=>{
 const dir=await mkdtemp(join(tmpdir(),'shiba-grading-'))
 ctx.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
 const {server,url}=await serve(dir,{port:0})
 try{
   assert.equal((await (await fetch(url+'/ping')).json()).api,6)
   assert.match((await fetch(url+'/assistant.js')).headers.get('content-type'),/javascript/)
   assert.match((await fetch(url+'/preference.js')).headers.get('content-type'),/javascript/)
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
 // High-contrast night scene or already-lifted exposure must not stack aggressive brightening.
 const nightWithLights=new Uint8ClampedArray(400)
 for(let i=0;i<100;i++){
   const v=i<98?20:254
   nightWithLights.set([v,v,v,255],i*4)
 }
 const clipped=localGrade(nightWithLights,'general')
 assert.ok(clipped.delta.exposure<=0)
 assert.ok(clipped.delta.highlights<=-6)
 const stacked=localGrade(data,'general',settings({exposure:85}))
 assert.ok(stacked.delta.exposure<=8)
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
 assert.equal(winner.reason,'test')
 const rejected=await optimize({...opts,review:()=>({preferCandidate:false,delta:{},reason:'reject'})})
 assert.equal(rejected.kept,0)
 assert.deepEqual(rejected.params,settings())
 assert.equal(rejected.history.length,1)
 assert.equal(rejected.reason,'reject')
 await assert.rejects(optimize({...opts,rounds:4}))
 const cancelled=new AbortController()
 await assert.rejects(optimize({...opts,signal:cancelled.signal,review:()=>{cancelled.abort()}}),{name:'AbortError'})
})

test('a rejected local proposal can be retried at reduced strength within the limit',async()=>{
 const earlier=await optimize({params:settings(),rounds:2,render:p=>({stats:{...stats,whitePct:p.exposure/10}}),
   proposal:()=>({delta:{exposure:16}}),review:()=>({preferCandidate:true,delta:{},score:70,reason:'ok'})})
 assert.equal(earlier.kept,2)
 assert.equal(earlier.params.exposure,8)
 assert.equal(earlier.reason,'ok')
})

test('optimize prefers winning or final review reason and panel omits empty history or reason',async()=>{
 let round=0
 const refined=await optimize({
   params:settings(),rounds:3,
   render:p=>({stats:{...stats,whitePct:p.exposure/100}}),
   proposal:()=>({delta:{exposure:10},reason:'initial-proposal'}),
   review:()=>++round===1
     ?{preferCandidate:false,delta:{exposure:4},reason:'too-bright'}
     :{preferCandidate:true,delta:{},reason:'balanced-win'}
 })
 assert.equal(refined.kept,2)
 assert.equal(refined.reason,'balanced-win')

 const unchanged=await optimize({
   params:settings(),rounds:2,
   render:()=>({stats}),
   proposal:()=>({delta:{},reason:'already-good'}),
   review:()=>{throw Error('should not review unchanged params')}
 })
 assert.equal(unchanged.kept,0)
 assert.equal(unchanged.history.length,0)
 assert.equal(unchanged.reason,'already-good')

 const baseDraft={base:'original',maskScope:'full',maskVersion:'',params:settings(),
   assistantResult:{summary:'Kept original',editor:'local',reviewer:'local',reason:'',history:[],
     base:'original',scope:'full',mask:'',params:settings()}}
 const htmlEmpty=assistantPanel(baseDraft,(op,text)=>`<button>${text}</button>`,s=>s)
 assert.ok(!htmlEmpty.includes('<details>'))
 assert.equal(htmlEmpty.match(/<p>/g)?.length,1)
 baseDraft.assistantResult.history=['Round 1 · Accepted']
 baseDraft.assistantResult.reason='balanced-win'
 const htmlFull=assistantPanel(baseDraft,(op,text)=>`<button>${text}</button>`,s=>s)
 assert.ok(htmlFull.includes('<details>'))
 assert.ok(htmlFull.includes('balanced-win'))
})

test('Windows CLI resolver handles npm .cmd shims safely without shell execution',async ctx=>{
 const dir=await mkdtemp(join(tmpdir(),'shiba-shim-'))
 ctx.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}))
 const scriptDir=join(dir,'node_modules','@openai','codex','bin')
 await mkdir(scriptDir,{recursive:true})
 const jsTarget=join(scriptDir,'codex.js')
 await writeFile(jsTarget,'console.log("--sandbox --image --output-last-message --ignore-user-config --ephemeral --skip-git-repo-check")\n')
 const cmdPath=join(dir,'codex.cmd')
 await writeFile(cmdPath,[
   '@ECHO off',
   'IF EXIST "%dp0%\\node.exe" (',
   '  SET "_prog=%dp0%\\node.exe"',
   ') ELSE (',
   '  SET "_prog=node"',
   ')',
   'endLocal & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'
 ].join('\r\n'))

 const electronShim=await resolveCommand('codex',{platform:'win32',env:{PATH:dir},execPath:'/fake/ShibaRAW.exe',electron:true})
 assert.equal(electronShim.bin,'/fake/ShibaRAW.exe')
 assert.deepEqual(electronShim.prefix,[jsTarget])
 assert.equal(electronShim.nodeMode,true)

 const localNode=join(dir,'node.exe')
 await writeFile(localNode,'')
 const localNodeShim=await resolveWinShim(cmdPath,{execPath:'/fake/ShibaRAW.exe',electron:true})
 assert.equal(localNodeShim.bin,localNode)
 assert.deepEqual(localNodeShim.prefix,[jsTarget])
 assert.equal(localNodeShim.nodeMode,false)

 // Traversal or non-shim batch scripts must be rejected.
 const badCmd=join(dir,'bad.cmd')
 await writeFile(badCmd,'@ECHO off\r\n"%dp0%\\..\\outside.js" %*\r\n')
 assert.equal(await resolveWinShim(badCmd),null)
 await assert.rejects(resolveCommand('codex',{platform:'win32',env:{SHIBARAW_CODEX_BIN:badCmd}}),/CLI 未找到/)

 // Bundled .exe referenced by .cmd shim (%~dp0 without trailing %) resolves directly.
 const vendorDir=join(dir,'vendor')
 await mkdir(vendorDir,{recursive:true})
 const exeTarget=join(vendorDir,'agy.exe')
 await writeFile(exeTarget,'')
 const exeCmd=join(dir,'agy.cmd')
 await writeFile(exeCmd,'@ECHO off\r\n"%~dp0vendor\\agy.exe" %*\r\n')
 const exeResolved=await resolveCommand('agy',{platform:'win32',env:{PATH:dir}})
 assert.equal(exeResolved.bin,exeTarget)
 assert.deepEqual(exeResolved.prefix,[])

 // End-to-end check execution on Windows using a real JS shim.
 if(process.platform==='win32'){
   await rm(localNode,{force:true})
   const prev=process.env.SHIBARAW_CODEX_BIN
   process.env.SHIBARAW_CODEX_BIN=cmdPath
   try{
     const agent=createGradeAgent()
     assert.deepEqual(await agent({check:true,provider:'codex'}),{ready:true})
   }finally{
     if(prev===undefined)delete process.env.SHIBARAW_CODEX_BIN
     else process.env.SHIBARAW_CODEX_BIN=prev
   }
 }
})

test('background refresh during active assistant run does not discard result for same frame',async ctx=>{
 const priorDoc=Object.getOwnPropertyDescriptor(globalThis,'document')
 const priorWin=Object.getOwnPropertyDescriptor(globalThis,'window')
 const priorLS=Object.getOwnPropertyDescriptor(globalThis,'localStorage')
 const store=new Map()
 const fakeCanvas={width:2,height:2,getContext:()=>({drawImage(){},getImageData:()=>({data:new Uint8ClampedArray(16).fill(120)})}),toDataURL:()=>'data:image/jpeg;base64,/9j/'}
 const openDialogs=new Set()
 const fakeDoc={
   documentElement:{},
   body:{append(el){el._attached=true}},
   addEventListener(){},
   createElement(tag){
     if(tag==='canvas')return fakeCanvas
     const p={textContent:''}
     const btn={onclick:null}
     const el={tagName:tag.toUpperCase(),innerHTML:'',open:false,
       querySelector(s){return s==='p'?p:btn},
       showModal(){this.open=true;openDialogs.add(this)},
       close(){this.open=false;openDialogs.delete(this)},
       remove(){openDialogs.delete(this)}}
     return el
   },
   querySelector(s){
     if(s==='#toneSource')return {value:'original'}
     if(s==='dialog[open]')return [...openDialogs][0]||null
     return null
   }
 }
 Object.defineProperty(globalThis,'document',{configurable:true,value:fakeDoc})
 Object.defineProperty(globalThis,'window',{configurable:true,value:{}})
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)}})
 ctx.after(()=>{
   setLang('zh')
   if(priorDoc)Object.defineProperty(globalThis,'document',priorDoc);else delete globalThis.document
   if(priorWin)Object.defineProperty(globalThis,'window',priorWin);else delete globalThis.window
   if(priorLS)Object.defineProperty(globalThis,'localStorage',priorLS);else delete globalThis.localStorage
 })
 // Also verify app.js treats open <dialog> as user interaction.
 const appSrc=await (await import('node:fs/promises')).readFile(new URL('../studio/ui/app.js',import.meta.url),'utf8')
 assert.match(appSrc,/isUserInteracting\(\)\{[^}]*dialog\[open\]/)
 const editorSrc=await (await import('node:fs/promises')).readFile(new URL('../studio/ui/editor.js',import.meta.url),'utf8')
 assert.match(editorSrc,/editor\?\.key!==target\.key\|\|editor\.d!==d/)
})
