import {deliveryPanel,reconcileWatermark} from './delivery.js'
import {recoveryDialog,findSubjectRecovery,renderSubjectRecovery,resolveSubjectRecoveryAction,retryNotice} from './recovery.js'
import {genres,reviewQa} from './genres.js'
import {gradePage,mountEditor,toneCommand,toneInput,titleOf} from './editor.js'
import {pickQuadVersions,swapQuadSlot,panPoint,quadGridHtml,baselineBadges} from './quad.js'
import {t,getLang,setLang,dict} from './i18n.js'
import {renderSourceMeta,renderQueueSourceSummary} from './source.js'
import {createCullPreviewPref,hasOriginalBaseline,renderCullPreviewSwitch,resolveCullPreview} from './cull-preview.js'
let gradeBase=''
const $=q=>document.querySelector(q), main=$('#main'), dialog=$('#dialog')
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const icons={
 select:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 grade:'M4 5h4m4 0h8M4 12h10m4 0h2M4 19h3m4 0h9 M8 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M14 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M7 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
 lab:'M8 3h8 M10 3v7L3 20q0 1 1 1h16q1 0 1-1l-7-10V3 M7 15h10',
 queue:'M10 5h11M10 12h11M10 19h11M3 5l1 1 2-3 M3 12l1 1 2-3 M3 19l1 1 2-3',
 deliver:'M3 13v7h18v-7M12 3v12m-5-5 5 5 5-5',
 folder:'M2 6a2 2 0 012-2h5l3 3h8a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2z',
 plus:'M12 4v16M4 12h16', arrow:'M4 12h16M14 6l6 6-6 6', cross:'M6 6l12 12M6 18 18 6',refresh:'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
 play:'M6 3l15 9-15 9z',check:'M4 12l5 5L20 6', eye:'M2 12Q12 -3 22 12Q12 27 2 12M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0'
}
const icon=n=>`<svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" viewBox="0 0 24 24"><path d="${icons[n]}"/></svg>`
const tabKeys=['select','lab','grade','queue','deliver']
const markKeys=['edit','hold','skip']
const engineKeys=['original','local','refine','chroma','median','drunet','scunet_onnx','guided','scunet','waifu2x']
const stageKeys=['queued','running','failed','blocked','done','cancelled']
const mapOf=(keys,prefix)=>Object.fromEntries(keys.map(k=>[k,t(prefix+k)]))
const titles=()=>mapOf(tabKeys,'tab_')
const marks=()=>mapOf(markKeys,'mark_')
const labels=()=>mapOf(['soft','pick','review','unknown','light','similar'],'suggest_')
const engines=()=>mapOf(engineKeys,'eng_')
const tasks=()=>mapOf(['scan','version','export','pack','delivery','photoshop'],'task_')
const stages=()=>mapOf(stageKeys,'stage_')
const btn=(op,title,cls='',attr='')=>`<button class="${cls}" data-do="${op}" ${attr}>${title}</button>`
let state={},id=localStorage.project||'',tab='select',focus=1,filter='all',page=0,sort='name',search='',currentGroup=0
let health={},zoom=0,region='detail',blind=false,variant='',cullPreview=null,split=50,jobFilter='all',uploading=false,showFocus=false,labLayout='split',quadSlots=null
let manualPoint=null,customQa=null,qaTicket=0,cullUndo=[]
let protection=null,protectRadius=0.2,sharpLevel=0
let mixDraft=null,pendingGenre=null,subjectRecoveryPending=null
const supersededSubjectJobs=new Set()
const reviewGenre=()=>pendingGenre?.value??state.genre??'general'
function mixFor(f){
 if(mixDraft?.key!==id+'/'+f.id||mixDraft.base!==variant)return
 return {level:mixDraft.level,genre:mixDraft.reopenedGenre??reviewGenre()}
}
function pushCullUndo(frames){
 const snap=frames.filter(f=>f?.analysis).map(f=>({frame:f.id,mark:f.mark,stars:f.stars}))
 if(!snap.length)return
 cullUndo.push(snap)
 if(cullUndo.length>40)cullUndo.shift()
}
const fmtBytes=b=>b>=1073741824?(b/1073741824).toFixed(2)+' GB':(b/1048576).toFixed(1)+' MB'
async function refreshQa(f,v,pt){
 const ticket=++qaTicket
 customQa=null
 if(!f||!v||!pt)return
 try{
  const data=await api(path('qa')+`&f=${f.id}&v=${encodeURIComponent(v)}&x=${pt[0]}&y=${pt[1]}`)
  if(ticket===qaTicket&&manualPoint?.key===id+'/'+f.id){customQa={key:id+'/'+f.id+'/'+v,data};render()}
 }catch(e){if(ticket===qaTicket)toast(e.message)}
}
const chosen=new Set(['local','median']), pageSize=36, orders=new Map()
let serial=0,toastTimer,prevWorking=0,modelPollTimer=null,pickingFolder=false,cpuSessionBusy=false,pointerActive=false,composing=false,deferredRender=false
function clearModelPoll(){if(modelPollTimer){clearInterval(modelPollTimer);modelPollTimer=null}}
function notifyDone(projectName){
 if(localStorage.shibaNotify!=='1'||(!document.hidden&&document.hasFocus()))return
 const title=t('notifyDoneTitle'), bodyText=t('notifyDoneBody',{name:projectName||state.name||''})
 if(window.shibaDesktop?.notify){void window.shibaDesktop.notify(title,bodyText);return}
 if(typeof Notification!=='undefined'&&Notification.permission==='granted'){
  try{new Notification(title,{body:bodyText})}catch{}
 }
}
function isUserInteracting(){
 if(quadDrag||pointerActive||composing||document.querySelector('dialog[open]'))return true
 const a=document.activeElement
 return Boolean(a&&main.contains(a)&&(a.tagName==='SELECT'||a.tagName==='TEXTAREA'||a.type==='range'||(a.tagName==='INPUT'&&a.type==='text'&&a.closest('.region-panel'))))
}
function toast(msg){clearTimeout(toastTimer);$('#toast').textContent=msg;$('#toast').classList.add('show');toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),4300)}
function modal(body){clearModelPoll();dialog.innerHTML=btn('close',icon('cross'),'close',`aria-label="${esc(t('cancel'))}"`)+body;if(!dialog.open)dialog.showModal()}
dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()})
dialog.addEventListener('close',()=>{clearModelPoll();if(deferredRender&&!isUserInteracting()){deferredRender=false;render()}})
// Embedded browsers can silently dismiss native prompt/confirm dialogs.
function ask(message,initial=null,limit=80){
 return new Promise(resolve=>{
  const formDialog=document.createElement('dialog')
  formDialog.innerHTML=`<form method="dialog"><p style="white-space:pre-line">${esc(message)}</p>
    ${initial===null?'':`<input required maxlength="${limit}" aria-label="${esc(message)}" autofocus>`}
    <div class="row"><button type="button" ${initial===null?'autofocus':''}>${t('cancel')}</button>
    <button class="primary" value="ok">${t('confirmAction')}</button></div></form>`
  const input=formDialog.querySelector('input')
  if(input)input.value=initial.slice(0,limit)
  formDialog.querySelector('[type=button]').onclick=()=>formDialog.close()
  formDialog.onclose=()=>{
   const value=formDialog.returnValue==='ok'?(input?input.value:true):null
   formDialog.remove()
   resolve(value)
  }
  document.body.append(formDialog)
  formDialog.showModal()
  input?.select()
 })
}
async function api(path,data){
 let r
 try{
  r=await fetch(path,{method:data?'POST':'GET',headers:{'X-Studio':'local'},body:data instanceof File?data:JSON.stringify(data)})
 }catch{
  throw Error(t('serverOffline'))
 }
 const json=await r.json()
 if(!r.ok)throw Error(json.error||t('reqFailed'))
 return json
}
const path=route=>'/'+route+'?id='+encodeURIComponent(id)
async function refresh(force=false,{skipRender=false}={}){
 const ticket=++serial
 const d=await api(path('state')+(force?'':'&rev='+state.rev))
 if(ticket!==serial)return
 if(d.unchanged){if(deferredRender&&!skipRender&&!isUserInteracting()){deferredRender=false;render()}return}
 const prevWork=prevWorking
 state=d;id=d.id||'';localStorage.project=id
 const nowWork=d.jobs?.filter(busy).length||0
 prevWorking=nowWork
 if(prevWork>0&&nowWork===0)notifyDone(d.name)
 const next=reconcileWatermark(deliveryPrefs,d.watermarks)
 if(next!==deliveryPrefs){
  deliveryPrefs=next
  toast(t('watermarkMissing'))
 }
 if(!health.engineState&&state.engineState)status()
 if(skipRender||(!force&&isUserInteracting())){deferredRender=true;return}
 deferredRender=false
 render()
}
async function action(op,args={}){
 const res=await api(path('action'),{op,...args})
 if(['create','demo','source'].includes(op))reset(res.id)
 await refresh(true)
 return res
}
function reset(project){
 mixDraft=null
 pendingGenre=null
 subjectRecoveryPending=null
 supersededSubjectJobs.clear()
 protection=null
 deliveryPrefs=deliveryDefaults()
 cullUndo=[]
 prevWorking=0
 deferredRender=false
 id=project;focus=1;tab='select';page=0;search='';filter='all';currentGroup=0;variant='';cullPreview=null;zoom=0;state={};main.scrollTop=0
}
function photo(f,type='thumb',v='',pt=null){
 return path('photo')+`&f=${f.id}&type=${encodeURIComponent(type)}&v=${encodeURIComponent(v)}`+(pt?`&x=${pt[0]}&y=${pt[1]}`:'')+(type==='final'?'&rev='+state.rev:'')
}
const get=()=>state.items?.find(f=>f.id===focus)
const busy=j=>['running','queued'].includes(j.status)
function list(){
 let l=(state.items||[]).filter(f=>(filter==='all'||filter===f.mark||filter===f.suggest||
   (filter==='group'&&currentGroup===f.group)||(filter==='star'&&f.stars>0)||(filter==='pairs'&&f.similar>1))&&
   f.name.toLowerCase().includes(search.toLowerCase()))
 if(sort==='score')l.sort((a,b)=>(b.analysis?.score??-1)-(a.analysis?.score??-1))
 if(sort==='stars')l.sort((a,b)=>b.stars-a.stars)
 if(sort==='group')l.sort((a,b)=>a.group-b.group||Number(b.best)-Number(a.best))
 return l
}
function infoTip(tipId,title,descKey,bestKey){
 const label=t('engInfoLabel',{name:title})
 return `<button type="button" class="info-btn" interestfor="${tipId}" popovertarget="${tipId}" popovertargetaction="show" aria-expanded="false" aria-label="${esc(label)}">i</button>`+
  `<div id="${tipId}" class="eng-tip" popover="hint" role="tooltip"><b>${esc(title)}</b><span class="eng-tip-desc">${esc(t(descKey))}</span><small>${esc(t(bestKey))}</small></div>`
}
function status(){
 const {active,free}=health
 const engList=health.engines??state.engines??[]
 const es=health.engineState??state.engineState??{}
 const hasOnnx=id=>engList.some(e=>e.id===id&&e.available)
 const scOn=Boolean(es.scunet_onnx?es.scunet_onnx.installed&&es.scunet_onnx.enabled:hasOnnx('scunet_onnx'))
 const wfOn=Boolean(es.waifu2x?es.waifu2x.installed&&es.waifu2x.enabled:state.waifu)
 const scBusy=Boolean(es.scunet_onnx?.installing)
 const cpuOnly=Boolean((health.onnxCpuSession??state.onnxCpuSession)?.enabled)
 const rows=[
  ['LibRaw',true,'libraw',false,false],
  ['DRUNet AI',hasOnnx('drunet'),'drunet',false,false],
  ['SCUNet AI',scOn,'scunet_onnx',true,scBusy],
  ['Z Process',!!active,'zprocess',false,false],
  ['waifu2x',wfOn,'waifu2x',true,false]
 ]
 $('#connect').innerHTML=`<div class="row"><small>${t('localEngines')}</small><div class="spacer"></div>${btn('health',icon('refresh'),'icon',`aria-label="${esc(t('localEngines'))}"`)}</div>`+
 rows.map(([k,on,key,sw,busyFlag])=>`<div class="conn-row"><i class="${on?'on':''}"></i><span class="conn-name">${k}</span>${infoTip('eng-tip-side-'+key,k,'engDesc_'+key,'engBest_'+key)}${sw
   ?`<button type="button" class="conn-switch${on?' on':''}" role="switch" aria-checked="${on}" aria-label="${esc(t('toggleConn',{name:k}))}" title="${esc(t(on?'connOnTip':'connOffTip',{name:k}))}" data-do="connSwitch" data-value="${key}" ${busyFlag?'disabled':''}></button>`
   :`<span class="conn-state">${on?t('ready'):key==='zprocess'?t('disconnected'):t('disabled')}</span>`}</div>`).join('')+
 (cpuOnly?`<div class="conn-row"><span class="src-badge src-warn" data-cpu-session-badge>${esc(t('cpuModeActive'))}</span></div>`:'')+
 btn('modelManager',t('modelMgrBtn'),'mgr-btn')
 $('#disk').textContent=free!=null?t('diskFree',{n:free}):t('localProcessing')
}
async function check(){health=await api('/health');status();if(tab==='lab')render()}
function newProject(){
 modal(`<small>NEW PROJECT</small><h2>${t('newProjectTitle')}</h2><p>${t('newProjectNote')}</p>
 <input id="name" name="projectName" aria-label="${esc(t('projectNamePlaceholder'))}" placeholder="${t('projectNamePlaceholder')}" maxlength="80" value="${esc(new Date().toLocaleDateString(getLang()==='en'?'en-US':'zh-CN'))} ${t('defaultShootSuffix')}">
 ${btn('upload',icon('plus')+' '+t('chooseAndImport'),'primary wide')}
 ${btn('openLocalFolder',icon('folder')+' '+t('openFolderBtn'),'wide')}
 <div class="folder-row"><input id="localFolderPath" name="localFolderPath" aria-label="${esc(t('openFolderPathHint'))}" placeholder="${t('openFolderPathHint')}">${btn('submitFolderPath',t('openFolderGo'))}</div>
 <p>${t('supportedFormats')}</p>
 ${state.source?btn('source',icon('folder')+' '+t('directRead',{name:esc(state.source)}),'wide'):''}
 ${btn('demo',t('tryDemo12'),'wide')}<p>${t('directReadTip')}</p>`)
}
function formatExif(e){
 if(!e)return ''
 const parts=[]
 if(e.focal)parts.push(e.focal+'mm')
 if(e.aperture)parts.push('f/'+e.aperture)
 if(e.shutter)parts.push(e.shutter>=1?Math.round(e.shutter*10)/10+'s':'1/'+Math.max(1,Math.round(1/e.shutter))+'s')
 if(e.iso)parts.push('ISO '+e.iso)
 return parts.join(' · ')
}
function exifHints(e){
 if(!e)return []
 const hints=[]
 if(e.iso&&e.iso>=3200)hints.push(t('highIsoHint',{iso:e.iso}))
 if(e.focal&&e.shutter&&e.shutter>1/(e.focal*1.2))hints.push(t('slowShutterHint'))
 return hints
}
function hotspotOverlay(f,allow=true){
 if(!allow||!showFocus||!f?.analysis?.hotspots?.length)return ''
 return f.analysis.hotspots.map((h,i)=>`<i class="hotspot${i===0?' primary':''}" style="left:${h.x*100}%;top:${h.y*100}%;width:${h.w*100}%;height:${h.h*100}%" title="${h.focus}">${h.focus}</i>`).join('')
}
function previewModal(f,focusSel=''){
 const pv=resolveCullPreview(f,cullPreview,id,photo,t)
 modal(`<div class="row" data-cull-preview="1"><h3>${esc(f.name)} · ${t('previewSuffix')}</h3><small data-cull-preview-label>${esc(pv.label)}</small><div class="spacer"></div>${renderCullPreviewSwitch(pv,t,esc)}${pv.allowHotspots?btn('hotspots',showFocus?t('hideHotspots'):t('showHotspots'),showFocus?'active':'',`aria-pressed="${showFocus}"`):''}</div><div class="large-wrap"><span class="stage" style="aspect-ratio:${pv.width}/${pv.height}"><img class="large" alt="${esc(f.name)} · ${esc(pv.label)}" src="${pv.src}">${hotspotOverlay(f,pv.allowHotspots)}</span></div>`)
 if(focusSel)dialog.querySelector(focusSel)?.focus()
}
function detail(f){
 if(!f?.analysis)return `<div class="blank">${t('pickPhotoPrompt')}</div>`
 const a=f.analysis, pv=resolveCullPreview(f,cullPreview,id,photo,t), exifText=formatExif(f.exif), hints=exifHints(f.exif), M=marks(), L=labels()
 const metric=(k,v,n)=>`<div class="metric"><span>${k}</span><b>${v}</b></div><div class="track"><div style="width:${n}%"></div></div>`
 return `<section class="details">
 <div class="row"><small>${t('photoDetail')} &nbsp;/&nbsp; ${String(f.id).padStart(3,'0')}</small><div class="spacer"></div>
 ${pv.allowHotspots?btn('hotspots',showFocus?t('hideHotspots'):t('showHotspots'),showFocus?'active':'',`aria-pressed="${showFocus}"`):''}${btn('expand',icon('eye'),'icon',`aria-label="${esc(t('previewSuffix'))}"`)}</div>
 <button class="preview" data-do="expand" aria-label="${esc(f.name)} · ${esc(pv.label)} · ${esc(t('previewSuffix'))}"><span class="stage" style="aspect-ratio:${pv.width}/${pv.height}"><img src="${pv.src}" alt="${esc(f.name)} · ${esc(pv.label)}">${hotspotOverlay(f,pv.allowHotspots)}</span></button>
 <div class="row" data-cull-preview-bar><small data-cull-preview-label>${esc(pv.label)}</small></div>
 ${renderCullPreviewSwitch(pv,t,esc)}
 <h3 title="${esc(f.name)}">${esc(f.name)}</h3>${renderSourceMeta(f,t,esc)}
 ${exifText?`<div class="exif-bar">${esc(exifText)}</div>`:''}
 ${hints.map(h=>`<p class="warn">${esc(h)}</p>`).join('')}
 <div class="stars">${[1,2,3,4,5].map(i=>btn('star','★',i<=f.stars?'lit':'',`data-value="${i}" aria-label="${esc(t('starRatingLabel',{n:i}))}" aria-pressed="${i<=f.stars}"`)).join('')}</div>
 <div class="seg">${Object.entries(M).map(([k,v])=>btn('mark',v,f.mark===k?'active':'',`data-value="${k}"`)).join('')}</div>
 <hr><div class="row"><small>${t('sharpnessTitle')}</small><div class="spacer"></div><em class="${f.suggest}">${L[f.suggest]}</em></div>
 ${metric(t('salientArea'),a.focus??'—',a.focus||0)}
 <div class="metric">${t('clippingLabel')}<b>${a.white}% / ${a.dark}%</b></div>
 <div class="row">${f.similar>1?btn('group',t('similarGroup',{n:f.similar})+' '+icon('arrow'),'link')+'<div class="spacer"></div>'+btn('keepBest',t('keepBest'),'',`data-value="${f.group}"`):`<span>${t('noSimilar')}</span>`}</div>
 <p>${t('scoreDisclaimer')}</p>
 ${btn('grade',t('enterGrade')+' '+icon('arrow'),'primary wide')}${btn('lab',t('compareDenoise'),'wide')}</section>`
}
function sheet(){
 const all=state.items, data=list(),pages=Math.max(1,Math.ceil(data.length/pageSize)), L=labels()
 page=Math.min(page,pages-1)
 if(data.length&&!data.some(f=>f.id===focus)){focus=data[0].id;cullPreview=null}
 const filters={all:t('filter_all'),pick:t('filter_pick'),edit:t('filter_edit'),hold:t('filter_hold'),skip:t('filter_skip'),soft:t('filter_soft'),pairs:t('filter_pairs'),star:t('filter_star')}
 if(currentGroup)filters.group=t('filter_group')
 return `<div class="workspace"><div class="library">
 <div class="toolbar"><input id="search" name="search" aria-label="${esc(t('searchPlaceholder'))}" placeholder="${t('searchPlaceholder')}" value="${esc(search)}">
 <select id="sort" name="sort" aria-label="${esc(t('sortLabel'))}">${['name','score','stars','group'].map(k=>`<option value="${k}" ${sort===k?'selected':''}>${t('sort_'+k)}</option>`).join('')}</select>
 <div class="spacer"></div>${btn('workflowModal',t('workflowBtn'))}${btn('consistencyModal',t('consistencyBtn'))}${btn('undoCull',t('undoCull'),'',cullUndo.length?'':'disabled')}${btn('import',t('importSel'))}${btn('save',t('exportSel'))}</div>
 <div class="filters">${Object.entries(filters).map(([k,v])=>btn('filter',v+' <span>'+all.filter(f=>k==='all'||k===f.mark||k===f.suggest||k==='pairs'&&f.similar>1||k==='star'&&f.stars>0||k==='group'&&f.group===currentGroup).length+'</span>',k===filter?'active':'',`data-value="${k}"`)).join('')}</div>
 <div class="grid">${data.slice(page*pageSize,(page+1)*pageSize).map(f=>{
 const a=f.analysis
 return `<article data-do="focus" data-value="${f.id}" class="${focus===f.id?'selected':''} ${f.mark}">
 <div class="tile">${a?`<img loading="lazy" src="${photo(f)}" alt="${esc(f.name)}">`:`<span>${state.jobs.find(j=>j.type==='scan'&&j.frame===f.id)?.status==='failed'?t('readFailed'):t('waitAnalyze')}</span>`}
 ${a?`<em class="${f.suggest}">${L[f.suggest]}</em>${btn('toggle',f.mark==='edit'?icon('check'):'','toggle',`data-value="${f.id}" aria-label="${t('mark_edit')}"`)}
 ${f.similar>1?`<span class="stack">▱ ${f.similar}</span>`:''}`:''}</div>
 <div class="caption"><b>${esc(f.name)}</b><span>${a?.score??'—'}</span></div>
 <div class="caption sub"><span>${f.mark==='skip'?t('mark_skip'):f.stars?'★'.repeat(f.stars):esc(f.camera||ext(f.name))}</span><span>${f.mark==='edit'?t('mark_edit'):t('scoreLabel')}</span></div></article>`
 }).join('')}</div>
 ${data.length?'':`<div class="blank">${t('emptyFilter')} ${btn('filter',t('viewAll'),'',`data-value="all"`)}</div>`}
 ${pages>1?`<div class="row center">${btn('prev',t('prevPage'))} ${page+1} / ${pages} ${btn('next',t('nextPage'))}</div>`:''}</div>
 <div class="inspector">${detail(data.length?get():null)}</div></div>`
}
function ext(s){return s.split('.').at(-1).toUpperCase()}

