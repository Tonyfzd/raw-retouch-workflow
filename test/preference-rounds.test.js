import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {settings} from '../studio/ui/color.js'
import {personalize,reviewStyle} from '../studio/ui/preference.js'
import {assistantPanel,optimize,shadowRisk,decidePair} from '../studio/ui/assistant.js'
import {createGradeAgent} from '../studio/agent-grade.js'

test('assistantPanel formats control values while preserving raw data.value', () => {
  const params = { exposure: 15, contrast: -12 }
  const d = {
    base: 'raw-1',
    maskScope: 'full',
    maskVersion: 1,
    params,
    assistantResult: {
      base: 'raw-1',
      scope: 'full',
      mask: 1,
      params,
      summary: 'Balanced',
      editor: 'local',
      reviewer: 'local',
      history: ['Local review'],
      decisions: [
        { n: 1, params: { exposure: 15, contrast: -12 } },
        { n: 2, params: { exposure: -15 } }
      ]
    }
  }
  const html = assistantPanel(d, (id, label) => `<button data-id="${id}">${label}</button>`, s => String(s ?? ''))
  assert.match(html, /<data value="15">\+0\.15 EV<\/data>/)
  assert.match(html, /<data value="-15">-0\.15 EV<\/data>/)
  assert.match(html, /<data value="-12">-12<\/data>/)
})

const preferences={count:3,targets:{temperature:{value:-24,n:3},saturation:{value:-16,n:3}}}
const stats={mean:92,blackPct:0,whitePct:0,contrast:36,saturation:30}
const options={params:settings(),rounds:3,preferences,
 render:()=>({stats}),proposal:()=>({delta:{temperature:2,contrast:4}}),
 review:()=>({preferCandidate:true,delta:{contrast:2},reason:'OK'})}

test('strength is bounded, 0% bypasses taste and 50% preserves the initial grade',async()=>{
 for(const [strength,temp] of [[0,2],[25,-4],[50,-10],[100,-22]]){
   const result=await optimize({...options,strength})
   assert.equal(result.params.temperature,temp)
   assert.deepEqual(result.decisions.map(r=>r.params.temperature),[temp,temp,temp])
   assert.equal(result.params.contrast,8)
 }
 for(const strength of [NaN,-1,101,2.5,'50'])assert.throws(()=>personalize(settings(),preferences,strength))
 assert.deepEqual(await optimize({...options,strength:0}),await optimize({...options,preferences:null}))
})

test('a rejected first look does not drop the style in later rounds',async()=>{
 const result=await optimize({...options,review:(_,__,n)=>({preferCandidate:n>1,delta:{contrast:3},reason:'review'})})
 assert.deepEqual(result.decisions.map(d=>d.accepted),[false,true,true])
 assert.deepEqual(result.decisions.map(d=>d.params.contrast),[4,3,6])
 assert.deepEqual(result.decisions.map(d=>d.params.temperature),[-10,-12,-12])
 assert.equal(result.params.saturation,-9)
})

test('combined decision can differ from reviewer, follows reviewer delta origin and respects quality vetoes',async()=>{
 const r=await optimize({...options,strength:100,rounds:2,review:(_,__,n)=>({preferCandidate:n>1,delta:{contrast:8},score:75,reason:'review'})})
 assert.equal(r.decisions[0].model,false)
 assert.equal(r.decisions[0].accepted,true)
 assert.equal(r.decisions[1].params.contrast,8)
 assert.equal(decidePair({preferCandidate:true},stats,stats,-1,100),false)
 assert.equal(decidePair({preferCandidate:false},stats,{...stats,blackPct:1},.8,100),false)
 const veto=await optimize({...options,strength:100,render:p=>({stats:{...stats,whitePct:p.temperature?2:0}}),
   review:()=>assert.fail('unsafe image sent')})
 assert.equal(veto.kept,0)
})

function image(level=28){
 const data=new Uint8ClampedArray(64*64*4).fill(level)
 return {data,width:64,height:64}
}
test('RGB shadow guard detects new clipping even if unrelated pixels recover',()=>{
 for(let k=0;k<3;k++){
   const a=image(),b=image()
   for(let i=0;i<9;i++){a.data[i*4+k]=0;b.data[(i+63)*4+k]=0}
   assert.equal(shadowRisk(a,b),'RGB'[k])
   assert.equal(shadowRisk(a,a),'')
 }
 assert.equal(shadowRisk(image(1),image(0)),'B/G/R')
 assert.equal(shadowRisk(image(5),image(1)),'B/G/R')
 assert.equal(shadowRisk(image(4),image(3)),'')
})

test('shadow repair precedes review, unsafe look never reaches a model',async()=>{
 let calls=0
 const run=repair=>optimize({...options,rounds:1,strength:100,
   render:p=>({stats,highlights:image(p.temperature&&(!repair||p.shadows<5)?0:18)}),
   review:()=>{calls++;return {preferCandidate:true,delta:{}}}})
 const safe=await run(true)
 assert.equal(safe.params.shadows,6)
 assert.equal(safe.params.temperature,-22)
 const blocked=await run(false)
 assert.equal(blocked.kept,0)
 assert.equal(calls,1)
})

test('only opted-in vision comparisons accept constrained directions, never vote values',async()=>{
 const image=await sharp({create:{width:40,height:30,channels:3,background:'#448866'}}).jpeg().toBuffer()
 const frame={stats,image:image.toString('base64')}
 const style=reviewStyle(preferences,75)
 assert.deepEqual(style,{strength:75,directions:{temperature:-1,saturation:-1}})
 assert.equal(reviewStyle(preferences,0),undefined)
 const requests=[]
 const grade=createGradeAgent(async(id,prompt)=>{
   requests.push(prompt)
   return JSON.stringify({preferCandidate:true,score:80,reason:'yes',delta:{}})
 })
 const input={...frame,incumbent:frame,genre:'landscape',lang:'zh',consent:true,style}
 for(const provider of ['codex','agyVision']){
   await grade({...input,provider})
   await assert.rejects(grade({...input,provider,incumbent:undefined}))
   await assert.rejects(grade({...input,provider,style:{...style,directions:{temperature:-24}}}))
   await assert.rejects(grade({...input,provider,style:{...style,directions:{path:1}}}))
 }
 await assert.rejects(grade({...input,provider:'agy'}))
 assert.equal(requests.length,2)
 for(const prompt of requests){
   assert.match(prompt,/75% strength/)
   assert.match(prompt,/"temperature":-1/)
   assert.doesNotMatch(prompt,/-24|-16|targets/)
 }
})
