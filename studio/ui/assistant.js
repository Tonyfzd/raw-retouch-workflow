import {autoLight,limits,presets,settings} from './color.js'
import {genres} from './genres.js'
import {personalize} from './preference.js'
import {t,getLang} from './i18n.js'

const labels=()=>({local:t('assistLocal'),codex:'Codex · '+t('assistVision'),agyVision:'Antigravity · '+t('assistVision'),agy:'Antigravity · '+t('assistStats')})
const vision=id=>id==='codex'||id==='agyVision'
const $=s=>document.querySelector(s)
const prefs={gradeProvider:'local',gradeReviewer:'local',gradeRounds:3}
export function selectRoles(swap){
 const {gradeProvider,gradeReviewer}=prefs
 prefs.gradeProvider=swap?gradeReviewer:'agyVision'
 prefs.gradeReviewer=swap?gradeProvider:'codex'
 for(const id of ['gradeProvider','gradeReviewer']){const el=$('#'+id);if(el)el.value=prefs[id]}
}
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
   <div class="assist-actions role-options">${button('recommend',t('assistRecommended'))}${button('swapRoles',t('assistSwap'))}</div>
   ${providerSelect('gradeProvider',t('assistEditor'),prefs.gradeProvider)}
   ${providerSelect('gradeReviewer',t('assistReviewer'),prefs.gradeReviewer)}
   <label><span>${t('assistRounds')}</span><select id="gradeRounds" name="gradeRounds">${[1,2,3].map(n=>`<option value="${n}" ${prefs.gradeRounds===n?'selected':''}>${n}</option>`).join('')}</select></label>
   <div class="assist-actions">${button('assist',t('assistGo'),'primary')}${button('agentCheck',t('assistCheck'))}</div>
   <small>${t('assistHint')}</small>
   ${current?`<div class="review-result" role="status"><b>${esc(result.summary)}</b><p>${esc(labels()[result.editor])} → ${esc(labels()[result.reviewer])}</p>${result.reason?`<p>${esc(result.reason)}</p>`:''}${result.history?.length?`<details><summary>${t('assistLog')}</summary>
     ${result.reviewer!=='local'?`<small>${t('assistScoreNote')}</small>`:''}
     ${result.history.map(row=>`<p>${esc(row)}</p>`).join('')}</details>`:''}</div>`:''}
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
export function localGrade(data,genre,currentParams){
 const light=autoLight(data), look=presets[genre]?.[1]||presets.natural[1], stats=measure(data)
 const delta={}
 for(const [k,v] of Object.entries(look))delta[k]=Math.round(v*.5)
 Object.assign(delta,light)
 if(['astro','night'].includes(genre))delta.exposure=Math.min(8,delta.exposure)
 if(stats.whitePct>=1)delta.exposure=Math.min(0,delta.exposure)
 else if(stats.whitePct>=.5||(currentParams?.exposure??0)>=50||(stats.mean<75&&stats.whitePct>=.25))
   delta.exposure=Math.min(8,delta.exposure)
 if(stats.whitePct>=.5)delta.highlights=Math.min(delta.highlights??0,-6)
 return {delta,reason:t('assistLocalNote')}
}
function sample(canvas){
 const c=document.createElement('canvas')
 const scale=Math.min(1,640/Math.max(canvas.width,canvas.height))
 c.width=Math.max(1,Math.round(canvas.width*scale));c.height=Math.max(1,Math.round(canvas.height*scale))
 const ctx=c.getContext('2d')
 ctx.drawImage(canvas,0,0,c.width,c.height)
 const data=ctx.getImageData(0,0,c.width,c.height).data
 // Check the editor preview before downsampling. A small bright patch can disappear at 640 px.
 const highlights=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height)
 return {data,highlights,stats:measure(data),jpeg:()=>c.toDataURL('image/jpeg',.85).split(',')[1]}
}
// Count new channel saturation at corresponding pixels, so clipping elsewhere cannot cancel it.
// Overlapping 32 px neighborhoods catch compact highlights even across tile boundaries.
export function highlightRisk(base,next){
 if(!base||!next)return ''
 const {width:w,height:h,data}=next
 if(base.width!==w||base.height!==h)throw Error('Preview dimensions changed')
 const pitch=Math.ceil(w/16)+1
 const cells=new Uint16Array(pitch*(Math.ceil(h/16)+1)*3)
 const totals=[0,0,0],hard=[0,0,0],channels=new Set()
 // Reserve headroom for peaks lost to JPEG quantization and preview resizing.
 const nearLimit=Math.max(8,Math.ceil(w*h*.0005)),hardLimit=Math.max(3,Math.ceil(w*h*.00002))
 for(let y=0,p=0;y<h;y++){
   for(let x=0;x<w;x++,p+=4){
     for(let k=0;k<3;k++){
       const value=data[p+k],before=base.data[p+k]
       if(value<246||value<=before)continue
       if(value===255&&++hard[k]>=hardLimit)channels.add('RGB'[k])
       if(before>=246&&value<252)continue
       if(before>=252&&value<255)continue
       const cell=((y>>4)*pitch+(x>>4))*3+k
       if(++totals[k]>=nearLimit)channels.add('RGB'[k])
       for(const j of [cell,cell+3,cell+pitch*3,cell+pitch*3+3]){
         if(++cells[j]>=8)channels.add('RGB'[k])
       }
     }
   }
 }
 return [...channels].sort().join('/')
}
// Compare both with the retained version and with the original to prevent cumulative drift.
function degraded(base,candidate){
 return candidate.blackPct>base.blackPct+1 || candidate.whitePct>base.whitePct+1 ||
   (base.contrast>12&&candidate.contrast<base.contrast*.78)
}
function soften(delta){
 return Object.fromEntries(Object.entries(delta).map(([k,v])=>[k,Math.trunc(v/2)]))
}
function localReview(best,next,genre,attempt,currentParams){
 const a=best.stats,b=next.stats
 const loss=s=>s.blackPct+s.whitePct+Math.max(0,32-s.contrast)*.1
 const clipWorse=b.whitePct>a.whitePct+.35&&b.whitePct>=.8
 const preferCandidate=!clipWorse&&loss(b)<=loss(a)+.15
 const winner=preferCandidate?next:best
 const light=autoLight(winner.data)
 const delta=preferCandidate?{exposure:Math.trunc(light.exposure*.3)}:soften(attempt)
 if(['night','astro'].includes(genre)||winner.stats.whitePct>=.5||(currentParams?.exposure??0)>=50)
   delta.exposure=Math.min(0,delta.exposure||0)
 return {preferCandidate,delta,reason:t('assistTechnical',{black:b.blackPct,white:b.whitePct})}
}