function reviewPanel(qa,base){
 if(qa.cropped)return `<p>${t('cropQa')}</p>`
 const genre=reviewGenre()
 const {limits:l,flags,unavailable}=reviewQa(genre,qa,base)
 return `<p>${t('limits',{delta:l.maxDelta,min:l.minEdge,max:l.maxEdge,chroma:l.maxChromaDelta})}</p>
 ${flags.map(k=>`<p class="warn">${t('qa_'+k)}</p>`).join('')}
 ${unavailable.length?'<p>'+t('qa_missing')+'</p>':!flags.length?'<p>'+t('qa_noFlag')+'</p>':''}`
}
function protectionOverlay({width,height},strokes){
 if(!strokes?.length)return ''
 const shortEdge=Math.min(width,height)
 return `<svg class="protectRing" viewBox="0 0 ${width} ${height}" aria-hidden="true">${strokes.map(({center,radius,op})=>{
  const r=shortEdge*radius, sub=op==='subtract', col=sub?'#ff6b6b':'#ffffff', m=Math.max(4,r*.16)
  return `<g transform="translate(${width*center[0]} ${height*center[1]})" fill="none" stroke="${col}">`+
   `<circle r="${r}" vector-effect="non-scaling-stroke"/><circle r="${r*.75}" vector-effect="non-scaling-stroke" stroke-dasharray="5 4"/>`+
   (sub?`<line x1="${-m}" y1="0" x2="${m}" y2="0" vector-effect="non-scaling-stroke"/>`:`<line x1="${-m}" y1="0" x2="${m}" y2="0" vector-effect="non-scaling-stroke"/><line x1="0" y1="${-m}" x2="0" y2="${m}" vector-effect="non-scaling-stroke"/>`)+
   `</g>`
 }).join('')}</svg>`
}
function lab(){
 const f=get(), E=engines()
 if(!f?.analysis)return `<div class="blank">${t('labPickFirst')}${btn('select',t('backToSelect'))}</div>`
 const k=Object.keys(f.versions),qa=f.versions, base=qa.original
 const key=id+'/'+f.id
 if(!orders.has(key)||orders.get(key).length!==k.filter(e=>e!=='original').length)orders.set(key,k.filter(x=>x!=='original').sort(()=>Math.random()-.5))
 const vs=blind?['original',...orders.get(key)].filter(x=>qa[x]):k
 if(!qa[variant])variant=vs.at(-1)
 const label=e=>blind&&e!=='original'?t('blindCandidate',{code:String.fromCharCode(64+vs.indexOf(e))}):titleOf(f,e,E)
 const a=qa[variant],pt=manualPoint?.key===key?manualPoint.point:f.analysis[region]
 const protectable=!!base&&variant!=='original'&&engineKeys.includes(variant)
 const subjectRecovery=protectable?findSubjectRecovery({
  projectId:id,frame:f,base:variant,jobs:state.jobs,superseded:supersededSubjectJobs
 }):null
 const draft=protectable&&protection?.key===key&&protection.base===variant?protection:null
 const mix=mixFor(f)
 const strokes=draft?.strokes||[]
 const addCount=strokes.filter(s=>s.op!=='subtract').length
 const subCount=strokes.length-addCount
 const ring=strokes.length&&!zoom?protectionOverlay(base,strokes):''
 const renderImg=v=>`<img class="proof" alt="${esc(f.name)} · ${esc(label(v))}" style="${zoom?`width:${Math.min(qa[v].width,850)*zoom}px;height:${Math.min(qa[v].height,650)*zoom}px`:''}" src="${photo(f,zoom?'crop':'view',v,pt)}">`
 const dataRow=(name,sub)=>`<div class="metric">${name}<b>${sub}</b></div>`
 const isGrid=labLayout==='grid'&&vs.length>=2&&!draft?.picking
 const slots=isGrid?pickQuadVersions(vs,variant,quadSlots?.key===key?quadSlots.slots:null):[]
 const baseBadges=baselineBadges(f,t)
 return `<div class="workspace"><div class="library">
 <div class="toolbar"><b class="ellipsis">${esc(f.name)}</b>${btn('walk','‹','',`data-value="-1" aria-label="${esc(t('prevPhoto'))}"`)}${btn('walk','›','',`data-value="1" aria-label="${esc(t('nextPhoto'))}"`)}
 <div class="spacer"></div>${vs.length>=2?btn('labLayout',isGrid?t('viewSplit'):t('viewGrid'),isGrid?'active':''):''}${btn('blind',blind?t('revealNames'):t('blindMode'),blind?'active':'')}</div>
 <div class="filters">${vs.map(v=>btn('variant',esc(label(v))+(v===f.choice?' ✓':''),variant===v?'active':'',`data-value="${v}"`)).join('')}</div>
 ${base?(isGrid?quadGridHtml({frame:f,slots,allVersions:vs,activeVariant:variant,blind,zoom,pt,labelOf:label,photoUrl:photo,reviewQaFn:reviewQa,genre:reviewGenre(),baseQa:base,t,esc}):a.cropped?`<div class="compare" id="proof">${renderImg(variant)}<span class="tag right">${esc(label(variant))}</span></div>`:`<div class="compare" id="proof" style="--split:${split}%">
 ${renderImg(variant)}<div class="before">${renderImg('original')}</div><div class="line"></div>
 <span class="tag left">${t('baselineTag')}</span><span class="tag right">${esc(label(variant))}</span>
 ${ring}
 ${draft?.picking&&!zoom?`<button id="pickArea" aria-label="${t('pickingCenter')}"></button>`:`<input id="split" type="range" min="0" max="100" value="${split}" aria-label="${t('beforeAfter')}">`}</div>`)+
 `<div class="toolbar">${[0,1,2,4].map(n=>btn('zoom',n?n*100+'%':t('fullFrame'),zoom===n?'active':'',`data-value="${n}"`)).join('')}
 <div class="spacer"></div>${['shadow','detail'].map(r=>btn('region',r==='shadow'?t('shadowReg'):t('detailReg'),region===r&&zoom&&manualPoint?.key!==key?'active':'',`data-value="${r}"`)).join('')}</div>
 <p>${isGrid?(zoom?t('quadDragHint'):t('quadHint')):a.cropped?t('cropHint'):t('labHint')}</p>
 <div class="row"><b>${a.width} × ${a.height}</b>${baseBadges.map(b=>`<span class="badge-chip">${esc(b)}</span>`).join('')}<div class="spacer"></div>
 ${state.photoshop?btn('photoshop',t('sendToPhotoshop')):''}${f.photoshop&&(navigator.userAgent.includes('Windows')||navigator.userAgent.includes('Mac'))?btn('revealPs',t('openPsFolder')):''}${btn('tograde',t('continueGrade'))}${btn('choose',f.choice===variant&&f.mark==='edit'?t('selectedDelivery'):icon('check')+' '+t('chooseAndMark'),'primary')}</div>`:
 `<div class="compare"><img class="proof" alt="${esc(f.name)}" src="${photo(f,'view')}"></div><p>${t('labPreviewNote')}</p>`}
 </div><div class="inspector"><section class="details">
 <label class="lab-field"><small>${t('genre')}</small><select id="genre" aria-label="${t('genre')}" ${pendingGenre?'disabled':''}>${Object.keys(genres).map(k=>`<option value="${k}" ${reviewGenre()===k?'selected':''}>${t('genre_'+k)}</option>`).join('')}</select></label>
 ${Object.hasOwn(dict[getLang()],'hint_'+reviewGenre())?`<p>${t('hint_'+reviewGenre())}</p>`:''}
 ${f.kind==='jpeg'?`<p>${t('jpegHint')}</p>`:''}
 <small>${t('availableEngines')}</small>${(health.engines??state.engines??[]).map(({id:e,available:ok,installed:inst,enabled:en})=>{
 return `<div class="eng-row ${ok?'':'off'}"><label><input type="checkbox" name="engine-${e}" data-engine="${e}" ${chosen.has(e)&&ok?'checked':''} ${ok?'':'disabled'}>${E[e]}</label>${infoTip('eng-tip-lab-'+e,E[e],'engDesc_'+e,'engBest_'+e)}<div class="spacer"></div><span class="eng-state">${!ok?(inst&&en===false?t('switchedOff'):t('disconnected')):qa[e]?'✓':''}</span></div>`}).join('')}
 ${btn('trial',icon('play')+' '+t('genSingle'),'primary wide')}${btn('batch',t('genBatch',{n:state.inventory.length}),'wide')}
 <p>${t('engineBatchNote')}</p>
 ${a?.denoise?`<p class="${a.denoise.subjectConfirmed?'':'warn'}">${t(a.denoise.subjectConfirmed?'protectConfirmed':a.denoise.region==='image'?'protectImage':'protectWhole')}</p>`:''}
 ${a?.subject?`<hr><b>${t('subjectCoverage',{n:a.subject.coverage})}</b>
 <p class="${a.subject.coverage<1?'warn':''}">${t('subjectReview')}</p>
 <div class="row mask-tools">${btn('maskPreview',t('viewMask'))}${state.subject?btn('extendSubject',t('extendSubject')):''}</div>`:''}
 ${protectable?`<hr><b>${t('protectTitle')}</b>
 ${renderSubjectRecovery(subjectRecovery,{t,esc,busy:Boolean(subjectRecovery&&subjectRecoveryPending?.token===subjectRecovery.token)})}
 <label class="lab-field">${t('adaptive')}<select id="mixLevel">${['off','light','balanced','strong'].map(k=>`<option value="${k}" ${(mix?.level??'off')===k?'selected':''}>${t('mix_'+k)}</option>`).join('')}</select></label>
 <label class="lab-field">${t('edgeAmount')}<select id="edgeAmount">${[0,1,2].map(n=>`<option value="${n}" ${sharpLevel===n?'selected':''}>${t('edgeLevel'+n)}</option>`).join('')}</select></label>
 ${mix?`<p>${t('mixHint',{genre:t('genre_'+mix.genre)})}</p>${btn('fullMix',t('fullMix'),'wide',strokes.length?'disabled':'')}`:''}
 ${state.subject?btn('subject',strokes.length?t('subjectMulti',{add:addCount,sub:subCount}):t('subjectAuto'),'wide'):`<p>${t('subjectSetup')} <code>npm run setup:subject</code></p>`}
 <p>${t('protectHint')}</p>
 <div class="row mask-tools">${btn('pickAdd',t('pickAdd'),draft?.picking&&draft.tool==='add'?'active':'')}${btn('pickSub',t('pickSub'),draft?.picking&&draft.tool==='subtract'?'active':'')}
 <select id="protectRadius" aria-label="${t('protectRadius')}" title="${t('protectRadius')}">${[5,10,15,20,25,30,40,50].map(n=>`<option value="${n}" ${n/100===protectRadius?'selected':''}>${n}%</option>`).join('')}</select></div>
 ${draft?.picking||strokes.length?`<div class="row mask-tools">${draft?.picking?btn('stopPick',t('donePicking')):''}${strokes.length?btn('undoStroke',t('undoStroke'))+btn('clearCircle',t('clearCircle')):''}</div>`:''}
 ${strokes.length?`<p>${t('strokeCount',{add:addCount,sub:subCount})}</p>`:''}
 <div class="row">${btn('protect',t('protectSave'),'',addCount?'':'disabled')}</div>`:''}
 ${(()=>{
  if(!a)return ''
  const custom=manualPoint?.key===key&&customQa?.key===key+'/'+variant?customQa.data:null
  const bStat=a.cropped?null:custom?custom.base:base.shadow, cStat=custom?custom.current:a.shadow
  const ret=custom?custom.retained:a.retained, warns=custom?custom.warnings:a.warnings
  return `<hr><div class="row"><small>${custom?t('customQaTitle'):t('autoQaTitle')}</small><div class="spacer"></div>${manualPoint?.key===key?btn('autoQa',t('restoreAutoQa')):''}</div>
  ${dataRow(custom?t('patchLuma'):t('shadowLuma'),`${bStat?.mean??'—'} / ${cStat?.mean??'—'}`)}
  ${dataRow(t('lumaNoise'),`${bStat?.noise??'—'} / ${cStat?.noise??'—'}`)}
  ${dataRow(t('chromaNoise'),`${bStat?.chroma??'—'} / ${cStat?.chroma??'—'}`)}
  ${dataRow(t('brightPeaks'),`${bStat?.bright??'—'} / ${cStat?.bright??'—'}`)}
  ${dataRow(t('edgeRatio'),ret==null?'—':ret+'%')}
  ${reviewPanel(custom||a,base)}
  ${warns.filter(w=>!(a.denoise&&w.includes('Subject protection'))&&!['亮度变化','边缘减弱','反差增强','暗部彩噪','彩噪升高'].some(prefix=>w.startsWith(prefix))).map(w=>`<p class="warn">${esc(w)}</p>`).join('')}<p>${t('qaFootnote')}</p>`
 })()}
 </section></div></div>`
}
let reviewJob, recovering=false
function showDng(job){
 reviewJob=job
 const frame=state.items[job.frame-1], c=frame.candidate
 modal(recoveryDialog({frame,convert:state.converter,english:getLang()==='en',esc,btn,
  photo:photo(frame,'view'),candidate:c&&{...c,url:photo(frame,'candidate',c.id)}}))
}
async function recover(op,file){
 if(recovering||!reviewJob)return
 const job=reviewJob, frame=state.items[job.frame-1]
 const url=path('recover')+'&job='+job.id+'&op='+op+'&candidate='+(frame.candidate?.id||'')
 recovering=true
 modal('<p role="status">'+t('dngWait')+'</p>')
 try{
  await api(url,file||{})
  await refresh(true)
  if(dialog.open&&reviewJob===job){
   if(op==='manual'||op==='adobe')showDng(job)
   else dialog.close()
  }
 }catch(e){
  if(dialog.open)dialog.close()
  await refresh(true)
  toast(e.message)
 }finally{recovering=false}
}
dialog.addEventListener('change',e=>{
 if(e.target.id==='dngFile'&&e.target.files[0])void recover('manual',e.target.files[0])
})
function failureHint(job){
 const messages={
  RAW_DECODE:['全尺寸解码失败，可能是压缩模式不支持或数据损坏。','Full decode failed. Unsupported compression or damaged data is possible.'],
  RAW_OPEN:['无法打开 RAW，请检查格式及文件完整性。','Cannot open this RAW. Check its format and integrity.'],
  RAW_TIMEOUT:['解码超时，请检查存储设备或使用外部显影。','Decode timed out. Check storage or use an external developer.'],
  RAW_LIMIT:['RAW 超过 512 MiB，请使用外部显影。','RAW exceeds 512 MiB. Use an external developer.'],
  SOURCE_CHANGED:['源文件已变化，请在新项目中重新导入。','Source changed. Reimport into a new project.'],
  ENOSPC:['磁盘空间不足，请检查输出目录。','Insufficient space. Check the output disk.'],
  SUBJECT_UNCERTAIN:['未识别出可靠主体，未生成蒙版或新版本。可在降噪实验室手动圈选区域，或使用全图轻度保留细节。','No reliable subject found; no mask or version was created. Pick manual regions or use light full-frame detail preservation in Denoise Lab.'],
  SUBJECT_INVALID_OUTPUT:['主体模型输出异常，未生成蒙版。请重试或检查模型安装。','Subject model returned malformed data; no mask was created. Retry or check model setup.'],
  SUBJECT_SETUP_MISSING:['未安装主体识别模型，请先运行 npm run setup:subject。','Subject model not installed. Run npm run setup:subject first.'],
  SUBJECT_CHECKSUM_MISMATCH:['主体模型校验失败，请重新安装或校验模型。','Subject model checksum mismatch. Reinstall or verify the model.'],
  SUBJECT_RUNTIME_ERROR:['本地主体识别运行失败，请检查模型与运行环境。','Local subject inference failed. Check model and runtime setup.']
 }
 const hint=Object.hasOwn(messages,job.code)?messages[job.code][getLang()==='en'?1:0]:job.error
 return esc([job.code,hint].filter(Boolean).join(' · '))
}
function jobButtons(j){
 const attr='data-value="'+j.id+'"'
 if(j.status==='failed'){
  const pending=state.items[j.frame-1]?.candidate
  const restore=j.canRecover?btn('recoverDng',t(pending?'reviewDng':'recoverDng'),'primary',attr):''
  return restore+(pending&&j.canRecover?'':btn('retry',t('retry'),'',attr))
 }
 return ['queued','blocked'].includes(j.status)&&j.type!=='scan'?btn('cancel',t('cancel'),'',attr):''
}
function queue(){
 const jobs=state.jobs,failed=jobs.filter(j=>j.status==='failed').length, E=engines(), T=tasks(), S=stages()
 const done=jobs.filter(j=>j.status==='done').length
 const times=new Map()
 for(const j of jobs)if(j.status==='done'){
  const key=j.engine+j.type
  if(!times.has(key))times.set(key,[])
  times.get(key).push(j.duration)
 }
 let eta=0
 for(const j of jobs.filter(busy)){
  const samples=times.get(j.engine+j.type)?.slice(-5)
  if(!samples){eta=null;break}
  eta+=samples.reduce((s,v)=>s+v,0)/samples.length
 }
 const rows=jobs.filter(j=>jobFilter==='all'||j.status===jobFilter)
 const rank={running:0,failed:1,blocked:2,queued:3,done:4,cancelled:5}
 rows.sort((a,b)=>rank[a.status]-rank[b.status]||(a.status==='done'?b.started-a.started:0))
 const total=jobs.filter(j=>j.status!=='cancelled').length
 const finished=jobs.filter(j=>['done','cancelled'].includes(j.status)).length
 return `<div class="panel"><div class="row"><h2>${state.paused?t('queuePaused'):jobs.some(busy)?t('queueRunning'):t('queueIdle')}</h2>${(health.onnxCpuSession??state.onnxCpuSession)?.enabled?`<span class="src-badge src-warn" data-cpu-session-badge>${esc(t('cpuModeActive'))}</span>`:''}<div class="spacer"></div>
 ${failed?btn('retryAll',t('retryAllFailed',{n:failed})):''}
 ${finished?btn('clearJobs',t('clearFinished')):''}
 ${btn('pause',state.paused?t('resumeAll'):t('pauseAll'),'primary')}</div>
 ${renderQueueSourceSummary(state.items,t,esc)}
 <p>${t('queueSummary',{done,total,failed})}${eta?t('queueEta',{sec:Math.ceil(eta/1000)}):''}${t('queueFooter')}</p>
 <div class="track"><div style="width:${total?done/total*100:0}%"></div></div></div>
 ${state.cache?`<div class="panel"><div class="row"><b>${t('cacheTitle')} · ${fmtBytes(state.cache.totalBytes)}</b><div class="spacer"></div>
 ${btn('clearCache',t('clearUnusedCache',{size:fmtBytes(state.cache.reclaimableBytes),n:state.cache.reclaimableCount}),'',state.cache.reclaimableCount&&!jobs.some(busy)?'':'disabled')}</div>
 <p>${t('cacheBreakdown',{active:fmtBytes(state.cache.activeVersionsBytes),reclaimable:fmtBytes(state.cache.reclaimableBytes),previews:fmtBytes(state.cache.previewsBytes),deliveries:fmtBytes(state.cache.deliveriesBytes)})}</p></div>`:''}
 <div class="filters">${Object.entries({all:t('filter_all'),...S}).map(([k,v])=>btn('jobfilter',v,jobFilter===k?'active':'',`data-value="${k}"`)).join('')}</div>
 <div class="table">${rows.slice(0,queueLimit).map(j=>`<div class="tr"><div><b>${esc(state.items[j.frame-1]?.name)}</b><p>${j.grade?t('task_grade'):T[j.type]} ${titleOf(state.items[j.frame-1],j.engine,E)} · ${t('attemptN',{n:j.attempt||1})}</p>
 ${retryNotice(j,getLang())?`<p class="retry-info">${esc(retryNotice(j,getLang()))}</p>`:''}
 ${j.error?`<p class="warn">${failureHint(j)}</p>`:""}${j.recovered?`<p>DNG · ${esc(j.recovered)}</p>`:""}</div><em class="${j.status}">${S[j.status]}</em>
 <span>${j.duration!=null?(j.duration/1000).toFixed(1)+' s':'—'}</span>
 <div class="job-buttons">${jobButtons(j)}</div></div>`).join('')||`<p>${t('noJobs')}</p>`}</div>
 ${rows.length>queueLimit?btn('more',t('loadMore')):''}`
}
let queueLimit=100
const deliveryDefaults=()=>({sizes:[2048],border:false,info:false,brandIcon:'auto',cameraLabel:'',wmEnabled:false,wmId:'',wmPos:'bottom-right',wmScale:18,wmOpacity:80})
let deliveryPrefs=deliveryDefaults()
function activeWatermarkId(){
 const list=state.watermarks||[]
 return list.some(w=>w.id===deliveryPrefs.wmId)?deliveryPrefs.wmId:''
}
function deliveryPayload(){
 const wmId=deliveryPrefs.wmEnabled?activeWatermarkId():''
 if(deliveryPrefs.wmEnabled&&!wmId)throw Error(t('selectWatermark'))
 return {
  sizes:deliveryPrefs.sizes,
  border:deliveryPrefs.border,
  info:deliveryPrefs.border&&deliveryPrefs.info,
  brandIcon:deliveryPrefs.border&&deliveryPrefs.info?deliveryPrefs.brandIcon:'auto',
  cameraLabel:deliveryPrefs.border&&deliveryPrefs.info?deliveryPrefs.cameraLabel:'',
  watermark:wmId?{id:wmId,position:deliveryPrefs.wmPos,scale:deliveryPrefs.wmScale,opacity:deliveryPrefs.wmOpacity}:null
 }
}
function deliver(){
 const rows=state.inventory,ready=rows.filter(r=>r.ready).length, E=engines()
 const first=rows.find(r=>r.ready)
 const firstFrame=first?state.items.find(x=>x.id===first.id):null
 const wmId=deliveryPrefs.wmEnabled?activeWatermarkId():''
 const qs=first?new URLSearchParams({
  f:String(first.id),border:String(+deliveryPrefs.border),info:String(+(deliveryPrefs.border&&deliveryPrefs.info)),v:first.sha256,
  ...(deliveryPrefs.border&&deliveryPrefs.info?{brandIcon:deliveryPrefs.brandIcon,cameraLabel:deliveryPrefs.cameraLabel}:{}),
  ...(wmId?{wm:wmId,wmPos:deliveryPrefs.wmPos,wmScale:String(deliveryPrefs.wmScale),wmOpacity:String(deliveryPrefs.wmOpacity)}:{})
 }).toString():''
 const preview=first?path('delivery-preview')+'&'+qs:''
 const canReveal=navigator.userAgent.includes('Windows')||navigator.userAgent.includes('Mac')
 return `<div class="panel"><small>${t('deliverEyebrow')}</small><h2>${t('deliverReady',{ready,total:rows.length})}</h2>
 <p>${t('deliverNote')}</p>
 <div class="toolbar">${btn('export',t('exportMissing',{n:rows.length-ready}),'primary',ready===rows.length?'disabled':'')}
 ${btn('pack',t('packVerify'),'',!rows.length||ready!==rows.length?'disabled':'')}${btn('sidecarSync',t('sidecarSyncBtn'),'',!state.items?.length?'disabled':'')}${btn('inventory',t('downloadInventory'))}${btn('verify',t('refreshVerify'))}</div></div>
 ${deliveryPanel({rows,prefs:{...deliveryPrefs,wmId:activeWatermarkId()},lang:getLang(),btn,esc,preview,firstFrame,watermarks:state.watermarks||[]})}
 ${(state.sidecars||[]).map((s,i)=>`<div class="panel"><b>${t('sidecarSnapshot',{n:s.count,time:new Date(s.created).toLocaleString()})}</b><p>${s.mergeExisting===false?t('scNewBundle'):s.conflictCount?t('sidecarConflicts',{n:s.conflictCount}):t('sidecarNoConflicts')}${s.skippedCount?' · '+t('scSkipped',{n:s.skippedCount}):''} · SHA-256 ✓</p><p>${esc(s.dir)}</p>${!i&&canReveal?btn('revealSidecar',t('openLatestFolder')):''}</div>`).join('')}
 ${state.batches.map((b,i)=>`<div class="panel"><b>${t('batchSnapshot',{n:b.count,time:new Date(b.created).toLocaleString()})}</b>${b.options?`<p>${esc(b.options.sizes.map(n=>n||t('fullSize')).join(' · '))} · ${b.totalFiles} JPEG · SHA-256 ✓</p>`:''}<p>${esc(b.dir)}</p>${!i&&canReveal?btn('reveal',t('openLatestFolder')):''}</div>`).join('')}
 <div class="table">${rows.map(r=>`<div class="tr"><div><b>${esc(r.name)}</b><p>${titleOf(state.items[r.id-1],r.engine,E)} · ${r.ready?r.width+' × '+r.height:t('waitExport')}</p></div><em class="${r.ready?'done':'pending'}">${r.ready?t('statusReady'):t('statusMissing')}</em>
 ${btn('edit',t('changeVersion'),'',`data-value="${r.id}"`)}${r.ready?`<a href="${photo({id:r.id},'final')}" download>${t('download')}</a>`:'<span></span>'}</div>`).join('')||`<p>${t('deliverEmpty')}</p>`}</div>`
}
function render(){
 const elem=document.activeElement, restoreId=(elem?.id==='search'||elem?.id==='cameraLabelOpt')?elem.id:'', pos=restoreId?elem.selectionStart:0
 const T=titles(), E=engines()
 $('#workflowLabel').textContent=t('workflow')
 $('#helpBtn').innerHTML=`${t('shortcuts')} <kbd>?</kbd>`
 $('#newBtn').textContent=t('newProjectBtn')
 $('#langBtn').textContent=getLang()==='zh'?'EN':'中文'
 $('#project').innerHTML=icon('folder')+`<span class="ellipsis">${esc(state.name||t('selectProject'))}</span>`+' ﹀'
 const work=state.jobs?.filter(busy).length||0, fail=state.jobs?.filter(j=>j.status==='failed').length||0
 $('#nav').innerHTML=tabKeys.map(k=>btn(k,icon(k)+T[k]+(k==='queue'&&(work||fail)?`<strong>${work||fail}</strong>`:''),tab===k?'active':'')).join('')
 status()
 const length=state.items?.length
 if(!length){
 main.innerHTML=`<div class="welcome"><div class="ridge"><div class="sun"></div></div><small>ShibaRAW — AI Photography Workflow</small><h1>Your photos. Your style. Your local AI.</h1><p>${t('welcomeDesc')}</p>
 <div class="row">${btn('new',t('importPhotos'),'primary')}${btn('openLocalFolder',icon('folder')+' '+t('openFolderBtn'))}${btn('demo',t('tryDemo'))}${state.source?btn('source',t('readSource',{name:esc(state.source)})):''}</div></div>`
 return
 }
 main.innerHTML=`<div class="heading"><div><div class="eyebrow">WORKSPACE &nbsp; / &nbsp; ${String(tabKeys.indexOf(tab)+1).padStart(2,'0')}</div>
 <h1>${T[tab]}</h1></div><div class="spacer"></div>
 <div class="stats"><span><b>${length}</b> ${t('statPhotos')}</span><span><b>${state.inventory.length}</b> ${t('statPicks')}</span>
 <span><b>${state.inventory.filter(r=>r.ready).length}</b> ${t('statReady')}</span></div></div>
 ${work||fail||state.paused?`<button class="notice" data-do="queue">${state.paused?t('pausedPrefix'):''}${t('noticeWork',{n:work})} &nbsp; ${fail?t('noticeFail',{n:fail}):t('viewQueue')} ${icon('arrow')}</button>`:''}
 ${{select:sheet,lab,grade:()=>gradePage({f:get(),id,engines:E,btn,icon,esc,photo,selected:state.inventory.length,force:gradeBase,state,getState:()=>state,toast,render,action,ask,refreshState:()=>refresh(true),jumpToFrame:fid=>{focus=fid;variant='';cullPreview=null;render()}}),queue,deliver}[tab]()}`
 if(tab==='grade'){gradeBase='';mountEditor()}
 if(restoreId&&$('#'+restoreId)){$('#'+restoreId).focus();$('#'+restoreId).setSelectionRange(pos,pos)}
}

