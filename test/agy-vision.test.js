import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {agyVision} from '../studio/agy-vision.js'
import {createGradeAgent} from '../studio/agent-grade.js'
import {highlightRisk,optimize} from '../studio/ui/assistant.js'
import {settings} from '../studio/ui/color.js'

test('Antigravity vision requires a real preview pair, sends re-encoded pixels, never downgrades to statistics',async()=>{
 const stats={mean:20,contrast:20,saturation:10,whitePct:0,blackPct:0}
 const image=await sharp({create:{width:10,height:10,channels:3,background:'red'}}).withMetadata().jpeg().toBuffer()
 const data={provider:'agyVision',consent:true,genre:'landscape',lang:'zh',stats,image:image.toString('base64')}
 let calls=0
 const run=createGradeAgent(async (id,prompt,buffer)=>{
   calls++
   assert.equal(id,'agyVision')
   const meta=await sharp(buffer).metadata()
   assert.equal(meta.exif,undefined)
   assert.equal(meta.width,640)
   assert.match(prompt,/Independently compare/)
   return JSON.stringify({preferCandidate:false,score:75,reason:'keep',delta:{}})
 })
 await assert.rejects(run({...data,image:undefined}))
 await assert.rejects(run({...data,incumbent:{stats}}))
 await assert.rejects(run({...data,provider:'agy'}))
 assert.equal(calls,0)
 assert.equal((await run({...data,incumbent:{stats,image:data.image}})).score,75)
 assert.equal(calls,1)
})

test('ACP sends an image in plan mode and only returns complete session-matched text',async t=>{
 const cwd=await mkdtemp(join(tmpdir(),'shiba-acp-'))
 t.after(()=>rm(cwd,{recursive:true,force:true,maxRetries:4}))
 const path=join(cwd,'fake.cjs')
 await writeFile(path,`
 const send=x=>console.log(JSON.stringify(x))
 const test=process.env.TEST_MODE
 let plan=false
 require('node:readline').createInterface({input:process.stdin}).on('line',s=>{
   const {id,method,params}=JSON.parse(s),reply=result=>send({id,result})
   const chunk=(text,sessionId='ok',sessionUpdate='agent_message_chunk')=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,content:{type:'text',text}}}})
   if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{promptCapabilities:{image:test!=='missing'}}})
   if(method==='session/new')return reply({sessionId:'ok'})
   if(method==='session/set_mode'){plan=params.modeId==='plan';return reply({})}
   if(method==='session/prompt'){
     if(!plan||params.prompt[1].type!=='image'||params.prompt[1].data!=='AQID'||params.prompt[1].mimeType!=='image/jpeg')return process.exit(1)
     if(test==='timeout')return
     if(test==='tool')return chunk('bad','ok','tool_call')
     chunk('bad','other')
     chunk('bad','ok','agent_thought_chunk')
     chunk('one');chunk('two')
     reply({stopReason:test==='incomplete'?'cancelled':'end_turn'})
   }
 })`)
 const run=(mode,signal)=>agyVision({bin:process.execPath,prefix:[path]},
   {cwd,env:{...process.env,TEST_MODE:mode},signal,timeout:mode==='timeout'?350:4000},'inspect',Buffer.from([1,2,3]))
 assert.equal(await run('normal'),'onetwo')
 for(const mode of ['missing','incomplete','tool','timeout'])await assert.rejects(run(mode))
 const abort=new AbortController()
 const pending=run('cancel',abort.signal)
 abort.abort()
 await assert.rejects(pending)
})

test('RGB protection detects small bright patches across tile boundaries even when the global maximum was already high',()=>{
 const make=()=>({width:256,height:256,data:new Uint8ClampedArray(256*256*4).fill(105)})
 for(const [k,ch] of ['R','G','B'].entries()){
   const base=make(),next=make()
   for(let y=30;y<34;y++)for(let x=30;x<34;x++){
     const i=(y*256+x)*4
     base.data[i+(k+1)%3]=next.data[i+(k+1)%3]=255
     next.data[i+k]=253
   }
   assert.equal(highlightRisk(base,next),ch)
   assert.equal(highlightRisk(next,next),'')
   assert.equal(highlightRisk(next,base),'')
 }
 const base=make(),next=make()
 for(let p=0;p<6;p++)next.data[4*p*2200]=255
 assert.equal(highlightRisk(base,next),'R')
})

test('unsafe deltas are attenuated before review, no extra inference is spent on unsafe renders',async()=>{
 let calls=0
 const render=p=>{
   const data=new Uint8ClampedArray(32*32*4).fill(128)
   if(p.exposure>=8)for(let i=0;i<20;i++)data[i*4]=255
   return {stats:{blackPct:0,whitePct:0,contrast:25},highlights:{width:32,height:32,data}}
 }
 const result=await optimize({params:settings(),rounds:1,render,
   proposal:()=>({delta:{exposure:24}}),
   review:(_,frame)=>{calls++;assert.equal(frame.highlights.data[0],128);return {preferCandidate:true,reason:'ok',delta:{}}}})
 assert.equal(calls,1)
 assert.equal(result.params.exposure,6)
 assert.match(result.history[0],/R/)
})