export async function optimize({params,render,proposal,review,rounds,signal,preferences}){
 if(![1,2,3].includes(rounds))throw Error('Invalid round limit')
 signal?.throwIfAborted()
 const original=render(params)
 let best=original,kept=0
 const first=await proposal(original)
 let delta=first.delta,reason=first.reason||'',lastReason=''
 const alternatives=[{n:0,params}]
 if(preferences?.count){
   const next=personalize(adjust(params,delta),preferences)
   delta=Object.fromEntries(Object.keys(next).filter(k=>next[k]!==params[k]).map(k=>[k,next[k]-params[k]]))
 }
 const history=[],seen=new Set([JSON.stringify(params)])
 for(let n=1;n<=rounds;n++){
   signal?.throwIfAborted()
   let candidate,frame,risk='',reductions=0
   for(;;){
     candidate=adjust(params,delta)
     const key=JSON.stringify(candidate)
     if(seen.has(key)){frame=null;break}
     seen.add(key)
     frame=render(candidate)
     const channels=highlightRisk(original.highlights,frame.highlights)||
       (original!==best&&highlightRisk(best.highlights,frame.highlights))
     if(!channels)break
     risk=channels
     if(reductions>=4){frame=null;break}
     delta=soften(delta)
     reductions++
   }
   if(risk){
     lastReason=t(frame?'assistHighlightReduced':'assistHighlightKept',{n,channels:risk,reductions})
     history.push(lastReason)
   }
   if(!frame)break
   if(degraded(original.stats,frame.stats)||degraded(best.stats,frame.stats)){
     const blocked=t('assistBlocked',{n})
     history.push(blocked)
     lastReason=blocked
     delta=soften(delta)
     continue
   }
   const verdict=await review(best,frame,n,delta,params)
   signal?.throwIfAborted()
   alternatives.push({n,params:candidate})
   const accepted=verdict.preferCandidate
   const score=verdict.score==null?'':` · ${verdict.score}/100`
   history.push(t(accepted?'assistAccept':'assistReject',{n})+score+' · '+verdict.reason)
   if(verdict.reason)lastReason=verdict.reason
   if(accepted){best=frame;params=candidate;kept=n;if(verdict.reason)reason=verdict.reason}
   delta=verdict.delta
 }
 return {params,kept,history,alternatives,reason:kept?reason:(lastReason||reason),summary:kept?t('assistWinner',{n:kept}):t('assistKeep')}
}

export async function runAssistant(target,preview,preferences){
 const {gradeProvider:editor,gradeReviewer:reviewer,gradeRounds:rounds}=prefs
 if(![1,2,3].includes(rounds))throw Error('Invalid round limit')
 const {d,state,ask}=target
 const genre=Object.hasOwn(genres,d.genre??state.genre)?(d.genre??state.genre):'general'
 const providers=new Set([editor,reviewer])
 const count=Number(editor!=='local')+(reviewer==='local'?0:rounds)
 const consent=[t('assistConsentMax',{count}),providers.has('codex')&&t('assistConsent'),
    providers.has('agyVision')&&t('assistAgyConsent'),
    providers.has('agy')&&t('assistStatsConsent')].filter(Boolean).join('\n')
 if(count&&!await ask(consent))return
 const progress=document.createElement('dialog'),controller=new AbortController()
 progress.innerHTML=`<p>${t('assistWorking')}</p><button>${t('cancel')}</button>`
 progress.oncancel=progress.querySelector('button').onclick=()=>controller.abort()
 document.body.append(progress)
 progress.showModal()
 const call=(provider,frame,previous)=>{
   const encode=f=>({stats:f.stats,image:vision(provider)?f.jpeg():undefined})
   return request({provider,consent:true,lang:getLang(),genre,...encode(frame),
     incumbent:previous?encode(previous):undefined},controller.signal)
 }
 try{
   const result=await optimize({
     params:d.params,render:p=>sample(preview(p)),rounds,signal:controller.signal,preferences,
     proposal:f=>editor==='local'?localGrade(f.data,genre,d.params):call(editor,f),
     review:(best,frame,n,attempt,cur)=>{
       progress.querySelector('p').textContent=t('assistProgress',{n,rounds})
       return reviewer==='local'?localReview(best,frame,genre,attempt,cur):call(reviewer,frame,best)
     }
   })
   return {...result,editor,reviewer}
 }catch(error){
   if(!controller.signal.aborted)throw error
 }finally{progress.close();progress.remove()}
}
