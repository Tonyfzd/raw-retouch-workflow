import {autoLight,limits,presets,settings} from './color.js'
import {genres} from './genres.js'
import {t,getLang} from './i18n.js'

const labels=()=>({local:t('assistLocal'),codex:'Codex · '+t('assistVision'),agy:'Antigravity · '+t('assistStats')})
const $=s=>document.querySelector(s)
let selected='local'
function providerSelect(id,label,value){
 return `<label><span>${label}</span><select id="${id}" name="${id}">${Object.entries(labels()).map(([k,v])=>`<option value="${k}" ${value===k?'selected':''}>${v}</option>`).join('')}</select></label>`
}
export function assistantPanel(d,button,esc){
 const result=d.assistantResult
 const current=result&&JSON.stringify(result.params)===JSON.stringify(d.params)
 return `<section class="grade-assistant">
   ${providerSelect('gradeProvider',t('assistEditor'),selected)}
   <div class="assist-actions">${button('assist',t('assistGo'),'primary')}${button('agentCheck',t('assistCheck'))}</div>
   <small>${t('assistHint')}</small>
   ${current?`<p role="status">${esc(result.reason)}</p>`:''}
 </section>`
}
async function request(data,signal){
 const res=await fetch('/grade-agent',{method:'POST',headers:{'X-Studio':'local'},body:JSON.stringify(data),signal})
 const out=await res.json()
 if(!res.ok)throw Error(out.error||t('reqFailed'))
 return out
}
export async function checkAssistant(toast){
 selected=$('#gradeProvider').value
 if(selected==='local')return toast(t('assistOffline'))
 const result=await request({provider:selected,check:true})
 toast(t(result.ready?'assistReady':'assistMissing'))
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
export async function runAssistant(target,preview){
 selected=$('#gradeProvider').value
 const {d,state,ask}=target
 const genre=Object.hasOwn(genres,d.genre??state.genre)?(d.genre??state.genre):'general'
 if(selected!=='local'&&!await ask(t(selected==='codex'?'assistConsent':'assistStatsConsent')))return
 const progress=document.createElement('dialog'),controller=new AbortController()
 progress.innerHTML=`<p>${t('assistWorking')}</p><button>${t('cancel')}</button>`
 progress.oncancel=progress.querySelector('button').onclick=()=>controller.abort()
 document.body.append(progress)
 progress.showModal()
 try{
   const frame=sample(preview(d.params))
   const {delta,reason}=selected==='local'?localGrade(frame.data,genre):
    await request({provider:selected,consent:true,lang:getLang(),genre,stats:frame.stats,
      image:selected==='codex'?frame.jpeg():undefined},controller.signal)
   if(!controller.signal.aborted)return {params:adjust(d.params,delta),reason}
 }catch(error){
   if(!controller.signal.aborted)throw error
 }finally{progress.close();progress.remove()}
}
