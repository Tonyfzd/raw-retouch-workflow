import {autoLight,limits,presets,settings} from './color.js'
import {genres} from './genres.js'
import {t,getLang} from './i18n.js'

const labels=()=>({local:t('assistLocal'),codex:'Codex · '+t('assistVision'),agy:'Antigravity · '+t('assistStats')})
const $=s=>document.querySelector(s)
const prefs={gradeProvider:'local',gradeReviewer:'local',gradeRounds:3}
export function assistantPreference(el){
 if(!Object.hasOwn(prefs,el.id))return false
 prefs[el.id]=el.id==='gradeRounds'?Number(el.value):el.value
 return true
}
function providerSelect(id,label,value){
 return `<label><span>${label}</span><select id="${id}" name="${id}">${Object.entries(labels()).map(([k,v])=>`<option value="${k}" ${value===k?'selected':''}>${v}</option>`).join('')}</select></label>`
}
export function assistantPanel(d,button,esc){
 const result=d.assistantResult
 const current=result&&result.base===d.base&&result.scope===d.maskScope&&result.mask===d.maskVersion&&JSON.stringify(result.params)===JSON.stringify(d.params)
 return `<section class="grade-assistant">
   ${providerSelect('gradeProvider',t('assistEditor'),prefs.gradeProvider)}
   ${providerSelect('gradeReviewer',t('assistReviewer'),prefs.gradeReviewer)}
   <label><span>${t('assistRounds')}</span><select id="gradeRounds" name="gradeRounds">${[1,2,3].map(n=>`<option value="${n}" ${prefs.gradeRounds===n?'selected':''}>${n}</option>`).join('')}</select></label>
   <div class="assist-actions">${button('assist',t('assistGo'),'primary')}${button('agentCheck',t('assistCheck'))}</div>
   <small>${t('assistHint')}</small>
   ${current?`<div class="review-result" role="status"><b>${esc(result.summary)}</b><p>${esc(labels()[result.editor])} → ${esc(labels()[result.reviewer])}</p>${result.reason?`<p>${esc(result.reason)}</p>`:''}${result.history?.length?`<details><summary>${t('assistLog')}</summary>${result.history.map(row=>`<p>${esc(row)}</p>`).join('')}</details>`:''}</div>`:''}
 </section>`
}
async function request(data,signal){
 const res=await fetch('/grade-agent',{method:'POST',headers:{'X-Studio':'local'},body:JSON.stringify(data),signal})
 const out=await res.json()
 if(!res.ok)throw Error(out.error||t('reqFailed'))
 return out
}
export async function checkAssistant(toast){
 const ids=new Set([prefs.gradeProvider,prefs.gradeReviewer])
 ids.delete('local')
 if(!ids.size)return toast(t('assistOffline'))
 const messages=[]
 for(const id of ids){
   try{
     const result=await request({provider:id,check:true})
     messages.push(labels()[id]+' · '+t(result.ready?'assistReady':'assistMissing'))
   }catch(e){messages.push(labels()[id]+' · '+e.message)}
 }
 toast(messages.join(' / '))
}
export function measure(data){
 let sum=0,sum2=0,sat=0,black=0,white=0
 const n=data.length/4
 for(let i=0;i<data.length;i+=4){
   const r=data[i],g=data[i+1],b=data[i+2],max=Math.max(r,g,b)
   const y=.2126*r+.7152*g+.0722*b
   sum+=y;sum2+=y*y;sat+=max-Math.min(r,g,b)
   if(max<=2)black++
   if(max>=253)white++
 }
 const round=v=>Math.round(v*100)/100,mean=sum/n
 return {mean:round(mean),contrast:round(Math.sqrt(Math.max(0,sum2/n-mean*mean))),saturation:round(sat/n),
   blackPct:round(100*black/n),whitePct:round(100*white/n)}
}
export function adjust(params,delta){
 const next={...params}
 for(const [k,v] of Object.entries(delta)){
   const [min,max]=limits(k)
   next[k]=Math.min(max,Math.max(min,params[k]+v))
 }
 return settings(next)
}
export function localGrade(data,genre){
 const light=autoLight(data), look=presets[genre]?.[1]||presets.natural[1]
 const delta={}
 for(const [k,v] of Object.entries(look))delta[k]=Math.round(v*.5)
 Object.assign(delta,light)
 if(['astro','night'].includes(genre))delta.exposure=Math.min(8,delta.exposure)
 return {delta,reason:t('assistLocalNote')}
}
function sample(canvas){
 const c=document.createElement('canvas')
 const scale=Math.min(1,640/Math.max(canvas.width,canvas.height))
 c.width=Math.max(1,Math.round(canvas.width*scale));c.height=Math.max(1,Math.round(canvas.height*scale))
 const ctx=c.getContext('2d')
 ctx.drawImage(canvas,0,0,c.width,c.height)
 const data=ctx.getImageData(0,0,c.width,c.height).data
 return {data,stats:measure(data),jpeg:()=>c.toDataURL('image/jpeg',.85).split(',')[1]}
}
// Compare both with the retained version and with the original to prevent cumulative drift.
function degraded(base,candidate){
 return candidate.blackPct>base.blackPct+1 || candidate.whitePct>base.whitePct+1 ||
   (base.contrast>12&&candidate.contrast<base.contrast*.78)
}
function soften(delta){
 return Object.fromEntries(Object.entries(delta).map(([k,v])=>[k,Math.trunc(v/2)]))
}
function localReview(best,next,genre,attempt){
 const a=best.stats,b=next.stats
 const loss=s=>s.blackPct+s.whitePct+Math.max(0,32-s.contrast)*.1
 const preferCandidate=loss(b)<=loss(a)+.15
 const light=autoLight((preferCandidate?next:best).data)
 const delta=preferCandidate?{exposure:Math.trunc(light.exposure*.3)}:soften(attempt)
 if(['night','astro'].includes(genre))delta.exposure=Math.min(0,delta.exposure||0)
 return {preferCandidate,delta,reason:t('assistTechnical',{black:b.blackPct,white:b.whitePct})}
}

