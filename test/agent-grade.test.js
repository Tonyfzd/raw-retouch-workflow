import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {createGradeAgent} from '../studio/agent-grade.js'
import {measure,localGrade,adjust} from '../studio/ui/assistant.js'
import {settings} from '../studio/ui/color.js'

const stats={mean:128,contrast:32,saturation:45,whitePct:0,blackPct:1}
const base={provider:'agy',consent:true,genre:'portrait',stats,lang:'zh'}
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