function walk(n){
 const l=['lab','grade'].includes(tab)?state.items.filter(f=>f.analysis):list()
 if(!l.length)return
 const idx=Math.max(0,Math.min(l.length-1,l.findIndex(f=>f.id===focus)+n))
 focus=l[idx].id;variant='';cullPreview=null;page=Math.floor(idx/pageSize);render()
 main.querySelector('.selected')?.scrollIntoView({block:'nearest'})
}
function openSidecarReview(){
 const project=id
 modal(`<small>LIGHTROOM CLASSIC · XMP SIDECAR</small><h2>${t('sidecarTitle')}</h2>
  <p>${t('sidecarDesc')}</p>
  <label class="dc-opt"><input type="checkbox" id="scIncludeLabel"><span>${t('sidecarIncludeLabel')}</span></label>
  <label class="dc-opt"><input type="checkbox" id="scMergeExisting" checked><span>${t('sidecarMergeExisting')}</span></label>
  <div id="scSkipRow" hidden><label class="dc-opt"><input type="checkbox" id="scSkip"><span>${t('scSkip')}</span></label></div>
  <div id="scReview" aria-live="polite"></div>
  <div class="row"><button type="button" class="primary" id="scConfirm" disabled>${t('sidecarExportBtn')}</button>
  <button type="button" id="scRefresh">${t('scRefresh')}</button>${btn('close',t('cancel'))}</div>`)
 const panel=$('#scReview'),confirm=$('#scConfirm'),refreshPlan=$('#scRefresh')
 const label=$('#scIncludeLabel'),merge=$('#scMergeExisting'),skip=$('#scSkip'),skipRow=$('#scSkipRow')
 const current=()=>panel.isConnected&&dialog.open&&id===project
 let review=null,serial=0
 async function update(){
  const request=++serial
  review=null
  confirm.disabled=true
  refreshPlan.disabled=true
  panel.textContent=t('scChecking')
  if(!merge.checked){skip.checked=false;skipRow.hidden=true}
  const options={mark:'edit',includeLabel:label.checked,mergeExisting:merge.checked,skipUnmergeable:skip.checked}
  try{
   const plan=await api(path('sidecar-plan')+'&mark=edit&includeLabel='+Number(options.includeLabel)
    +'&mergeExisting='+Number(options.mergeExisting)+'&skipUnmergeable='+Number(options.skipUnmergeable))
   if(!current()||request!==serial)return
   skipRow.hidden=!plan.warningCount&&!skip.checked
   const rows=plan.items.filter(x=>x.warning||x.conflicts.length||x.localGradeScope)
    .map(x=>{
     const notes=x.warning?[t('scUnreadable')]:x.conflicts.map(c=>c.key+' '+String(c.existing).slice(0,80)+' → '+c.incoming)
     if(x.skipped)notes.unshift(t('scSkipped',{n:1}))
     else if(x.localGradeScope)notes.push(t('scLocal'))
     return `<li><code>${esc(x.sidecarName)}</code> — ${esc(notes.join(' · '))}</li>`
    }).join('')
   panel.innerHTML=`<p><b>${t('sidecarSummary',{total:plan.total,graded:plan.withGrade,rated:plan.withRating,existing:plan.existingCount})}</b></p>
    ${plan.items.some(x=>/\.jpe?g$/i.test(x.name))?`<p>${t('scJpeg')}</p>`:''}
    ${plan.skippedCount?`<p class="warn">${t('scPartial',{n:plan.skippedCount,out:plan.total-plan.skippedCount})}</p>`
     :plan.warningCount?`<p class="warn">${t('scWarnings',{n:plan.warningCount})}</p>`:''}
    ${!options.mergeExisting&&plan.existingCount?`<p class="warn">${t('scFresh')}</p>`:''}
    ${plan.conflictCount?`<p class="warn">${t('sidecarConflicts',{n:plan.conflictCount})}</p>`:options.mergeExisting&&!plan.warningCount?`<p>${t('sidecarNoConflicts')}</p>`:''}
    ${rows?`<ul class="dc-notes">${rows}</ul>`:''}`
   if(plan.total&&plan.planDigest&&!plan.blocked){
    review={...options,planDigest:plan.planDigest}
    confirm.disabled=false
   }
  }catch(e){if(current()&&request===serial)panel.textContent=e.message}
  finally{if(current()&&request===serial)refreshPlan.disabled=false}
 }
 label.onchange=merge.onchange=skip.onchange=refreshPlan.onclick=update
 confirm.onclick=async()=>{
  if(!current()||!review||confirm.disabled)return
  confirm.disabled=label.disabled=merge.disabled=skip.disabled=refreshPlan.disabled=true
  const approved=review
  review=null
  try{
   const res=await action('exportSidecar',approved)
   if(current())dialog.close()
   toast(t('sidecarExported',{n:res.count}))
  }catch(e){
   if(!current())return
   panel.textContent=e.message.includes('SIDECAR_STALE')?t('scStale'):e.message
   label.disabled=merge.disabled=skip.disabled=refreshPlan.disabled=false
  }
 }
 return update()
}
async function dispatch(op,value,el=null){
 const f=get()
 if(['new','demo','upload','source','openLocalFolder','submitFolderPath'].includes(op)&&uploading)return toast(t('importingWait'))
 if(op==='close')return dialog.close()
 if(op==='connSwitch'){
  const allEs=health.engineState??state.engineState
  if(!allEs)return toast(t('staleServer'))
  const es=allEs[value]
  const name=value==='scunet_onnx'?'SCUNet ONNX':'waifu2x'
  if(es?.installed){
   const next=!es.enabled
   const res=await action('toggleEngine',{engine:value,enabled:next})
   if(res?.engineState){health={...health,engineState:res.engineState};status()}
   await check()
   return toast(t(next?'connEnabled':'connDisabled',{name}))
  }
  if(value==='scunet_onnx'){
   return modal(`<small>LOCAL ONNX ENGINE</small><h2>${t('setupScunetTitle')}</h2><p>${t('setupScunetBody')}</p>
    <p><code>npm run setup:denoise:gpu -- scunet</code></p>
    <div class="row">${btn('installScunet',t('setupScunetBtn'),'primary')}${btn('close',t('cancel'))}</div>`)
  }
  return modal(`<small>LOCAL EXECUTABLE</small><h2>${t('setupWaifuTitle')}</h2><p>${t('setupWaifuBody')}</p>
   <p><code>$env:RETOUCH_MODEL = "C:\\path\\to\\waifu2x-ncnn-vulkan.exe"</code></p>
   <p><code>export RETOUCH_MODEL="/path/to/waifu2x-ncnn-vulkan"</code></p>
   <p>${t('setupWaifuNote')}</p>
   <div class="row">${btn('close',t('confirmAction'),'primary')}</div>`)
 }
 if(op==='installScunet'){
  modal(`<small>LOCAL ONNX ENGINE</small><h2>${t('setupScunetTitle')}</h2><p id="scunetStatus" role="status">${t('setupScunetWait')}</p>`)
  try{
   const res=await action('setupScunet')
   if(res.installed){
    await check()
    if($('#scunetStatus'))dialog.close()
    return toast(t('connEnabled',{name:'SCUNet ONNX'}))
   }
   while(true){
    await new Promise(ok=>setTimeout(ok,800))
    await check()
    const sc=health.engineState?.scunet_onnx
    if(!sc)break
    const el=$('#scunetStatus')
    if(el&&sc.installing&&sc.received>0&&sc.total>0){
     const pct=Math.min(99,Math.round(sc.received*100/sc.total))
     el.textContent=t('setupScunetProgress',{done:(sc.received/1048576).toFixed(1),total:(sc.total/1048576).toFixed(1),pct})
    }
    if(!sc.installing){
     await refresh(true)
     if($('#scunetStatus'))dialog.close()
     if(sc.installed)return toast(t('connEnabled',{name:'SCUNet ONNX'}))
     return toast(sc.error||t('reqFailed'))
    }
   }
  }catch(e){
   if($('#scunetStatus'))dialog.close()
   return toast(e.message)
  }
 }
 if(op==='openLocalFolder'){
  if(pickingFolder)return
  pickingFolder=true
  try{
   const picked=window.shibaDesktop?.pickFolder
    ?await window.shibaDesktop.pickFolder()
    :await api(path('action'),{op:'pickFolder'})
   if(picked?.cancelled||!picked?.path)return
   const res=await api(path('action'),{op:'openFolder',folderPath:picked.path})
   dialog.close();reset(res.id);await refresh(true)
   return toast(t('openFolderOpened',{name:res.name,n:res.count}))
  }finally{pickingFolder=false}
 }
 if(op==='submitFolderPath'){
  const folderPath=($('#localFolderPath')?.value||'').trim()
  if(!folderPath)return toast(t('openFolderPathHint'))
  const res=await api(path('action'),{op:'openFolder',folderPath})
  dialog.close();reset(res.id);await refresh(true)
  return toast(t('openFolderOpened',{name:res.name,n:res.count}))
 }
 if(op==='desktopUpdate' && window.shibaDesktop?.verifyOfflineUpdate){
  const {appVersion,platform,arch}=await api('/models')
  modal(`<div class="update-pane">
   <div class="update-heading"><img src="/shibaraw.svg" alt="" width="54" height="54"><div>
    <small>SHIBARAW · ${esc(platform==='win32'?'Windows':platform==='darwin'?'macOS':platform)} / ${esc(arch)}</small><h2>${t('offlineCheck')}</h2>
   </div></div>
   <div class="update-version"><span>${t('installedVersion')}</span><b>v${esc(appVersion)}</b></div>
   <p>${t('offlineHint')}</p>
   <label><input type="checkbox" id="rollbackCheck">${t('offlineRollback')}</label>
   <div id="installerResult" role="status" aria-live="polite"></div>
   <div class="row">${btn('modelManager',t('modelMgrBtn'),'link')}${btn('checkInstaller',t('offlineChoose'),'primary')}</div>
   <div class="sub">${t('offlineNote')}</div></div>`)
  return
 }
 if(op==='checkInstaller' && window.shibaDesktop?.verifyOfflineUpdate){
  const output=$('#installerResult'),button=$('[data-do="checkInstaller"]'),rollback=$('#rollbackCheck')
  if(!output||!button||button.disabled)return
  button.disabled=rollback.disabled=true
  output.className=''
  output.textContent=t('offlinePending')
  try{
   const result=await window.shibaDesktop.verifyOfflineUpdate(rollback.checked)
   if(result.cancelled){output.textContent='';return}
   if(!result.verified){output.className='warn';output.textContent=t('offlineBlocked');return}
   const kind={'update-available':'offlineNew','up-to-date':'offlineSame','rollback-available':'offlineOld'}[result.status]
   output.innerHTML=`<b>${esc(t(kind,{v:result.version}))}</b><div>${esc(result.filename)} · ${fmtBytes(result.size)}</div><code>SHA-256 · ${esc(result.sha256)}</code>`
  }catch{
   output.className='warn'
   output.textContent=t('offlineFailed')
  }finally{button.disabled=rollback.disabled=false;rollback.checked=false}
  return
 }
 if(op==='toggleOnnxCpuSession'){
  if(cpuSessionBusy)return
  cpuSessionBusy=true
  if(el)el.disabled=true
  try{
   const res=await api(path('action'),{op:'setOnnxCpuSession',enabled:value==='1'})
   if(res?.onnxCpuSession){
    health={...health,onnxCpuSession:res.onnxCpuSession}
    state={...state,onnxCpuSession:res.onnxCpuSession}
    status()
    if(tab==='queue')render()
    toast(t(res.onnxCpuSession.enabled?'cpuModeEnabledToast':'cpuModeDisabledToast'))
   }
   return await dispatch('modelManager')
  }finally{
   cpuSessionBusy=false
   if(el)el.disabled=false
  }
 }
 if(op==='modelManager'){
  const renderModelModal=env=>{
   const cpu=env.onnxCpuSession
   const modeLabel=window.shibaDesktop?.isDesktop||env.desktopMode?t('envModeDesktop'):t('envModeBrowser')
   const memText=`${(env.hardware.freeMemoryBytes/1073741824).toFixed(1)} / ${(env.hardware.totalMemoryBytes/1073741824).toFixed(1)} GB · ${env.hardware.cpuCount} CPU`
   const diskText=env.hardware.diskFreeBytes!=null?fmtBytes(env.hardware.diskFreeBytes):'—'
   const notifyChecked=localStorage.shibaNotify==='1'?'checked':''
   const rows=env.models.map(m=>{
    const pct=m.total>0?Math.min(99,Math.round(m.received*100/m.total)):0
    const statusText=m.installing?`${t('modelInstalling')} ${pct}%`:!m.runtimeReady?t('modelRuntimeMissing'):m.installed?t('modelInstalled'):t('modelMissing')
    return `<div class="model-row">
     <div class="model-info"><b>${esc(m.name)}</b>
      <div class="model-meta"><em class="${m.installed?'done':m.installing?'running':'pending'}">${esc(statusText)}</em><span>${fmtBytes(m.size)}</span><span>${esc(m.license)}</span><span>${t('modelRamHint',{mb:m.ramHintMb})}</span></div>
      ${!m.runtimeReady?`<div class="model-meta warn">${esc(t('modelRuntimeSetup',{cmd:m.setupCmd}))}</div>`:''}
      ${m.error?`<div class="model-meta warn">${esc(m.error)}</div>`:''}
     </div>
     <div class="model-actions">
      ${!m.filePresent&&m.runtimeReady?btn('installManagedModel',t('modelInstallBtn'),'primary',`data-value="${m.id}" ${m.installing?'disabled':''}`):''}
      ${m.filePresent?btn('verifyManagedModel',t('modelVerifyBtn'),'',`data-value="${m.id}" ${m.installing?'disabled':''}`):''}
      ${m.filePresent?btn('removeManagedModel',t('modelRemoveBtn'),'danger',`data-value="${m.id}" ${m.installing?'disabled':''}`):''}
     </div>
    </div>`
   }).join('')
   modal(`<div id="modelMgrModal"><small>RUNTIME &amp; LOCAL MODELS · v${esc(env.appVersion)} · ${esc(modeLabel)}</small>
    <div class="model-head"><h2>${t('modelMgrTitle')}</h2>${window.shibaDesktop?.verifyOfflineUpdate?btn('desktopUpdate',t('offlineCheck')):''}</div>
    <p>${t('modelMgrDesc')}</p>
    <div class="env-grid">
     <div class="env-card"><small>${t('envAccel')}</small><b>${cpu?.enabled?t('cpuModeActive'):esc(env.acceleration.label)}</b></div>
     <div class="env-card"><small>${t('envMemory')}</small><b>${esc(memText)}</b></div>
     <div class="env-card"><small>${t('envDisk')}</small><b>${esc(diskText)}</b></div>
     <div class="env-card"><small>${t('envPolicy')}</small><b>${t('envPolicyOffline')}</b></div>
    </div>
    ${cpu?.supported?`<div class="model-row">
     <div class="model-info"><b>DRUNet / SCUNet</b><div class="model-meta">${t('cpuModeHint')}</div></div>
     <div class="model-actions">${btn('toggleOnnxCpuSession',t(cpu.enabled?'cpuModeDisable':'cpuModeEnable'),'',`data-value="${cpu.enabled?'0':'1'}"`)}</div>
    </div>`:''}
    <p><b>${t('modelFootprint',{used:fmtBytes(env.totalInstalledBytes),total:fmtBytes(env.totalCatalogBytes)})}</b></p>
    <div class="model-list">${rows}</div>
    <label class="dc-opt"><input type="checkbox" id="notifyOpt" name="notifyOpt" ${notifyChecked}><span>${t('notifyToggle')}</span></label></div>`)
   if(env.models.some(m=>m.installing)){
    modelPollTimer=setInterval(safe(async()=>{
     if(!dialog.open||!$('#modelMgrModal'))return clearModelPoll()
     const latest=await api('/models')
     const stillInstalling=latest.models.some(m=>m.installing)
     if(!stillInstalling){
      clearModelPoll()
      await check();await refresh(true,{skipRender:false})
      const failed=latest.models.find(m=>m.error)
      if(failed)toast(failed.error)
     }
     if(dialog.open&&$('#modelMgrModal'))renderModelModal(latest)
    }),1000)
   }
  }
  renderModelModal(await api('/models'))
  return
 }
 if(op==='installManagedModel'){
  const env=await api('/models')
  const target=env.models.find(x=>x.id===value)
  const label=target?.name||value
  const res=await api(path('action'),{op:'installModel',model:value})
  toast(res.error||(res.installed?t('modelInstalled'):t('modelInstallStarted',{name:label})))
  await check()
  return dispatch('modelManager')
 }
 if(op==='verifyManagedModel'){
  const res=await api(path('action'),{op:'verifyModel',model:value})
  return toast(t('modelVerifiedToast',{name:res.name,size:fmtBytes(res.size)}))
 }
 if(op==='removeManagedModel'){
  const env=await api('/models')
  const m=env.models.find(x=>x.id===value)
  if(!m||!await ask(t('modelRemoveConfirm',{name:m.name,size:fmtBytes(m.actualSize||m.size)})))return
  const res=await api(path('action'),{op:'removeModel',model:value})
  await check();await refresh(true)
  toast(t('modelRemovedToast',{name:m.name,size:fmtBytes(res.freedBytes)}))
  return dispatch('modelManager')
 }
 if(op==='lang'){setLang(getLang()==='zh'?'en':'zh');return render()}
 if(op==='new')return newProject()
 if(op==='projects'){
  const cat=await api('/projects')
  const s=cat.summary
  const rows=cat.projects.map(p=>{
   const badges=[p.meta?.client,p.meta?.shootDate,...(p.meta?.tags||[])].filter(Boolean).slice(0,5)
   return `<div class="proj-row" data-proj-hay="${esc([p.name,p.meta?.client,...(p.meta?.tags||[]),...(p.cameras||[])].join(' ').toLowerCase())}" data-proj-status="${esc(p.meta?.status||'active')}">
    <div class="proj-info">${btn('switch',`<span class="ellipsis">${esc(p.name)} · ${p.count}</span>`,p.id===id?'active':'',`data-value="${p.id}"`)}
     <div class="proj-meta">${esc(t('projStatus_'+(p.meta?.status||'active')))} · ${t('projStats',{picks:p.picks,ready:p.ready,size:fmtBytes(p.cacheBytes)})}${badges.length?' · '+badges.map(b=>`<code>${esc(b)}</code>`).join(' '):''}</div>
    </div>
    <div class="proj-actions">${btn('editProjectMeta',t('projMetaBtn'),'',`data-value="${p.id}"`)}${btn('archiveProject',t('projArchiveBtn'),'',`data-value="${p.id}"`)}${btn('renameProject',t('rename'),'',`data-value="${p.id}"`)}${btn('deleteProject',t('delete'),'danger',`data-value="${p.id}"`)}</div>
   </div>`
  }).join('')
  modal(`<small>PHOTOGRAPHY PROJECTS</small><h2>${t('manageProjects')}</h2>
   <p>${t('projSummary',{n:s.totalProjects,photos:s.totalPhotos,picks:s.totalPicks,size:fmtBytes(s.totalBytes),reclaim:fmtBytes(s.totalReclaimableBytes)})}</p>
   <div class="row" style="margin-bottom:8px"><input id="projSearch" name="projSearch" aria-label="${esc(t('projSearchPlaceholder'))}" placeholder="${t('projSearchPlaceholder')}" style="flex:1"><select id="projStatusFilter" name="projStatusFilter" aria-label="${t('projStatusLabel')}"><option value="all">${t('projStatus_all')}</option><option value="active">${t('projStatus_active')}</option><option value="delivered">${t('projStatus_delivered')}</option><option value="archived">${t('projStatus_archived')}</option></select></div>
   <div id="projList">${rows}</div>
   <p>${t('deleteProjectNote')}</p>${btn('new',t('newProjectBtn'),'primary wide')}`)
  const filterProj=()=>{
   const q=($('#projSearch')?.value||'').trim().toLowerCase()
   const st=$('#projStatusFilter')?.value||'all'
   for(const el of dialog.querySelectorAll('#projList .proj-row')){
    const ok=(st==='all'||el.dataset.projStatus===st)&&(!q||el.dataset.projHay.includes(q))
    el.hidden=!ok
   }
  }
  $('#projSearch').oninput=filterProj
  $('#projStatusFilter').onchange=filterProj
  return
 }
 if(op==='editProjectMeta'){
  const target=state.projects.find(x=>x.id===value);if(!target)return
  const m=target.meta||{client:'',shootDate:'',tags:[],status:'active',notes:''}
  return modal(`<small>PROJECT METADATA</small><h2>${esc(target.name)}</h2>
   <label class="dc-field"><span>${t('projClient')}</span><input id="pmClient" name="pmClient" maxlength="60" value="${esc(m.client||'')}"></label>
   <label class="dc-field"><span>${t('projDate')}</span><input id="pmDate" name="pmDate" type="date" value="${esc(m.shootDate||'')}"></label>
   <label class="dc-field"><span>${t('projTags')}</span><input id="pmTags" name="pmTags" maxlength="200" placeholder="${t('projTagsHint')}" value="${esc((m.tags||[]).join(', '))}"></label>
   <label class="dc-field"><span>${t('projStatusLabel')}</span><select id="pmStatus" name="pmStatus">${['active','delivered','archived'].map(k=>`<option value="${k}" ${m.status===k?'selected':''}>${t('projStatus_'+k)}</option>`).join('')}</select></label>
   <label class="dc-field"><span>${t('projNotes')}</span><input id="pmNotes" name="pmNotes" maxlength="240" value="${esc(m.notes||'')}"></label>
   <div class="row" style="margin-top:10px">${btn('saveProjectMeta',t('confirmAction'),'primary',`data-value="${target.id}"`)}${btn('close',t('cancel'))}</div>`)
 }
 if(op==='saveProjectMeta'){
  await api('/action?id='+value,{op:'updateProjectMeta',target:value,meta:{
   client:$('#pmClient')?.value||'',
   shootDate:$('#pmDate')?.value||'',
   tags:$('#pmTags')?.value||'',
   status:$('#pmStatus')?.value||'active',
   notes:$('#pmNotes')?.value||''
  }})
  dialog.close();toast(t('projMetaSaved'));return refresh(true)
 }
 if(op==='archiveProject'){
  const target=state.projects.find(x=>x.id===value);if(!target)return
  const reclaim=await ask(t('projArchiveConfirm',{name:target.name}))
  if(!reclaim)return
  const res=await api('/action?id='+value,{op:'archiveProject',target:value,reclaimCache:false})
  dialog.close();toast(t('projArchived',{picks:res.manifest?.totals?.picks||0}));return refresh(true)
 }
 if(op==='workflowModal'){
  const wfs=state.workflows||[]
  if(!wfs.length)return toast(t('reqFailed'))
  const wfId=value||wfs[0].id
  const plan=await api(path('workflow-plan')+'&workflowId='+encodeURIComponent(wfId))
  const opts=wfs.map(w=>`<option value="${esc(w.id)}" ${w.id===wfId?'selected':''}>${esc(getLang()==='en'&&w.nameEn?w.nameEn:w.name)}</option>`).join('')
  return modal(`<small>AUTOMATED WORKFLOW PIPELINE</small><h2>${t('workflowTitle')}</h2>
   <p>${t('workflowDesc')}</p>
   <label class="dc-field"><span>${t('workflowPresetLabel')}</span><select id="wfSelect" name="wfSelect">${opts}</select></label>
   <p><b>${t('workflowSummary',{promote:plan.willPromoteCount,picks:plan.targetPickCount,engines:esc(plan.denoiseEngines.join(', ')||'—'),anomalies:plan.anomalyCount})}</b></p>
   ${plan.anomalyCount?`<p class="warn">${t('workflowAnomalyWarn',{n:plan.anomalyCount})}</p>`:''}
   <div class="row" style="margin-top:10px">${btn('runWorkflowConfirm',t('workflowRunBtn'),'primary',`data-value="${esc(wfId)}"`)}${btn('close',t('cancel'))}</div>`)
 }
 if(op==='runWorkflowConfirm'){
  const wfId=$('#wfSelect')?.value||value
  const res=await action('runWorkflow',{workflowId:wfId})
  if(res.cullUndoRows?.length){cullUndo.push(res.cullUndoRows);if(cullUndo.length>40)cullUndo.shift()}
  dialog.close()
  return toast(t('workflowRan',{picks:res.targetPicks,denoise:res.queuedDenoise,grade:res.queuedGrade,anomalies:res.anomalyCount}))
 }
 if(op==='consistencyModal'){
  const picks=(state.items||[]).filter(x=>x.analysis&&x.mark==='edit')
  const mark=picks.length>=2?'edit':'all'
  const anchorParam=value?`&anchor=${encodeURIComponent(value)}`:''
  const plan=await api(path('consistency-plan')+`&mark=${mark}&strength=0.85${anchorParam}`)
  const anchorOpts=plan.items.map(x=>`<option value="${x.frame}" ${x.isAnchor?'selected':''}>#${x.frame} ${esc(x.name)} (${esc(x.camera)})</option>`).join('')
  const camSummary=plan.cameras.map(c=>`<li><b>${esc(c.camera)}</b> (${c.count}) · Y=${c.avgP50} · WB=${c.avgWarmth>=0?'+':''}${c.avgWarmth}</li>`).join('')
  const previewRows=plan.items.filter(x=>!x.isAnchor).slice(0,8).map(x=>`<li>#${x.frame} ${esc(x.name)}: ${x.skipped?t('consistencyNoChange'):`EV ${(x.params.exposure/100>=0?'+':'')+(x.params.exposure/100).toFixed(2)} · Temp ${x.params.temperature>=0?'+':''}${x.params.temperature} · Tint ${x.params.tint>=0?'+':''}${x.params.tint}`}</li>`).join('')
  return modal(`<small>MULTI-CAMERA CONSISTENCY</small><h2>${t('consistencyTitle')}</h2>
   <p>${t('consistencyDesc')}</p>
   <label class="dc-field"><span>${t('consistencyAnchor')}</span><select id="conAnchor" name="conAnchor">${anchorOpts}</select></label>
   <ul class="dc-notes">${camSummary}</ul>
   <p><b>${t('consistencySummary',{aligned:plan.alignedCount,cams:plan.cameraCount})}</b></p>
   <ul class="dc-notes">${previewRows}</ul>
   <div class="row" style="margin-top:10px">${btn('applyConsistencyConfirm',t('consistencyApplyBtn'),'primary',plan.alignedCount?`data-value="${mark}"`:'disabled')}${btn('close',t('cancel'))}</div>`)
 }
 if(op==='applyConsistencyConfirm'){
  const anchorFrame=Number($('#conAnchor')?.value)||undefined
  const res=await action('applyConsistency',{anchorFrame,mark:value||'edit',strength:0.85,mergeExisting:true})
  dialog.close()
  return toast(t('consistencyApplied',{n:res.queued}))
 }
 if(op==='switch'){dialog.close();reset(value);return refresh(true)}
 if(op==='renameProject'){
  const target=state.projects.find(x=>x.id===value);if(!target)return
  const next=await ask(t('renamePrompt'),target.name);if(!next||!next.trim()||next.trim()===target.name)return
  await api('/action?id='+value,{op:'rename',name:next.trim()});dialog.close();toast(t('rename'));return refresh(true)
 }
 if(op==='deleteProject'){
  const target=state.projects.find(x=>x.id===value);if(!target)return
  if(!await ask(t('deleteConfirm',{name:target.name})))return
  const res=await api(path('action'),{op:'deleteProject',target:value});dialog.close()
  if(value===id)reset(res.id||'');toast(t('delete'));return refresh(true)
 }
 if(op==='help')return modal(`<small>ShibaRAW — AI Photography Workflow</small><h2>${t('shortcutsTitle')}</h2>${t('shortcutsBody')}`)
 if(op==='health')return check()
 if(op==='upload')return $('#files').click()
 if(op==='demo'||op==='source'){dialog.close();cullPreview=null;toast('…');return action(op)}
 if(!id)return newProject()
 if(op.startsWith('tone-'))return toneCommand(op.slice(5),value)
 if(op.startsWith('reg-'))return toneCommand('reg:'+op.slice(4),value)
 if(op==='tograde'){gradeBase=variant;op='grade'}
 if(tabKeys.includes(op)){tab=op;main.scrollTop=0;render();return}
 if(op==='filter'){filter=value;page=0;focus=list()[0]?.id||1;cullPreview=null}
 if(op==='group'){currentGroup=f.group;filter='group';page=0}
 if(op==='focus'||op==='edit'){focus=Number(value);variant='';cullPreview=null;if(op==='edit')tab='lab'}
 if(op==='cullView'&&f?.analysis){
  const next=value==='original'&&hasOriginalBaseline(f)?'original':'scan'
  cullPreview=createCullPreviewPref(id,f.id,next)
  const target=`[data-do="cullView"][data-value="${next}"]`
  if(dialog.open&&dialog.querySelector('[data-cull-preview]'))previewModal(f,target)
  render()
  if(!dialog.open)main.querySelector(target)?.focus({preventScroll:true})
  return
 }
 if(op==='hotspots'){
  const pv=f?.analysis?resolveCullPreview(f,cullPreview,id,photo,t):null
  if(pv&&pv.mode!=='scan')return
  showFocus=!showFocus
  if(dialog.open&&f?.analysis&&dialog.querySelector('[data-cull-preview]'))previewModal(f,'[data-do="hotspots"]')
  return render()
 }
 if(op==='keepBest'){
  const gid=Number(value)
  if(!await ask(t('keepBestConfirm')))return
  pushCullUndo(state.items.filter(x=>x.analysis&&x.group===gid))
  await action('keepBest',{group:gid});return toast(t('keepBest'))
 }
 if(op==='expand'&&f?.analysis)return previewModal(f)
 if(op==='star'){pushCullUndo([f]);return action('mark',{frame:focus,stars:Number(value)})}
 if(op==='mark'){pushCullUndo([f]);return action('mark',{frame:focus,mark:value})}
 if(op==='toggle'){
  const frame=Number(value);const target=state.items[frame-1];pushCullUndo([target])
  return action('mark',{frame,mark:target.mark==='edit'?'hold':'edit'})
 }
 if(op==='undoCull'){
  const snap=cullUndo.pop()
  if(!snap)return
  await action('restoreMarks',{rows:snap});return toast(t('undoneCull'))
 }
 if(op==='walk')return walk(Number(value))
 if(op==='prev'||op==='next'){
  page=Math.max(0,Math.min(page+(op==='next'?1:-1),Math.floor((list().length-1)/pageSize)))
  focus=list()[page*pageSize]?.id;cullPreview=null;main.scrollTop=0
 }
 if(op==='import')return $('#selection').click()
 if(op==='save'||op==='inventory'){
  const route=op==='save'?'selection':'inventory'
  await api(path(route));const a=document.createElement('a');a.href=path(route);return a.click()
 }
 if(op==='maskPreview'&&f?.versions[variant]?.subject){
  const legend=t(f.versions[variant].protection?.adaptive?'mixedLegend':'maskLegend')
  return modal(`<h3>${legend}</h3><img class="large" alt="${legend}" src="${photo(f,'mask',variant)}">`)
 }
 if(op==='extendSubject'&&f?.versions[variant]?.subject){
  const config=f.versions[variant].protection
  sharpLevel=config.strength||0;variant=config.base;zoom=0
  mixDraft=config.adaptive?{key:id+'/'+f.id,base:variant,level:config.adaptive.level,reopenedGenre:config.adaptive.genre}:null
  const existing=Array.isArray(config.regions)?config.regions.map(r=>({center:[...r.center],radius:r.radius,op:r.op==='subtract'?'subtract':'add'})):
   (config.center?[{center:[...config.center],radius:config.radius,op:'add'}]:[])
  protection={key:id+'/'+f.id,base:variant,strokes:existing,tool:'add',picking:true}
  return render()
 }
 if(op==='clearCircle'){protection=null;return render()}
 if(op==='undoStroke'){
  if(protection?.strokes?.length){protection={...protection,strokes:protection.strokes.slice(0,-1)};if(!protection.strokes.length&&!protection.picking)protection=null}
  return render()
 }
 if(op==='stopPick'){
  if(protection)protection=protection.strokes?.length?{...protection,picking:false}:null
  return render()
 }
 if(op==='pickAdd'||op==='pickSub'||op==='pickArea'){
  zoom=0
  const tool=op==='pickSub'?'subtract':'add'
  const same=protection?.key===id+'/'+f.id&&protection.base===variant
  if(same&&protection.picking&&protection.tool===tool){
   protection=protection.strokes?.length?{...protection,picking:false}:null
  }else{
   protection={key:id+'/'+f.id,base:variant,strokes:same?[...(protection.strokes||[])]:[],tool,picking:true}
  }
  return render()
 }
 if(op==='subjectRecoveryManual'){
  const plan=resolveSubjectRecoveryAction({
   kind:'manual',projectId:id,frame:f,base:variant,jobs:state.jobs,
   expectedJobId:el?.dataset?.job,expectedFrameId:el?.dataset?.frame,expectedBase:el?.dataset?.base,
   superseded:supersededSubjectJobs
  })
  if(!plan)return render()
  zoom=0
  const same=protection?.key===id+'/'+f.id&&protection.base===plan.base
  protection={key:id+'/'+f.id,base:plan.base,strokes:same?[...(protection.strokes||[])]:[],tool:'add',picking:true}
  render()
  $('#pickArea')?.focus({preventScroll:true})
  return toast(t('subjectRecoveryManualHint'))
 }
 if(op==='subjectRecoveryFullFrame'){
  if(subjectRecoveryPending)return
  const plan=resolveSubjectRecoveryAction({
   kind:'full-frame',projectId:id,frame:f,base:variant,jobs:state.jobs,genre:reviewGenre(),
   expectedJobId:el?.dataset?.job,expectedFrameId:el?.dataset?.frame,expectedBase:el?.dataset?.base,
   superseded:supersededSubjectJobs
  })
  if(!plan)return render()
  const req=subjectRecoveryPending={projectId:id,token:plan.token}
  render()
  let queued=false
  try{
   await action(plan.actionOp,plan.payload)
   supersededSubjectJobs.add(plan.token)
   if(id===req.projectId&&get()?.id===plan.frameId&&variant===plan.base)protection=null
   queued=true
  }finally{
   if(subjectRecoveryPending===req)subjectRecoveryPending=null
   render()
  }
  if(queued)return toast(t('subjectRecoveryFullFrameQueued'))
  return
 }
 if(op==='protect'||op==='subject'||op==='fullMix'){
  const auto=op==='subject'
  const full=op==='fullMix',adaptive=mixFor(f)
  const cur=protection?.key===id+'/'+f.id&&protection.base===variant?protection:null
  const list=cur?.strokes||[]
  if(full?(!adaptive||list.length):!auto&&!list.some(s=>s.op!=='subtract'))return
  const reqProjectId=id, reqFrameId=f.id, reqBase=variant
  const activeRecovery=findSubjectRecovery({
   projectId:reqProjectId,frame:f,base:reqBase,jobs:state.jobs,superseded:supersededSubjectJobs
  })
  await action('protect',{frame:f.id,base:variant,strength:sharpLevel,
   ...(adaptive?{adaptive}:{}),
   ...(auto?{mode:'subject'}:full?{mode:'frame'}:{}),
   ...(list.length?{regions:list}:{})})
  if(activeRecovery)supersededSubjectJobs.add(activeRecovery.token)
  if(id===reqProjectId&&get()?.id===reqFrameId&&variant===reqBase)protection=null
  render();return toast(t('protectQueued'))
 }
 if(op==='variant'){protection=null;variant=value;if(manualPoint?.key===id+'/'+f?.id)void refreshQa(f,variant,manualPoint.point)}
 if(op==='labLayout'){labLayout=labLayout==='grid'?'split':'grid';if(labLayout==='grid'&&protection?.picking)protection={...protection,picking:false}}
 if(op==='autoQa'){manualPoint=null;customQa=null}
 if(op==='zoom')zoom=Number(value)
 if(op==='blind')blind=!blind
 if(op==='region'){manualPoint=null;customQa=null;region=value;zoom=zoom||1}
 if(op==='choose'){await action('mark',{frame:focus,choice:variant,mark:'edit'});return toast(t('savedDeliveryChoice'))}
 if(op==='batch'||op==='trial'){
  const targets=[...document.querySelectorAll('[data-engine]:checked:not(:disabled)')].map(el=>el.dataset.engine)
  if(!targets.length)throw Error(t('pickOneEngine'))
  if(op==='batch'&&!await ask(t('batchConfirm',{n:state.inventory.length,m:targets.length})))return
  await action(op,{frame:focus,engines:targets});return toast(t('queuedVersions'))
 }
 if(op==='more')queueLimit+=100
 if(op==='jobfilter'){jobFilter=value;queueLimit=100}
 if(op==='recoverDng')return recovering?toast(t('dngWait')):showDng(state.jobs.find(j=>j.id===value))
 if(op==='convertDng')return recover('adobe')
 if(op==='acceptDng')return recover('accept')
 if(op==='rejectDng')return recover('reject')
 if(op==='retry'||op==='cancel')return action(op,{job:value})
 if(op==='retryAll'){await action('retryAll');return toast(t('retriedAll'))}
 if(op==='clearJobs'){await action('clearJobs');return toast(t('clearedFinished'))}
 if(op==='pause')return action(state.paused?'resume':'pause')
 if(op==='verify')return refresh(true)
 if(op==='delivery'){
  await action('delivery',{options:deliveryPayload()})
  return toast(t('deliveryQueued'))
 }
 if(op==='uploadWatermark')return $('#watermarkFile').click()
 if(op==='deleteWatermark'){
  const target=(state.watermarks||[]).find(w=>w.id===value)
  if(!target||!await ask(t('deleteWatermarkConfirm',{name:target.name})))return
  await action('deleteWatermark',{watermarkId:value})
  return toast(t('watermarkDeleted'))
 }
 if(op==='clearCache'){
  if(!await ask(t('clearCacheConfirm',{size:fmtBytes(state.cache?.reclaimableBytes||0),n:state.cache?.reclaimableCount||0})))return
  const res=await api(path('action'),{op:'clearCache'})
  await refresh(true)
  return toast(t('cacheCleared',{n:res.removedVersions,size:fmtBytes(res.freedBytes)}))
 }
 if(op==='photoshop'){
  await action('photoshop',{frame:focus,version:variant})
  return toast(t('photoshopQueued'))
 }
 if(op==='revealPs')return action('revealPs',{frame:focus,version:variant})
 if(op==='sidecarSync')return openSidecarReview()
 if(op==='export'||op==='pack'||op==='reveal'||op==='revealSidecar')return action(op)
 render()
}
const safe=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>toast(e.message))
dialog.addEventListener('change',safe(async e=>{
 if(e.target.id==='wfSelect')return dispatch('workflowModal',e.target.value)
 if(e.target.id==='conAnchor')return dispatch('consistencyModal',e.target.value)
 if(e.target.id==='notifyOpt'){
  const on=Boolean(e.target.checked)
  if(on&&!window.shibaDesktop?.notify&&typeof Notification!=='undefined'){
   let perm=Notification.permission
   if(perm==='default'){try{perm=await Notification.requestPermission()}catch{}}
   if(perm!=='granted'){
    e.target.checked=false
    localStorage.shibaNotify='0'
    return toast(t('notifyDenied'))
   }
  }
  localStorage.shibaNotify=on?'1':'0'
 }
}))
document.addEventListener('click',safe(e=>{
 const croppedProof=e.shiftKey&&e.target.closest('#proof')&&get()?.versions[variant]?.cropped
 if((croppedProof||e.target.id==='pickArea'||e.target.id==='split'&&e.shiftKey)&&!zoom){
  const f=get(),{width,height}=croppedProof?f.versions[variant]:f.versions.original
  const box=(croppedProof?$('#proof'):e.target).getBoundingClientRect(),scale=Math.min(box.width/width,box.height/height)
  const x=.5+(e.clientX-box.left-box.width/2)/(width*scale)
  const y=.5+(e.clientY-box.top-box.height/2)/(height*scale)
  if(x>=0&&x<=1&&y>=0&&y<=1){
   if(e.target.id==='pickArea'){
    const list=[...(protection?.strokes||[])]
    if(list.length>=24){toast(t('strokeLimit'));return}
    list.push({center:[x,y],radius:protectRadius,op:protection?.tool==='subtract'?'subtract':'add'})
    protection={...protection,strokes:list,picking:true}
    render();return
   }
   manualPoint={key:id+'/'+f.id,point:[x,y]};zoom=1;render();void refreshQa(f,variant,manualPoint.point)
  }
  return
 }
 const el=e.target.closest('[data-do]')
 if(el)return dispatch(el.dataset.do,el.dataset.value,el)
 const qStage=e.target.closest('.quad-stage')
 if(qStage){
  const f=get(), ver=qStage.dataset.paneVersion
  if(!f?.versions?.original)return
  if(e.shiftKey&&f.versions[ver]?.cropped)return toast(t('cropGrid'))
  if(e.shiftKey&&!zoom){
   const {width,height}=f.versions.original
   const box=qStage.getBoundingClientRect(), scale=Math.min(box.width/width,box.height/height)
   const x=.5+(e.clientX-box.left-box.width/2)/(width*scale)
   const y=.5+(e.clientY-box.top-box.height/2)/(height*scale)
   if(x>=0&&x<=1&&y>=0&&y<=1){
    if(ver)variant=ver
    manualPoint={key:id+'/'+f.id,point:[x,y]};zoom=1;render();void refreshQa(f,variant,manualPoint.point)
    return
   }
  }
  if(ver&&ver!==variant&&!quadDragged){
   variant=ver;render()
   if(manualPoint?.key===id+'/'+f.id)void refreshQa(f,variant,manualPoint.point)
  }
 }
}))
let quadDrag=null, quadDragged=false
document.addEventListener('pointerdown',e=>{
 if(e.target.closest?.('input[type=range],select'))pointerActive=true
 const stage=e.target.closest('.quad-stage.pannable')
 if(!stage||e.button!==0)return
 const f=get()
 if(!f?.versions?.original||!zoom)return
 quadDragged=false
 const key=id+'/'+f.id
 const curPt=manualPoint?.key===key?manualPoint.point:f.analysis[region]
 quadDrag={pointerId:e.pointerId,stage,x0:e.clientX,y0:e.clientY,dx:0,dy:0,pt:curPt,base:f.versions.original,key,frame:f}
 try{stage.setPointerCapture(e.pointerId)}catch{}
})
document.addEventListener('pointermove',e=>{
 if(!quadDrag||e.pointerId!==quadDrag.pointerId)return
 quadDrag.dx=e.clientX-quadDrag.x0;quadDrag.dy=e.clientY-quadDrag.y0
 if(Math.abs(quadDrag.dx)+Math.abs(quadDrag.dy)>3)quadDragged=true
 for(const img of document.querySelectorAll('#quadGrid .pannable .quad-img')){
  img.style.transform=`translate(${quadDrag.dx}px,${quadDrag.dy}px)`
 }
})
function endQuadDrag(e){
 if(!quadDrag||e.pointerId!==quadDrag.pointerId)return
 const d=quadDrag; quadDrag=null
 try{d.stage.releasePointerCapture(e.pointerId)}catch{}
 for(const img of document.querySelectorAll('#quadGrid .quad-img'))img.style.transform=''
 if(Math.abs(d.dx)+Math.abs(d.dy)>=4){
  const next=panPoint(d.pt,d.dx,d.dy,d.base.width,d.base.height,zoom)
  manualPoint={key:d.key,point:next}
  render()
  void refreshQa(d.frame,variant,next)
 }
 setTimeout(()=>{quadDragged=false},0)
}
function clearPointerActive(){
 if(!pointerActive)return
 pointerActive=false
 if(deferredRender&&!isUserInteracting()){deferredRender=false;render()}
}
document.addEventListener('pointerup',e=>{endQuadDrag(e);clearPointerActive()})
document.addEventListener('pointercancel',e=>{endQuadDrag(e);clearPointerActive()})
document.addEventListener('keydown',e=>{
 if($('dialog[open]')||['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName))return
 if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='z'){
  if(tab==='select'&&cullUndo.length){e.preventDefault();return safe(dispatch)('undoCull')}
  if(tab==='grade'){e.preventDefault();return safe(toneCommand)('undo')}
 }
 if(e.ctrlKey||e.metaKey||e.altKey)return
 const k=e.key.toLowerCase()
 if(k==='?')return safe(dispatch)('help')
 if(!id||!['select','lab','grade'].includes(tab))return
 if(k==='arrowright'||k==='arrowleft')return walk(k==='arrowright'?1:-1)
 if(tab!=='select'||!list().length)return
 if(k===' '&&!e.target.closest?.('button,a,[role=button]')){e.preventDefault();return safe(dispatch)('expand')}
 if(['p','x','u'].includes(k))return safe(dispatch)('mark',{p:'edit',x:'skip',u:'hold'}[k])
 if(/^[0-5]$/.test(k))return safe(dispatch)('star',k)
})
main.addEventListener('change',e=>{
 const el=e.target
 if(el.id==='edgeAmount'){sharpLevel=Number(el.value);return}
 if(el.id==='mixLevel'){
  const f=get(),reopenedGenre=mixFor(f)?mixDraft.reopenedGenre:undefined
  mixDraft=el.value==='off'?null:{key:id+'/'+f.id,base:variant,level:el.value,reopenedGenre}
  render();return
 }
 if(el.id==='protectRadius'){
  protectRadius=Number(el.value)/100
  zoom=0;render();return
 }
 if(el.classList.contains('quad-pick')){
  const f=get(), key=id+'/'+f.id, slot=Number(el.dataset.slot)
  const vs=Object.keys(f.versions)
  const cur=pickQuadVersions(vs,variant,quadSlots?.key===key?quadSlots.slots:null)
  quadSlots={key,slots:swapQuadSlot(cur,slot,el.value)}
  variant=el.value
  if(manualPoint?.key===key)void refreshQa(f,variant,manualPoint.point)
  render();return
 }
 if(!el.matches('[data-size],#borderOpt,#infoOpt,#brandIconOpt,#cameraLabelOpt,#wmEnabledOpt,#wmIdOpt,#wmPosOpt,#wmScaleOpt,#wmOpacityOpt'))return
 const border=$('#borderOpt')?.checked??deliveryPrefs.border
 const info=border&&($('#infoOpt')?.checked??deliveryPrefs.info)
 const wmEnabled=$('#wmEnabledOpt')?.checked??deliveryPrefs.wmEnabled
 deliveryPrefs={
  ...deliveryPrefs,
  sizes:[...main.querySelectorAll('[data-size]:checked')].map(box=>Number(box.dataset.size)),
  border,info,
  brandIcon:$('#brandIconOpt')?.value??deliveryPrefs.brandIcon,
  cameraLabel:$('#cameraLabelOpt')?.value??deliveryPrefs.cameraLabel,
  wmEnabled,
  wmId:$('#wmIdOpt')?.value??deliveryPrefs.wmId,
  wmPos:$('#wmPosOpt')?.value??deliveryPrefs.wmPos,
  wmScale:Number($('#wmScaleOpt')?.value??deliveryPrefs.wmScale),
  wmOpacity:Number($('#wmOpacityOpt')?.value??deliveryPrefs.wmOpacity)
 }
 render()
 if(el.id)document.getElementById(el.id)?.focus({preventScroll:true})
 else main.querySelector('[data-size="'+el.dataset.size+'"]')?.focus({preventScroll:true})
})
let camTimer
main.addEventListener('compositionstart',()=>{composing=true})
main.addEventListener('compositionend',e=>{
 composing=false
 const el=e.target
 if(el.id==='search'){search=el.value;page=0;render()}
 else if(el.id==='cameraLabelOpt'){deliveryPrefs.cameraLabel=el.value;clearTimeout(camTimer);camTimer=setTimeout(()=>render(),320)}
 else if(deferredRender&&!isUserInteracting()){deferredRender=false;render()}
})
main.addEventListener('input',e=>{
 const el=e.target
 if(tab==='grade')toneInput(el)
 if(el.id==='cameraLabelOpt'){
  deliveryPrefs.cameraLabel=el.value
  if(e.isComposing||composing)return
  clearTimeout(camTimer)
  camTimer=setTimeout(()=>render(),320)
  return
 }
 if(el.id==='wmScaleOpt'||el.id==='wmOpacityOpt'){
  deliveryPrefs[el.id==='wmScaleOpt'?'wmScale':'wmOpacity']=Number(el.value)
  const span=el.previousElementSibling
  if(span)span.textContent=span.textContent.replace(/\d+%/,el.value+'%')
  return
 }
 if(el.id==='split'){split=el.value;$('#proof').style.setProperty('--split',split+'%')}
 if(el.id==='search'){if(e.isComposing||composing)return;search=el.value;page=0;render()}
 if(el.id==='sort'){sort=el.value;page=0;focus=list()[0]?.id||1;cullPreview=null;render()}
 if(el.id==='genre')return safe(async()=>{
  // Rendering and submission must agree even while the project save is pending.
  const request=pendingGenre={value:el.value}
  if(mixDraft)delete mixDraft.reopenedGenre
  render()
  try{await action('genre',{genre:request.value})}
  finally{if(pendingGenre===request){pendingGenre=null;render()}}
 })()
 const key=el.dataset.engine
 if(key)el.checked?chosen.add(key):chosen.delete(key)
})
$('#watermarkFile').onchange=safe(async e=>{
 const file=e.target.files[0];e.target.value=''
 if(!file)return
 const res=await api('/watermark?name='+encodeURIComponent(file.name),file)
 await refresh(true)
 toast(t('watermarkUploaded',{name:res.watermark.name}))
})
$('#selection').onchange=safe(async e=>{
 const file=e.target.files[0];e.target.value=''
 if(file&&await ask(t('importSelConfirm'))){pushCullUndo(state.items||[]);await action('selection',{rows:JSON.parse(await file.text())})}
})
$('#files').onchange=safe(async e=>{
 const files=[...e.target.files];e.target.value=''
 if(!files.length)return
 const name=$('#name').value
 uploading=true;dialog.close()
 const failures=[]
 try{
  await action('create',{name})
  const dest=path('file')
  for(const [i,file] of files.entries()){
   toast(t('importingProgress',{i:i+1,total:files.length,name:file.name}))
   try{await api(dest+'&name='+encodeURIComponent(file.name),file)}
   catch(e){failures.push(file.name+' · '+e.message)}
  }
  await refresh(true)
  if(failures.length)modal(`<h2>${t('importFailedTitle',{n:failures.length})}</h2>`+failures.map(msg=>`<p>${esc(msg)}</p>`).join(''))
  else toast(t('importDone'))
 }finally{uploading=false}
})
// Toggletip lifecycle: popover="hint" fallback, aria-expanded sync, and offline hover/focus fallback.
function initEngineTips(){
 const probe=document.createElement('div')
 probe.popover='hint'
 if(probe.popover!=='hint'){
  document.addEventListener('beforetoggle',e=>{
   const tip=e.target
   if(e.newState==='open'&&tip?.getAttribute?.('popover')==='hint'&&document.querySelector(`[popovertarget="${CSS.escape(tip.id)}"]`))tip.popover='auto'
  },true)
 }
 document.addEventListener('toggle',e=>{
  const tip=e.target
  if(!tip?.id||!tip.classList?.contains('eng-tip'))return
  const open=e.newState==='open'
  if(!open)delete tip.dataset.pinned
  for(const trigger of document.querySelectorAll(`[interestfor="${CSS.escape(tip.id)}"]`))trigger.setAttribute('aria-expanded',String(open))
 },true)
 const hasAnchor=typeof CSS!=='undefined'&&CSS.supports?.('position-area: block-start')
 const placeTip=(trigger,tip)=>{
  if(hasAnchor)return
  const r=trigger.getBoundingClientRect(), w=Math.min(264,window.innerWidth-16)
  const h=tip.offsetHeight||96
  const left=Math.max(8,Math.min(window.innerWidth-w-8,r.right-w>8&&r.left>window.innerWidth/2?r.right-w:r.left))
  const top=r.top-h-8>8?r.top-h-8:Math.min(window.innerHeight-h-8,r.bottom+8)
  tip.style.left=Math.round(left)+'px';tip.style.top=Math.round(top)+'px'
 }
 const openTip=(trigger,pin=false)=>{
  const tip=document.getElementById(trigger.getAttribute('interestfor')||'')
  if(!tip)return
  clearTimeout(tip._hideTimer)
  for(const other of document.querySelectorAll('.eng-tip:popover-open')){if(other!==tip)try{other.hidePopover()}catch{}}
  if(pin)tip.dataset.pinned='1'
  if(!tip.matches(':popover-open')){
   try{tip.showPopover({source:trigger})}catch{try{tip.showPopover()}catch{}}
  }
  placeTip(trigger,tip)
 }
 const scheduleClose=tip=>{
  if(!tip||tip.dataset.pinned==='1')return
  clearTimeout(tip._hideTimer)
  tip._hideTimer=setTimeout(()=>{
   if(tip.dataset.pinned!=='1'&&tip.matches(':popover-open'))try{tip.hidePopover()}catch{}
  },180)
 }
 document.addEventListener('click',e=>{
  const trigger=e.target.closest?.('.info-btn')
  if(!trigger)return
  e.preventDefault();e.stopPropagation()
  const tip=document.getElementById(trigger.getAttribute('interestfor')||'')
  if(tip&&tip.dataset.pinned==='1'&&tip.matches(':popover-open')){
   delete tip.dataset.pinned
   try{tip.hidePopover()}catch{}
   return
  }
  openTip(trigger,true)
 })
 if(!('interestForElement' in HTMLButtonElement.prototype)){
  document.addEventListener('pointerover',e=>{
   const trigger=e.target.closest?.('.info-btn')
   if(trigger)return openTip(trigger,false)
   const tip=e.target.closest?.('.eng-tip')
   if(tip)clearTimeout(tip._hideTimer)
  })
  document.addEventListener('pointerout',e=>{
   const trigger=e.target.closest?.('.info-btn')
   if(trigger&&!trigger.contains(e.relatedTarget)){
    const tip=document.getElementById(trigger.getAttribute('interestfor')||'')
    if(tip&&!tip.contains(e.relatedTarget))scheduleClose(tip)
   }
   const tip=e.target.closest?.('.eng-tip')
   if(tip&&!tip.contains(e.relatedTarget))scheduleClose(tip)
  })
  document.addEventListener('focusin',e=>{
   const trigger=e.target.closest?.('.info-btn')
   if(trigger)openTip(trigger,false)
  })
  document.addEventListener('focusout',e=>{
   const trigger=e.target.closest?.('.info-btn')
   if(trigger)scheduleClose(document.getElementById(trigger.getAttribute('interestfor')||''))
  })
 }
}
async function uploadDroppedFiles(files,{createName=''}={}){
 if(!files.length)return
 if(uploading)return toast(t('importingWait'))
 if(files.some(f=>f.size===0&&!f.type&&!/\.[a-z0-9]{2,5}$/i.test(f.name))){
  return toast(t('dropFolderHint'))
 }
 uploading=true
 const failures=[]
 try{
  if(!id||createName){
   const name=createName||`${new Date().toLocaleDateString(getLang()==='en'?'en-US':'zh-CN')} ${t('defaultShootSuffix')}`
   await action('create',{name})
  }
  const dest=path('file')
  for(const [i,file] of files.entries()){
   toast(t('importingProgress',{i:i+1,total:files.length,name:file.name}))
   try{await api(dest+'&name='+encodeURIComponent(file.name),file)}
   catch(e){failures.push(file.name+' · '+e.message)}
  }
  await refresh(true)
  if(failures.length)modal(`<h2>${t('importFailedTitle',{n:failures.length})}</h2>`+failures.map(msg=>`<p>${esc(msg)}</p>`).join(''))
  else toast(t('importDone'))
 }finally{uploading=false}
}
function initGlobalDrop(){
 const overlay=document.createElement('div')
 overlay.id='dropOverlay'
 try{overlay.popover='manual'}catch{}
 overlay.innerHTML=`<div class="drop-box"><b id="dropTitle"></b><span id="dropSub"></span></div>`
 document.body.append(overlay)
 let depth=0
 const show=on=>{
  if(on){$('#dropTitle').textContent=t('dropImportTitle');$('#dropSub').textContent=t('dropImportSub')}
  if(overlay.popover==='manual'){
   try{if(on){if(!overlay.matches(':popover-open'))overlay.showPopover()}else{if(overlay.matches(':popover-open'))overlay.hidePopover()}}
   catch{overlay.classList.toggle('show',on)}
  }else{overlay.classList.toggle('show',on)}
 }
 document.addEventListener('dragenter',e=>{
  if(!e.dataTransfer?.types?.includes('Files'))return
  e.preventDefault();depth++;show(true)
 })
 document.addEventListener('dragover',e=>{
  if(!e.dataTransfer?.types?.includes('Files'))return
  e.preventDefault()
 })
 document.addEventListener('dragleave',e=>{
  if(!depth)return
  depth=Math.max(0,depth-1);if(!depth)show(false)
 })
 document.addEventListener('drop',safe(async e=>{
  if(!e.dataTransfer?.files?.length)return
  e.preventDefault();depth=0;show(false)
  const items=[...(e.dataTransfer.items||[])]
  if(items.some(it=>it.webkitGetAsEntry?.()?.isDirectory))return toast(t('dropFolderHint'))
  const createName=dialog.open&&$('#name')?($('#name').value||'').trim():''
  if(dialog.open&&$('#name'))dialog.close()
  await uploadDroppedFiles([...e.dataTransfer.files],{createName})
 }))
}
initEngineTips()
initGlobalDrop()
try{await refresh(true)}catch{reset('');await refresh(true)}
safe(check)()
let hiddenTick=0
setInterval(safe(async()=>{
 if($('dialog[open]'))return
 if(document.hidden){
  if(localStorage.shibaNotify==='1'&&prevWorking>0&&++hiddenTick%2===0)await refresh(false,{skipRender:true})
  return
 }
 hiddenTick=0
 await refresh()
}),1700)
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&deferredRender&&!isUserInteracting()){deferredRender=false;render()}})