export async function optimize({params,render,proposal,review,rounds,signal}){
 if(![1,2,3].includes(rounds))throw Error('Invalid round limit')
 signal?.throwIfAborted()
 const original=render(params)
 let best=original,kept=0
 const first=await proposal(original)
 let delta=first.delta,reason=first.reason||'',lastReason=''
 const history=[],seen=new Set([JSON.stringify(params)])
 for(let n=1;n<=rounds;n++){
   signal?.throwIfAborted()
   const candidate=adjust(params,delta)
   const key=JSON.stringify(candidate)
   if(seen.has(key))break
   seen.add(key)
   const frame=render(candidate)
   if(degraded(original.stats,frame.stats)||degraded(best.stats,frame.stats)){
     const blocked=t('assistBlocked',{n})
     history.push(blocked)
     lastReason=blocked
     delta=soften(delta)
     continue
   }
   const verdict=await review(best,frame,n,delta)
   signal?.throwIfAborted()
   const accepted=verdict.preferCandidate
   const score=verdict.score==null?'':` · ${verdict.score}/100`
   history.push(t(accepted?'assistAccept':'assistReject',{n})+score+' · '+verdict.reason)
   if(verdict.reason)lastReason=verdict.reason
   if(accepted){best=frame;params=candidate;kept=n;if(verdict.reason)reason=verdict.reason}
   delta=verdict.delta
 }
 return {params,kept,history,reason:kept?reason:(lastReason||reason),summary:kept?t('assistWinner',{n:kept}):t('assistKeep')}
}

export async function runAssistant(target,preview){
 const {gradeProvider:editor,gradeReviewer:reviewer,gradeRounds:rounds}=prefs
 if(![1,2,3].includes(rounds))throw Error('Invalid round limit')
 const {d,state,ask}=target
 const genre=Object.hasOwn(genres,d.genre??state.genre)?(d.genre??state.genre):'general'
 const providers=new Set([editor,reviewer])
 const count=Number(editor!=='local')+(reviewer==='local'?0:rounds)
 const consent=[t('assistConsentMax',{count}),providers.has('codex')&&t('assistConsent'),
    providers.has('agy')&&t('assistStatsConsent')].filter(Boolean).join('\n')
 if(count&&!await ask(consent))return
 const progress=document.createElement('dialog'),controller=new AbortController()
 progress.innerHTML=`<p>${t('assistWorking')}</p><button>${t('cancel')}</button>`
 progress.oncancel=progress.querySelector('button').onclick=()=>controller.abort()
 document.body.append(progress)
 progress.showModal()
 const call=(provider,frame,previous)=>{
   const encode=f=>({stats:f.stats,image:provider==='codex'?f.jpeg():undefined})
   return request({provider,consent:true,lang:getLang(),genre,...encode(frame),
     incumbent:previous?encode(previous):undefined},controller.signal)
 }
 try{
   const result=await optimize({
     params:d.params,render:p=>sample(preview(p)),rounds,signal:controller.signal,
     proposal:f=>editor==='local'?localGrade(f.data,genre):call(editor,f),
     review:(best,frame,n,attempt)=>{
       progress.querySelector('p').textContent=t('assistProgress',{n,rounds})
       return reviewer==='local'?localReview(best,frame,genre,attempt):call(reviewer,frame,best)
     }
   })
   return {...result,editor,reviewer}
 }catch(error){
   if(!controller.signal.aborted)throw error
 }finally{progress.close();progress.remove()}
}
