import { settings, presets, groups, limits, transform, autoLight } from './color.js'
import { matchReference } from './reference.js'
import { toXmp, fromXmp, exportRecipe, parseRecipe, GENRES } from './xmp.js'
import { t } from './i18n.js'

const $=s=>document.querySelector(s)
const fmt=(k,v)=>(v>0?'+':'')+(k==='exposure'?(v/100).toFixed(2)+' EV':v)
const drafts=new Map()
let editor,clipboard,frameRequest,point
function grades(f){return Object.keys(f.versions).filter(k=>f.versions[k].grade)}
function titleOf(f,engine,names){
 const qa=f?.versions[engine]
 if(qa?.grade)return t('gradePrefix',{n:grades(f).indexOf(engine)+1,base:titleOf(f,qa.grade.base,names)})
 if(qa?.psReturn)return 'Photoshop · '+(Object.keys(f.versions).filter(k=>f.versions[k].psReturn).indexOf(engine)+1)
 if(qa?.protection){
  const p=qa.protection
  const label=t(qa.subject?(p.center||p.regions?.length?'subjectMixedName':'subjectName'):'protectedName',
   {n:Object.keys(f.versions).filter(k=>f.versions[k].protection).indexOf(engine)+1,base:names[p.base]})
  const scope=p.mode==='frame'?t('fullMix')+' · '+names[p.base]:label
  const recipe=p.adaptive?' · '+t('genre_'+p.adaptive.genre)+' · '+t('mixName_'+p.adaptive.level):''
  return scope+recipe+(p.strength?' · '+t('edgeLevel'+p.strength):'')
 }
 return names[engine]||''
}
function load(key,f,force){
 let d=drafts.get(key)
 if(!d){
   const initial=f.versions[f.choice]?.grade??{base:f.choice,params:settings()}
   d={...initial,undo:[],redo:[],section:0,compare:false,split:50,clipping:false}
   try{
     const v=JSON.parse(localStorage.getItem(key))
     if(v&&(v.base==='original'||Object.hasOwn(f.versions,v.base)&&!f.versions[v.base].grade)){
       d.base=v.base;d.params=settings(v.params)
       if(GENRES.includes(v.genre))d.genre=v.genre
     }
   }catch{}
   drafts.set(key,d)
 }
 if(force&&Object.hasOwn(f.versions,force)){
   const g=f.versions[force].grade
   if(g)update(d,g.params,g.base)
   else update(d,d.params,force)
 }
 return d
}
function persist(d){
 try{localStorage.setItem(editor.key,JSON.stringify({base:d.base,params:d.params,genre:d.genre}))}
 catch{editor.toast(t('draftSaveFailed'))}
}
function update(d,params,base=d.base,genre=d.genre){
 if(base===d.base&&d.genre===genre&&JSON.stringify(d.params)===JSON.stringify(params))return
 d.undo.push({base:d.base,params:d.params,genre:d.genre})
 if(d.undo.length>40)d.undo.shift()
 d.redo=[];d.params=params;d.base=base;d.genre=genre
}
function sliders(d){
 return Object.entries(groups[d.section][1]).map(([k])=>{
 const label=t('tone_'+k)
 return `<div class="tone">
 <span>${label}<button data-do="tone-one" data-value="${k}" title="${t('clickToReset')}">${fmt(k,d.params[k])}</button></span>
 <input type="range" data-tone="${k}" aria-label="${label}" min="${limits(k)[0]}" max="${limits(k)[1]}" step="1" value="${d.params[k]}"></div>`}).join('')
}
function current(d,f){
 return grades(f).find(k=>{
  const g=f.versions[k].grade
  return g.base===d.base&&JSON.stringify(g.params)===JSON.stringify(d.params)
 })
}
function gradePage(opts){
 const {f,id,engines,btn,icon,esc,photo,selected,force}=opts
 if(!f?.analysis){editor=null;return `<div class="blank">${t('gradePickFirst')}${btn('select',t('goSelect'))}</div>`}
 const key='ShibaRAW:'+id+':'+f.id
 const d=load(key,f,force)
 editor={...opts,d,key}
 if(force)persist(d)
 const {base}=d
 const options=['original',...Object.keys(f.versions).filter(k=>k!=='original'&&!f.versions[k].grade)]
 const baseUrl=photo(f,'view',f.versions[base]?base:'')
 const button=(name,label,c='',val='')=>btn('tone-'+name,label,c,`data-value="${val}"`)
 return `<div class="color-layout"><div class="color-main">
 <div class="toolbar">${btn('walk','‹','','data-value="-1"')}<b class="ellipsis">${esc(f.name)}</b>${btn('walk','›','','data-value="1"')}
 <div class="spacer"></div>${button('undo',t('undo'))}${button('redo',t('redo'))}${button('reset',t('reset'))}</div>
 <div class="color-view" id="colorView">
 <canvas id="after"></canvas><canvas id="before"></canvas>
 <div id="colorLine"></div><input type="range" id="colorSplit" aria-label="${t('beforeAfter')}" min="0" max="100" value="${d.split}">
 <em id="colorHint">${t('loadingPreview')}</em></div>
 <div class="toolbar color-tools">${button('compare',icon('eye')+' '+t('beforeAfter'),d.compare?'active':'')}${button('clip',t('clipWarning'),d.clipping?'active':'')}
 <div class="spacer"></div>${button('copy',t('copyParams'))}${button('paste',t('pasteParams'))}</div>
 <div class="preset-track">${Object.entries(presets).map(([k])=>button('preset',`<canvas width="144" height="91"></canvas><span>${t('preset_'+k)}</span>`,'look',k)).join('')}</div>
 ${!engines[base]?`<p class="color-note">${t('projectOnly')}</p>`:''}
 <p class="color-note">${f.versions[base]?t('gradePreviewFromBase'):t('gradePreviewFallback')}
 ${d.clipping?t('clipNote'):''}${t('nonDestructiveNote')}</p>
 <div class="color-history color-files">${button('ref',t('matchRef'))}${button('download',t('exportRecipe'))}${button('xmp',t('exportXmp'))}${button('upload',t('importRecipeXmp'))}<input type="file" id="recipeInput" accept=".json,.xmp,application/json,application/xml,text/xml" hidden><input type="file" id="refInput" accept="image/*" hidden><span>${d.refNote?esc(d.refNote):t('recipeMeta')}</span></div>
 <div class="color-history"><small>${t('styleProfiles')}</small>${button('saveProfile',t('saveProfile'))}
 ${(opts.state.profiles||[]).length?(opts.state.profiles||[]).map(p=>`<span class="chip">${button('applyProfile',esc(p.name),'',p.id)}${button('delProfile','×','icon',p.id)}</span>`).join(''):`<span>${t('noProfiles')}</span>`}</div>
 <div class="color-history"><small>${t('savedVersions')}</small>
 ${grades(f).length?grades(f).map(k=>button('restore',titleOf(f,k,engines)+(f.choice===k?' ✓':''),'',k)).join(''):`<span>${t('noSavedVersions')}</span>`}</div>
 </div><section class="color-panel">
 <div class="row"><small>${t('baseLayer')}</small><select id="base" aria-label="${t('baseLayer')}">${options.map(k=>`<option value="${k}" ${base===k?'selected':''}>${esc(titleOf(f,k,engines))}</option>`).join('')}</select>
 <div class="spacer"></div>${button('auto',t('autoLight'),'link')}</div>
 <canvas id="hist" width="512" height="112" aria-label="RGB Histogram"></canvas><div id="readout"></div>
 <div class="seg">${groups.map((_,i)=>button('section',t('grp_'+i),i===d.section?'active':'',i)).join('')}</div>
 <div id="sliders">${sliders(d)}</div>
 <div id="saveColor"></div>
 ${button('batch',t('syncToPicks',{n:selected}),'wide')}
 </section></div><img hidden id="toneSource" src="${baseUrl}" alt="">`
}
function buttons(){
 const {d,f,btn,photo,state}=editor
 const v=current(d,f)
 const waiting=state.jobs.some(j=>j.frame===f.id&&['running','queued'].includes(j.status)&&
   j.grade?.base===d.base&&JSON.stringify(j.grade.params)===JSON.stringify(d.params))
 $('#saveColor').innerHTML=v?`${btn('tone-choose',f.choice===v&&f.mark==='edit'?t('selectedDelivery'):t('chooseGradeAndMark'),'primary wide',`data-value="${v}"`)}
 <a class="wide" href="${photo(f,'master',v)}" download>${t('downloadTiff')}</a>`:
 btn('tone-save',waiting?t('renderingInQueue'):t('renderFullRes'),'primary wide',waiting||!Object.values(d.params).some(Boolean)?'disabled':'')
 for(const control of ['undo','redo'])$(`[data-do="tone-${control}"]`).disabled=!d[control].length
 for(const b of document.querySelectorAll('.look'))b.classList.toggle('active',
   JSON.stringify(settings(presets[b.dataset.value][1]))===JSON.stringify(d.params))
}
function histogram(data){
 const bins=[new Uint32Array(256),new Uint32Array(256),new Uint32Array(256)]
 let white=0,black=0
 for(let i=0;i<data.length;i+=4){
   const r=data[i],g=data[i+1],b=data[i+2]
   bins[0][r]++;bins[1][g]++;bins[2][b]++
   if(Math.max(r,g,b)===255)white++
   if(Math.max(r,g,b)===0)black++
 }
 const ctx=$('#hist').getContext('2d')
 ctx.clearRect(0,0,512,112)
 ctx.globalCompositeOperation='lighter'
 const peak=Math.max(1,...bins.map(b=>Math.max(...b.slice(1,-1))))
 bins.forEach((b,i)=>{
   ctx.fillStyle=['#fb625daa','#67dc91aa','#538ffbaa'][i]
   for(let x=0;x<256;x++)ctx.fillRect(2*x,112,2,-110*Math.sqrt(b[x]/peak))
 })
 const percent=n=>(400*n/data.length).toFixed(1)+'%'
 $('#readout').textContent=t('histReadout',{black:percent(black),white:percent(white)})
}
function paint(){
 const canvas=$('#after')
 if(!canvas||!editor?.input)return
 const {d,input}=editor
 const copy=new ImageData(new Uint8ClampedArray(input.data),input.width,input.height)
 const data=copy.data
 transform(data,4,d.params)
 histogram(data)
 if(d.clipping)for(let i=0;i<data.length;i+=4){
   const high=Math.max(data[i],data[i+1],data[i+2])
   if(high===255||high===0){data[i]=high;data[i+1]=high?45:105;data[i+2]=high?50:255}
 }
 canvas.getContext('2d').putImageData(copy,0,0)
 $('#colorHint').textContent=d.compare?t('hintCompare'):Object.values(d.params).some(Boolean)?t('hintPreview'):t('hintUnedited')
 buttons()
}
function divider(d){
 $('#colorView').style.setProperty('--cut',d.split+'%')
 $('#before').hidden=$('#colorLine').hidden=$('#colorSplit').hidden=!d.compare
 $('#before').style.clipPath='inset(0 '+(100-d.split)+'% 0 0)'
}
function mountEditor(){
 const img=$('#toneSource')
 if(!img)return
 const {d}=editor
 const target=editor
 $('#recipeInput').onchange=async e=>{
   const file=e.target.files[0]
   e.target.value=''
   if(!file)return
   try{
     if(file.size>262144)throw Error(t('recipeTooLarge'))
     const text=await file.text()
     if(editor!==target||!img.isConnected)return
     const isXmp=file.name.toLowerCase().endsWith('.xmp')||text.trimStart().startsWith('<')
     const loaded=isXmp?fromXmp(text):parseRecipe(JSON.parse(text))
     d.refNote=loaded.name?loaded.name:''
     update(d,settings(loaded.params),d.base,loaded.genre??null)
     persist(d)
     target.render()
     target.toast(isXmp?t('xmpLoaded'):t('recipeLoaded'))
   }catch(error){
     target.toast(error instanceof SyntaxError?t('recipeBadJson'):error.message)
   }
 }
 $('#refInput').onchange=async e=>{
   const file=e.target.files[0]
   e.target.value=''
   if(!file)return
   if(!target.input)return target.toast(t('waitBaseLoad'))
   if(file.size>32*1024*1024)return target.toast(t('refTooLarge'))
   const url=URL.createObjectURL(file)
   try{
     const refImg=new Image()
     await new Promise((ok,fail)=>{refImg.onload=ok;refImg.onerror=()=>fail(Error(t('refDecodeFailed')));refImg.src=url})
     if(editor!==target||!img.isConnected)return
     const scale=Math.min(1,512/Math.max(refImg.naturalWidth,refImg.naturalHeight,1))
     const c=document.createElement('canvas')
     c.width=Math.max(1,Math.round(refImg.naturalWidth*scale))
     c.height=Math.max(1,Math.round(refImg.naturalHeight*scale))
     const ctx=c.getContext('2d',{willReadFrequently:true})
     ctx.drawImage(refImg,0,0,c.width,c.height)
     const refData=ctx.getImageData(0,0,c.width,c.height).data
     const {params,summary}=matchReference(target.input.data,refData)
     const sign=n=>(n>0?'+':'')+n
     d.refNote=(summary.mono
       ?t('refSummaryMono',{name:file.name,luma:sign(summary.lumaDiff)})
       :t('refSummaryColor',{name:file.name,luma:sign(summary.lumaDiff),warm:sign(summary.warmthDiff),sat:sign(summary.satDiff)}))
       +(summary.guardedHighlight?t('refHighlightGuarded'):'')
     update(d,params)
     persist(d)
     target.render()
     target.toast(t('refMatched',{name:file.name}))
   }catch(error){
     target.toast(error.message||t('refDecodeFailed'))
   }finally{URL.revokeObjectURL(url)}
 }
 point=null
 divider(d)
 buttons()
 const draw=()=>{
   if(!img.isConnected||!img.naturalWidth)return
   const ratio=Math.min(1,1200/img.naturalWidth,950/img.naturalHeight)
   const before=$('#before')
   before.width=$('#after').width=Math.max(1,Math.round(img.naturalWidth*ratio))
   before.height=$('#after').height=Math.max(1,Math.round(img.naturalHeight*ratio))
   const ctx=before.getContext('2d',{willReadFrequently:true})
   ctx.drawImage(img,0,0,before.width,before.height)
   editor.input=ctx.getImageData(0,0,before.width,before.height)
   for(const b of document.querySelectorAll('.look')){
     const c=b.querySelector('canvas'),context=c.getContext('2d',{willReadFrequently:true})
     const scale=Math.max(c.width/before.width,c.height/before.height)
     const w=before.width*scale,h=before.height*scale
     context.drawImage(before,(c.width-w)/2,(c.height-h)/2,w,h)
     const thumb=context.getImageData(0,0,c.width,c.height)
     transform(thumb.data,4,settings(presets[b.dataset.value][1]))
     context.putImageData(thumb,0,0)
   }
   paint()
 }
 if(img.complete&&img.naturalWidth)draw()
 else img.onload=draw
 img.onerror=()=>{if(img.isConnected)$('#colorHint').textContent=t('baseLoadFailed')}
}
function toneInput(el){
 if(!editor)return
 const {d,render}=editor
 if(el.id==='colorSplit'){d.split=Number(el.value);divider(d)}
 if(el.id==='base'){update(d,d.params,el.value);persist(d);render()}
 const k=el.dataset.tone
 if(!k)return
 if(point!==el){
   point=el
   d.undo.push({base:d.base,params:d.params,genre:d.genre})
   if(d.undo.length>40)d.undo.shift()
   d.redo=[]
 }
 d.params={...d.params,[k]:Number(el.value)}
 el.previousElementSibling.querySelector('button').textContent=fmt(k,d.params[k])
 persist(d)
 cancelAnimationFrame(frameRequest)
 frameRequest=requestAnimationFrame(paint)
}
document.addEventListener('change',()=>point=null)
async function toneCommand(op,value){
 const {f,d,render,toast,action,selected,input,ask}=editor
 const params=d.params
 if(op==='ref'){if(!input)return toast(t('waitBaseLoad'));return $('#refInput').click()}
 if(op==='upload')return $('#recipeInput').click()
 if(op==='download'){
   const json=JSON.stringify(exportRecipe({genre:d.genre??editor.state.genre,denoiser:editor.engines[d.base]?d.base:'original',params}),null,2)
   const a=document.createElement('a')
   a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}))
   a.download='ShibaRAW-recipe.json'
   a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),10000)
   return
 }
 if(op==='xmp'){
   if(!Object.values(params).some(Boolean))return toast(t('adjustFirst'))
   const xml=toXmp(params)
   const a=document.createElement('a')
   a.href=URL.createObjectURL(new Blob([xml],{type:'application/rdf+xml'}))
   a.download='ShibaRAW-look.xmp'
   a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),10000)
   return
 }
 if(op==='saveProfile'){
   if(!Object.values(params).some(Boolean))return toast(t('adjustFirst'))
   const name=await ask(t('saveProfilePrompt'),d.refNote||f.name.replace(/\.[^.]+$/,''),60)
   if(!name||!name.trim())return
   if(editor.state.profiles?.some(p=>p.name.toLowerCase()===name.trim().toLowerCase())&&
      !await ask(t('replaceProfile',{name:name.trim()})))return
   await action('saveProfile',{profile:{name:name.trim(),genre:d.genre??editor.state.genre,denoiser:editor.engines[d.base]?d.base:'original',params}})
   return toast(t('profileSaved',{name:name.trim()}))
 }
 if(op==='applyProfile'){
   const prof=(editor.state.profiles||[]).find(p=>p.id===value)
   if(!prof)return
   d.refNote=prof.name
   const preferred=prof.denoiser
   update(d,settings(prof.params),preferred==='original'||Object.hasOwn(f.versions,preferred)?preferred:d.base,prof.genre??null)
   persist(d)
   render()
   return toast(t('profileApplied',{name:prof.name}))
 }
 if(op==='delProfile'){
   const prof=(editor.state.profiles||[]).find(p=>p.id===value)
   if(!prof||!await ask(t('deleteProfileConfirm',{name:prof.name})))return
   await action('deleteProfile',{profileId:value})
   return toast(t('profileDeleted'))
 }
 if(op==='copy'){clipboard={...params};return toast(t('copiedParams'))}
 if(op==='paste'){
   if(!clipboard)return toast(t('copyFirst'))
   update(d,clipboard)
 }
 if(op==='undo'||op==='redo'){
   const prior=d[op].pop()
   if(!prior)return
   d[op==='undo'?'redo':'undo'].push({params,base:d.base,genre:d.genre})
   Object.assign(d,prior)
 }
 if(op==='reset')update(d,settings(),d.base,null)
 if(op==='one')update(d,{...params,[value]:0})
 if(op==='preset')update(d,settings(presets[value][1]),d.base,GENRES.includes(value)?value:null)
 if(op==='restore'){
   const v=f.versions[value].grade
   update(d,v.params,v.base)
 }
 if(op==='auto'){
   if(!input)return toast(t('waitBaseLoad'))
   update(d,{...params,...autoLight(input.data)})
 }
 if(op==='section')d.section=Number(value)
 if(op==='compare')d.compare=!d.compare
 if(op==='clip')d.clipping=!d.clipping
 if(op==='save'||op==='batch'){
   if(op==='batch'){
     if(!selected)return toast(t('markPicksFirst'))
     if(!await ask(t('syncBatchConfirm',{n:selected})))return
   }
   await action(op==='save'?'grade':'gradeBatch',{frame:f.id,base:d.base,params})
   return toast(t('queuedGrade'))
 }
 if(op==='choose'){
   await action('mark',{frame:f.id,mark:'edit',choice:value})
   return toast(t('choseGrade'))
 }
 persist(d)
 render()
}
export {gradePage,mountEditor,toneCommand,toneInput,titleOf}
