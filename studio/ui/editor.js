import {
  settings, presets, masterLooks, groups, limits, transform, autoLight,
  evalCurve, hasCrop, hasTone, hasAnyEdit, computeCropBox, HSL_BANDS, hslKey
} from './color.js'
import { analyzeTone, matchReference } from './reference.js'
import { toXmp, fromXmp, exportRecipe, parseRecipe, GENRES } from './xmp.js'
import { t } from './i18n.js'
import { assistantPanel, runAssistant, checkAssistant, assistantPreference, selectRoles, highlightRisk, shadowRisk, ASPECT_LABELS, formatControl as fmt } from './assistant.js'
import { comparePreference, personalize } from './preference.js'
import { applyRegionEdits, hasActiveRegionEdits, REGION_DRAFT_SCHEMA } from './regions.js'
import { hasActiveDetailEdits, applyRegionDetailEdits, fastPreviewDenoise8 } from './region-detail.js'
import { createRevisionState, bumpEditorEpoch, syncRevisionState, resolveDraftRecovery, bindingsEqual } from './region-safety.js'
import { regionToolbarHtml, regionPanelHtml, mountRegionOverlay, paintRegionOverlay, handleRegionCommand, handleRegionInput, cloneRegions, fetchRegionBinding } from './region-editor.js'
import { previewRegionsWithPending, markReviewsStale } from './region-review.js'

const $=s=>document.querySelector(s)
const BAND_SWATCHES={
  red:'#e05252',orange:'#e88b3a',yellow:'#e2c946',green:'#59b86b',
  cyan:'#48b8c4',blue:'#4b84e6',purple:'#8e62e3',magenta:'#d85cb4'
}
const drafts=new Map()
const maskCache=new Map()
const MAX_MASK_CACHE=12
let tasteCache={key:'',data:null,loading:false,promise:null}
let editor,clipboard,frameRequest,point

function grades(f){return Object.keys(f.versions).filter(k=>f.versions[k].grade)}
function subjectVersions(f){return Object.keys(f.versions).filter(k=>f.versions[k].subject)}
function titleOf(f,engine,names){
 const qa=f?.versions[engine]
 if(qa?.grade){
  const scope=qa.grade.regions?.length?' · '+t('regVersionSuffix',{n:qa.grade.regions.length}):qa.grade.mask?.scope==='subject'?' · '+t('scope_subject'):qa.grade.mask?.scope==='background'?' · '+t('scope_background'):''
  return t('gradePrefix',{n:grades(f).indexOf(engine)+1,base:titleOf(f,qa.grade.base,names)})+scope
 }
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
function normalizeMask(d,f){
 const subs=subjectVersions(f)
 if(!['full','subject','background'].includes(d.maskScope))d.maskScope='full'
 if(d.maskScope==='full'&&!subs.includes(d.maskVersion)){
  d.maskVersion=subs.includes(d.base)?d.base:subs.at(-1)||''
 }
}
function activeMask(d,f){
 normalizeMask(d,f)
 if(d.maskScope==='full')return null
 return {version:d.maskVersion,scope:d.maskScope}
}
let projectIdCurrent=''
function load(key,f,force){
 let d=drafts.get(key)
 if(!d){
   const unsupportedSchema=f.regions?.unsupportedSchema?f.regions.schema:''
   const initial=f.versions[f.choice]?.grade??{base:f.choice,params:settings()}
   // Server draft (including an explicit cleared empty draft) always takes precedence over old version snapshots.
   const serverRegions=unsupportedSchema?[]:cloneRegions(f.regions?.objects??initial.regions??[])
   const serverDraftRev=Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0
   const serverBinding=unsupportedSchema?null:(f.regions?.binding||null)
   d={
     projectId:projectIdCurrent,frameId:f.id,
     base:initial.base,params:settings(initial.params),genre:null,
     maskScope:serverRegions.length?'full':(initial.mask?.scope||'full'),maskVersion:initial.mask?.version||'',
     regions:serverRegions,regionMode:serverRegions.length>0||Boolean(unsupportedSchema),activeRegionId:serverRegions[0]?.id??null,
     regionTool:'rect',regionExtend:false,regionShow:true,regionTolerance:26,regionBrushRadius:0.05,
     regionUseLocalVision:false,regionAssistResult:null,
     regionReviews:{},regionStaleHistory:[],regionPreviewPendingId:null,
     regionAgentEditor:'local',regionAgentReviewer:'local',regionAgentRounds:2,
     regionUnsupportedSchema:unsupportedSchema,regionDraftRev:serverDraftRev,regionsDirty:false,
     regionServerBinding:serverBinding,regionBinding:serverBinding,regionBindingStatus:unsupportedSchema?null:(serverBinding?'verified':(serverRegions.length?'unverified':'pending')),
     regionBindingKey:'',localRecoveryCandidate:null,localRecoveryOffer:null,
     regionRevState:null,
     undo:[],redo:[],section:0,hslAxis:'sat',compare:false,split:50,clipping:false,
     refStrength:78,refSkinGuard:true,refAnalysis:null,refName:'',refPalette:null,refNote:''
   }
   try{
     const v=JSON.parse(localStorage.getItem(key))
     if(v&&(v.base==='original'||Object.hasOwn(f.versions,v.base)&&!f.versions[v.base].grade)){
       d.base=v.base;d.params=settings(v.params)
       if(GENRES.includes(v.genre))d.genre=v.genre
     if(['auto','chroma','local','drunet','scunet_onnx'].includes(v.regionDetailEngine))d.regionDetailEngine=v.regionDetailEngine
       if(['full','subject','background'].includes(v.maskScope))d.maskScope=v.maskScope
       if(typeof v.maskVersion==='string')d.maskVersion=v.maskVersion
       // Server draft always wins. Align binding status to loaded d.base before considering local recovery.
       const matchedBinding=serverBinding&&serverBinding.baseVersion===d.base?serverBinding:null
       if(!unsupportedSchema){
         d.regionBinding=matchedBinding
         d.regionBindingStatus=serverBinding?(matchedBinding?'verified':'mismatch'):(serverRegions.length?'unverified':'pending')
       }
       const localDraft=v.regionsDraft||(Array.isArray(v.regions)?{schema:REGION_DRAFT_SCHEMA,binding:null,objects:v.regions}:null)
       if(localDraft&&!unsupportedSchema){
         if(serverBinding){
           const rec=matchedBinding?resolveDraftRecovery({serverDraft:f.regions,localDraft,currentBinding:matchedBinding}):{canOfferLocalRecovery:false}
           if(rec.canOfferLocalRecovery){
             d.localRecoveryCandidate=localDraft
             d.localRecoveryOffer=localDraft
           }else{
             d.localRecoveryCandidate=null
             d.localRecoveryOffer=null
           }
         }else{
           // Defer decision until ensureRegionBinding fetches authoritative binding for d.base.
           d.localRecoveryCandidate=localDraft
         }
       }
     }
   }catch{}
   // Initialize revision state AFTER localStorage tone/crop/base fields are loaded so geometry matches!
   d.regionRevState=createRevisionState({
     projectId:projectIdCurrent,frameId:f.id,baseVersion:d.base,
     baseSha256:d.base===serverBinding?.baseVersion?(serverBinding?.baseSha256||''):'',
     geometry:d.params,regions:serverRegions
   })
   drafts.set(key,d)
 }else if(f.regions?.unsupportedSchema){
   d.regionUnsupportedSchema=f.regions.schema
   d.regions=[]
   d.regionsDirty=false
   d.localRecoveryCandidate=null
   d.localRecoveryOffer=null
 }else if(!d.regionsDirty&&Number.isInteger(f.regions?.draftRev)&&f.regions.draftRev>d.regionDraftRev){
   const own=d.inFlightRegionAction&&f.regions.draftRev===d.inFlightRegionAction.expectedRev+1
   if(own){
     // Refresh triggered by our own save/clear/restore: keep editorEpoch, undo stack, and in-flight edits intact!
     d.regionDraftRev=f.regions.draftRev
     if(f.regions.binding&&f.regions.binding.baseVersion===d.base){
       d.regionServerBinding=f.regions.binding;d.regionBinding=f.regions.binding;d.regionBindingStatus='verified'
     }else if(f.regions.binding){
       d.regionServerBinding=f.regions.binding;d.regionBindingStatus='mismatch'
     }
   }else{
     const nextRegs=cloneRegions(f.regions.objects||[])
     const prevRegs=cloneRegions(d.regions||[])
     d.regionDraftRev=f.regions.draftRev
     d.regionServerBinding=f.regions.binding||null
     if(f.regions.binding&&f.regions.binding.baseVersion===d.base){
       d.regionBinding=f.regions.binding;d.regionBindingStatus='verified'
     }else if(f.regions.binding){
       d.regionBinding=null;d.regionBindingKey='';d.regionBindingStatus='mismatch'
     }
     d.regions=nextRegs
     d.activeRegionId=nextRegs[0]?.id??null
     syncRegionSafety(d,prevRegs,nextRegs,{isReplace:true})
   }
 }
 normalizeMask(d,f)
 if(force&&Object.hasOwn(f.versions,force)&&!d.regionUnsupportedSchema){
   const g=f.versions[force].grade
   if(g){
     const nextRegs=cloneRegions(g.regions||[])
     update(d,settings(g.params),g.base,d.genre,nextRegs.length?'full':(g.mask?.scope||'full'),g.mask?.version||d.maskVersion,nextRegs,{isReplace:true})
     if(nextRegs.length){d.regionMode=true;d.activeRegionId=nextRegs[0].id}
   }else{
     update(d,d.params,force)
   }
 }
 return d
}
function persist(d,targetKey=editor?.key,toastFn=editor?.toast){
 if(!targetKey)return
 // Never overwrite local recovery data before the user decides; never persist region edits for unknown future schemas.
 const payload={base:d.base,params:d.params,genre:d.genre,maskScope:d.maskScope,maskVersion:d.maskVersion,regionDetailEngine:d.regionDetailEngine||'auto'}
 if(!d.regionUnsupportedSchema){
   payload.regionsDraft=d.localRecoveryOffer?.objects?.length?d.localRecoveryOffer
     :(d.localRecoveryCandidate?.objects?.length?d.localRecoveryCandidate
     :{schema:REGION_DRAFT_SCHEMA,binding:d.regionBinding||d.regionServerBinding||null,objects:d.regions||[]})
 }
 try{localStorage.setItem(targetKey,JSON.stringify(payload))}
 catch{toastFn?.(t('draftSaveFailed'))}
}
function syncRegionSafety(d,prevRegions,nextRegions,opts={}){
 if(!d.regionRevState)return
 const prev=d.regionRevState
 let next
 if(opts.baseChanged){
   const bumped=bumpEditorEpoch(prev,{
     projectId:d.projectId,frameId:d.frameId,baseVersion:d.base,
     baseSha256:d.regionBinding?.baseSha256||'',geometry:opts.geometry??d.params
   })
   // Rebuild object epochs whenever base changes so stale reviews on old base never match.
   next=syncRevisionState(bumped,prevRegions,nextRegions,{isReplace:true,geometry:opts.geometry??d.params})
 }else{
   next=syncRevisionState(prev,prevRegions,nextRegions,{isReplace:Boolean(opts.isReplace),geometry:opts.geometry??d.params})
 }
 d.regionRevState=next
 const stale=markReviewsStale(d.regionReviews||{},d.regionStaleHistory||[],next)
 d.regionReviews=stale.reviewMap
 d.regionStaleHistory=stale.staleHistory
 if(d.regionPreviewPendingId&&d.regionReviews?.[d.regionPreviewPendingId]?.status!=='pending'){
   d.regionPreviewPendingId=null
 }
}
function update(d,params,base=d.base,genre=d.genre,maskScope=d.maskScope,maskVersion=d.maskVersion,regions=d.regions,opts={}){
 const nextRegions=cloneRegions(regions||[])
 const baseChanged=base!==d.base
 const regionsChanged=JSON.stringify(d.regions||[])!==JSON.stringify(nextRegions)
 if(d.regionUnsupportedSchema&&(regionsChanged||opts.isReplace))return
 if(!opts.isReplace&&!baseChanged&&d.genre===genre&&maskScope===d.maskScope&&maskVersion===d.maskVersion&&
    JSON.stringify(d.params)===JSON.stringify(params)&&!regionsChanged)return
 const prevRegions=opts.prevRegions?cloneRegions(opts.prevRegions):cloneRegions(d.regions||[])
 d.undo.push({base:d.base,params:d.params,genre:d.genre,maskScope:d.maskScope,maskVersion:d.maskVersion,regions:prevRegions})
 if(d.undo.length>40)d.undo.shift()
 d.redo=[];d.params=params;d.base=base;d.genre=genre;d.maskScope=maskScope;d.maskVersion=maskVersion;d.regions=nextRegions
 if(regionsChanged&&!opts.clean)d.regionsDirty=true
 if(regionsChanged||baseChanged)d.regionDetailResult=null
 if(baseChanged){
   d.regionBinding=null;d.regionBindingKey='';d.regionBindingStatus='pending'
   d.localRecoveryCandidate=null;d.localRecoveryOffer=null
 }
 syncRegionSafety(d,prevRegions,nextRegions,{baseChanged,isReplace:opts.isReplace,geometry:params})
}
function sliderHtml(k,v,swatch=''){
 const label=t('tone_'+k)
 const dot=swatch?`<i class="band-dot" style="background:${swatch}"></i>`:''
 return `<div class="tone">
 <span><em>${dot}${label}</em><button data-do="tone-one" data-value="${k}" title="${t('clickToReset')}">${fmt(k,v)}</button></span>
 <input type="range" name="tone_${k}" data-tone="${k}" aria-label="${label}" min="${limits(k)[0]}" max="${limits(k)[1]}" step="1" value="${v}"></div>`
}
function sliders(d){
 if(d.section===1){
  const keys=['curveHighlights','curveLights','curveDarks','curveShadows','fade']
  return `<canvas id="curveCanvas" width="240" height="112" aria-label="${t('grp_1')}"></canvas>`+
    keys.map(k=>sliderHtml(k,d.params[k])).join('')
 }
 if(d.section===3){
  const sub=`<div class="seg hsl-sub">${['hue','sat','lum'].map(ax=>
    `<button class="${d.hslAxis===ax?'active':''}" data-do="tone-hslAxis" data-value="${ax}">${t('hsl_'+ax)}</button>`
  ).join('')}</div>`
  return sub+HSL_BANDS.map(band=>{
    const k=hslKey(d.hslAxis,band)
    return sliderHtml(k,d.params[k],BAND_SWATCHES[band])
  }).join('')
 }
 if(d.section===4){
  const aspectBtns=`<div class="aspect-row">${ASPECT_LABELS.map((lbl,i)=>
    `<button class="${d.params.cropAspect===i?'active':''}" data-do="tone-aspect" data-value="${i}">${i===0?t('aspectOrig'):lbl}</button>`
  ).join('')}</div>`
  const keys=['straighten','cropZoom','cropX','cropY']
  return aspectBtns+keys.map(k=>sliderHtml(k,d.params[k])).join('')+
    `<div class="row" style="margin-top:8px"><button class="link" data-do="tone-resetCrop">${t('resetCrop')}</button></div>`
 }
 return Object.keys(groups[d.section][1]).map(k=>sliderHtml(k,d.params[k])).join('')
}
function sameMask(a,b){
 if(!a&&!b)return true
 return a?.version===b?.version&&a?.scope===b?.scope
}
function sameRegions(a,b){
 return JSON.stringify(a||[])===JSON.stringify(b||[])
}
function sameDetailConfig(grade,d,genre){
 const active=hasActiveDetailEdits(d.regions)
 const wantEng=active?(d.regionDetailEngine||'auto'):'auto'
 const haveEng=grade?.detailEngine||'auto'
 const wantGenre=active?genre:null
 const haveGenre=grade?.detailGenre||null
 return haveEng===wantEng&&haveGenre===wantGenre
}
function current(d,f){
 const m=d.regions?.length?null:activeMask(d,f)
 const genre=d.genre??editor?.state?.genre??'general'
 return grades(f).find(k=>{
  const g=f.versions[k].grade
  return (!d.params.straighten||g.rotationVersion===2)&&g.base===d.base&&sameMask(g.mask,m)&&
    sameRegions(g.regions,d.regions)&&sameDetailConfig(g,d,genre)&&JSON.stringify(g.params)===JSON.stringify(d.params)
 })
}
const usePreferences=new Set()
const strengths=new Map()
const strengthFor=genre=>strengths.get(genre)??50
function strengthControl(genre){
 const value=strengthFor(genre)
 return `<div class="pref-strength">
   <label for="preferenceStrength">${t('prefStrength')} <output id="prefValue" for="preferenceStrength">${value}%</output></label>
   <input id="preferenceStrength" type="range" min="0" max="100" step="1" value="${value}">
   <small>${t('prefStrengthHint')}</small>
   <label class="pref-use"><input id="usePreferences" type="checkbox" ${usePreferences.has(genre)?'checked':''}>${t('prefUse')}</label>
 </div>`
}
function genreName(genre){
 const key='genre_'+genre
 return t(key)!==key?t(key):t('preset_'+genre)
}
function tasteSummaryHtml(genre){
 const cacheKey=String(editor?.state?.rev||0)+':'+genre
 const td=tasteCache.key===cacheKey?tasteCache.data:null
 if(!td)return ''
 const n=td.preferences?.count||0
 if(!td.samples&&!n)return `<p class="taste-note">${t('tasteEmpty')}</p>`
 const traitText=td.traits.length?' · '+td.traits.map(k=>t('trait_'+k)).join(' · '):''
 const label=genreName(genre)
 return (td.samples?`<p class="taste-note">${t('tasteLearned',{n:td.samples,g:td.genreSamples,genre:label})}${traitText}</p>`:'')+
   (n?`<p class="taste-note">${t('prefCount',{n,genre:label})}</p>${editor.d.maskScope==='full'?strengthControl(genre):''}`:'')
}
function formatNote(d){
 if(d.noteMeta){
  const m=d.noteMeta
  if(m.kind==='taste')return t('tasteAppliedNote',{n:m.n})
  if(m.kind==='master')return t('master_'+m.id)
  if(m.kind==='ref'){
   const sign=n=>(n>0?'+':'')+n
   const s=m.summary
   return (s.mono
     ?t('refSummaryMono',{name:m.name,luma:sign(s.lumaDiff)})
     :t('refSummaryColor',{name:m.name,luma:sign(s.lumaDiff),warm:sign(s.warmthDiff),sat:sign(s.satDiff)}))
     +(s.splitApplied?t('refSplitApplied'):'')
     +(s.guardedHighlight?t('refHighlightGuarded'):'')
     +(s.guardedSkin?t('refSkinGuarded'):'')
  }
 }
 return d.refNote||''
}
function gradePage(opts){
 const {f,id,engines,btn,icon,esc,photo,selected,force}=opts
 if(!f?.analysis){editor=null;return `<div class="blank">${t('gradePickFirst')}${btn('select',t('goSelect'))}</div>`}
 projectIdCurrent=id
 const key='ShibaRAW:'+id+':'+f.id
 const d=load(key,f,force)
 editor={...opts,d,key}
 if(force)persist(d)
 const {base}=d
 const options=['original',...Object.keys(f.versions).filter(k=>k!=='original'&&!f.versions[k].grade)]
 const subs=f.versions[base]?.cropped?[]:subjectVersions(f)
 const missingMask=d.maskScope!=='full'&&!subs.includes(d.maskVersion)
 const baseUrl=photo(f,'view',f.versions[base]?base:'')
 const genre=d.genre??opts.state.genre??'general'
 const noteText=formatNote(d)
 const button=(name,label,c='',val='')=>btn('tone-'+name,label,c,`data-value="${val}"`)
 const refControls=d.refAnalysis?`<div class="ref-bar">
  <div class="ref-swatches" title="${t('masterPalette')}">${d.refPalette?`<i style="background:${d.refPalette.shadow}" title="${t('paletteShadow')}"></i><i style="background:${d.refPalette.mid}" title="${t('paletteMid')}"></i><i style="background:${d.refPalette.highlight}" title="${t('paletteHighlight')}"></i>`:''}<b>${esc(d.refName)}</b></div>
  <label class="ref-slider"><span>${t('refStrength')} <b id="refStrengthVal">${d.refStrength}%</b></span><input type="range" id="refStrength" name="refStrength" min="10" max="100" step="2" value="${d.refStrength}"></label>
  ${button('skinGuard',(d.refSkinGuard?'✓ ':'')+t('skinGuard'),d.refSkinGuard?'active':'')}
 </div>`:''
 const scopeHtml=subs.length||missingMask?`<div class="scope-box">
  <div class="scope-head"><small>${t('gradeScope')}</small></div>
  <div class="seg scope-seg">${['full','subject','background'].map(sc=>
    button('maskScope',`<span class="ellipsis">${t('scope_'+sc)}</span>`,d.maskScope===sc?'active':'',sc)
  ).join('')}</div>
  ${missingMask?`<p class="warn">${t('missingGradeMask')}</p>`:''}
  ${subs.length&&(subs.length>1||missingMask)&&d.maskScope!=='full'?`<div class="row" style="margin-top:6px"><small>${t('maskSource')}</small><select id="maskVersion" name="maskVersion" aria-label="${t('maskSource')}">${missingMask?'<option selected disabled>—</option>':''}${subs.map(k=>`<option value="${k}" ${d.maskVersion===k?'selected':''}>${esc(titleOf(f,k,engines))}</option>`).join('')}</select></div>`:''}
 </div>`:''
 return `<div class="color-layout"><div class="color-main">
 <div class="toolbar">${btn('walk','‹','',`data-value="-1" aria-label="${esc(t('prevPhoto'))}"`)}<b class="ellipsis">${esc(f.name)}</b>${btn('walk','›','',`data-value="1" aria-label="${esc(t('nextPhoto'))}"`)}
 <div class="spacer"></div>${button('undo',t('undo'))}${button('redo',t('redo'))}${button('reset',t('reset'))}</div>
 <div class="color-view ${d.regionMode&&d.regionZoom?'is-zoomed':''}" id="colorView" ${d.regionMode&&d.regionZoom?`data-zoom="${d.regionZoom}"`:''}>
 <canvas id="after"></canvas><canvas id="before"></canvas>
 <canvas id="regionMaskCanvas" ${d.regionMode&&d.regionShow!==false?'':'hidden'}></canvas>
 <svg id="regionLayer" preserveAspectRatio="xMidYMid meet" aria-label="${esc(t('regOverlayLabel'))}" ${d.regionMode?'':'hidden'}></svg>
 <div id="colorLine"></div><input type="range" id="colorSplit" name="colorSplit" aria-label="${t('beforeAfter')}" min="0" max="100" value="${d.split}">
 <em id="colorHint">${t('loadingPreview')}</em></div>
 <div class="toolbar color-tools">${button('compare',icon('eye')+' '+t('beforeAfter'),d.compare?'active':'')}${button('clip',t('clipWarning'),d.clipping?'active':'')}${button('regionMode',t('regModeBtn')+(d.regions?.length?' ('+d.regions.length+')':''),d.regionMode?'active':'')}
 <div class="spacer"></div>${button('copy',t('copyParams'))}${button('paste',t('pasteParams'))}</div>
 ${d.regionMode?regionToolbarHtml(d,btn):''}
 <div class="master-strip" role="group" aria-label="${t('masterLooks')}">
 <div class="color-history"><b>${t('masterLooks')}</b>${button('ref',icon(d.refAnalysis?'refresh':'plus')+t(d.refAnalysis?'replaceRef':'matchRef'),'ref-import')}
 <input type="file" id="refInput" name="refInput" accept="image/jpeg,image/png,image/webp" hidden><span>${t('refFormats')}</span></div>
 ${refControls}
 <div class="color-history">${Object.entries(masterLooks).map(([k])=>button('master',t('master_'+k),'master-chip',k)).join('')}</div>
 </div>
 <div class="preset-track">${Object.entries(presets).map(([k])=>button('preset',`<canvas width="144" height="91"></canvas><span>${t('preset_'+k)}</span>`,'look',k)).join('')}</div>
 ${!engines[base]?`<p class="color-note">${t('projectOnly')}</p>`:''}
 <p class="color-note">${f.versions[base]?t('gradePreviewFromBase'):t('gradePreviewFallback')}
 ${d.clipping?t('clipNote'):''}${t('nonDestructiveNote')}</p>
 <div class="color-history color-files">${button('download',t('exportRecipe'))}${button('xmp',t('exportXmp'))}${button('upload',t('importRecipeXmp'))}<input type="file" id="recipeInput" name="recipeInput" accept=".json,.xmp,application/json,application/xml,text/xml" hidden><span>${noteText?esc(noteText):t('recipeMeta')}</span></div>
 <div class="color-history"><small>${t('styleProfiles')}</small>${button('saveProfile',t('saveProfile'))}${button('importBatchXmp',t('importBatchXmp'))}<input type="file" id="batchXmpInput" name="batchXmpInput" accept=".xmp,application/xml,text/xml" multiple hidden>
 ${(opts.state.profiles||[]).length?(opts.state.profiles||[]).map(p=>`<span class="chip">${button('applyProfile',esc(p.name),'',p.id)}${btn('tone-delProfile','×','icon',`data-value="${esc(p.id)}" aria-label="${esc(t('deleteProfileBtn',{name:p.name}))}"`)}</span>`).join(''):`<span>${t('noProfiles')}</span>`}</div>
 <div class="color-history"><small>${t('savedVersions')}</small>
 ${grades(f).length?grades(f).map(k=>button('restore',titleOf(f,k,engines)+(f.choice===k?' ✓':''),'',k)).join(''):`<span>${t('noSavedVersions')}</span>`}</div>
 </div><section class="color-panel">
 <div class="row base-row"><small>${t('baseLayer')}</small><select id="base" name="base" aria-label="${t('baseLayer')}">${options.map(k=>`<option value="${k}" ${base===k?'selected':''}>${esc(titleOf(f,k,engines))}</option>`).join('')}</select></div>
 ${assistantPanel(d,button,esc)}
 <div class="quick-start">${button('auto',`<span class="ellipsis">${t('autoLight')}</span>`)}${button('myStyle',`<span class="ellipsis">${t('applyMyStyle')}</span>`)}</div>
 <div id="tasteInfo">${tasteSummaryHtml(genre)}</div>
 <div class="pref-tools">${button('preference',t('prefCompare'))}${f.preferenceGenre?button('forget',t('prefForget',{genre:esc(genreName(f.preferenceGenre))})):''}</div>
 ${scopeHtml}
 ${d.regionMode?regionPanelHtml(d,f,opts.state,btn,esc):''}
 <canvas id="hist" width="512" height="112" aria-label="RGB Histogram"></canvas><div id="readout"></div>
 <div class="seg color-tabs">${groups.map((_,i)=>button('section',t('grp_'+i),i===d.section?'active':'',i)).join('')}</div>
 <div id="sliders">${sliders(d)}</div>
 <div id="saveColor"></div>
 ${button('batch',t('syncToPicks',{n:selected}),'wide')}
 </section></div><img hidden id="toneSource" src="${baseUrl}" alt="">`
}
function drawCurveGraph(s){
 const c=$('#curveCanvas')
 if(!c)return
 const ctx=c.getContext('2d'), w=c.width, h=c.height
 ctx.clearRect(0,0,w,h)
 ctx.strokeStyle='#ffffff18'; ctx.lineWidth=1
 for(let i=1;i<4;i++){
  const x=w*i/4, y=h*i/4
  ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke()
  ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke()
 }
 ctx.strokeStyle='#ffffff30'; ctx.setLineDash([4,4])
 ctx.beginPath();ctx.moveTo(0,h);ctx.lineTo(w,0);ctx.stroke()
 ctx.setLineDash([])
 ctx.strokeStyle='#9be2cb'; ctx.lineWidth=2
 ctx.beginPath()
 for(let x=0;x<=w;x+=2){
  const y=evalCurve(x/w,s)
  const py=h-y*h
  if(x===0)ctx.moveTo(x,py); else ctx.lineTo(x,py)
 }
 ctx.stroke()
}
function buttons(){
 const {d,f,btn,photo,state}=editor
 const v=current(d,f)
 const m=d.regions?.length?null:activeMask(d,f)
 const genre=d.genre??state?.genre??'general'
 const waiting=state.jobs.some(j=>j.frame===f.id&&['running','queued'].includes(j.status)&&
   j.grade?.base===d.base&&sameMask(j.grade?.mask,m)&&sameRegions(j.grade?.regions,d.regions)&&
   sameDetailConfig(j.grade,d,genre)&&JSON.stringify(j.grade.params)===JSON.stringify(d.params))
 const canRender=hasAnyEdit(d.params)||hasActiveRegionEdits(d.regions)||hasActiveDetailEdits(d.regions)
 $('#saveColor').innerHTML=v?`${btn('tone-choose',f.choice===v&&f.mark==='edit'?t('selectedDelivery'):t('chooseGradeAndMark'),'primary wide',`data-value="${v}"`)}
 <a class="wide" href="${photo(f,'master',v)}" download>${t('downloadTiff')}</a>`:
 btn('tone-save',waiting?t('renderingInQueue'):t('renderFullRes'),'primary wide',waiting||!canRender?'disabled':'')
 for(const control of ['undo','redo'])$(`[data-do="tone-${control}"]`).disabled=!d[control].length
 for(const b of document.querySelectorAll('.look'))b.classList.toggle('active',
   JSON.stringify(settings(presets[b.dataset.value][1]))===JSON.stringify(d.params))
 for(const b of document.querySelectorAll('.master-chip'))b.classList.toggle('active',
   JSON.stringify(settings(masterLooks[b.dataset.value][1]))===JSON.stringify(d.params))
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
function renderGeometryCanvas(srcCanvas,destCanvas,s,showOverlay){
 const origW=srcCanvas.width, origH=srcCanvas.height
 const box=computeCropBox(origW,origH,s)
 const rad=box.angle*Math.PI/180
 // Rotate into a scratch canvas first so both crop and overlay match Sharp's geometry.
 const rot=document.createElement('canvas')
 rot.width=box.rotW; rot.height=box.rotH
 const rctx=rot.getContext('2d')
 rctx.translate(rot.width/2,rot.height/2)
 if(rad)rctx.rotate(rad)
 rctx.drawImage(srcCanvas,-origW/2,-origH/2)
 if(showOverlay){
  destCanvas.width=rot.width; destCanvas.height=rot.height
  const ctx=destCanvas.getContext('2d')
  ctx.clearRect(0,0,rot.width,rot.height)
  ctx.drawImage(rot,0,0)
  // Dim outside the crop box and draw bright rule-of-thirds guides inside.
  ctx.fillStyle='rgba(0,0,0,0.52)'
  ctx.fillRect(0,0,rot.width,box.top)
  ctx.fillRect(0,box.top+box.height,rot.width,rot.height-box.top-box.height)
  ctx.fillRect(0,box.top,box.left,box.height)
  ctx.fillRect(box.left+box.width,box.top,rot.width-box.left-box.width,box.height)
  ctx.strokeStyle='#9be2cb'; ctx.lineWidth=Math.max(2,Math.round(Math.min(rot.width,rot.height)/320))
  ctx.strokeRect(box.left,box.top,box.width,box.height)
  ctx.strokeStyle='rgba(255,255,255,0.4)'; ctx.lineWidth=1
  for(let i=1;i<=2;i++){
   const gx=box.left+box.width*i/3, gy=box.top+box.height*i/3
   ctx.beginPath();ctx.moveTo(gx,box.top);ctx.lineTo(gx,box.top+box.height);ctx.stroke()
   ctx.beginPath();ctx.moveTo(box.left,gy);ctx.lineTo(box.left+box.width,gy);ctx.stroke()
  }
 }else{
  destCanvas.width=box.width; destCanvas.height=box.height
  const ctx=destCanvas.getContext('2d')
  ctx.clearRect(0,0,box.width,box.height)
  ctx.drawImage(rot,box.left,box.top,box.width,box.height,0,0,box.width,box.height)
 }
}
async function ensureMaskAlpha(target){
 const {d,f,photo}=target
 const m=activeMask(d,f)
 if(!m||!target.input||!f.versions[m.version]?.subject||f.versions[d.base]?.cropped){target.maskAlpha=null;return}
 const cacheKey=target.key+':'+m.version+':'+target.input.width+'x'+target.input.height
 if(maskCache.has(cacheKey)){
  const cached=maskCache.get(cacheKey)
  maskCache.delete(cacheKey)
  maskCache.set(cacheKey,cached)
  target.maskAlpha=cached
  paint()
  return
 }
 const img=new Image()
 await new Promise((ok,fail)=>{img.onload=ok;img.onerror=fail;img.src=photo(f,'mask',m.version)})
 if(editor!==target)return
 const c=document.createElement('canvas')
 c.width=target.input.width; c.height=target.input.height
 const ctx=c.getContext('2d',{willReadFrequently:true})
 ctx.drawImage(img,0,0,c.width,c.height)
 const rgba=ctx.getImageData(0,0,c.width,c.height).data
 const alpha=new Uint8Array(c.width*c.height)
 for(let p=0;p<alpha.length;p++)alpha[p]=rgba[p*4]
 if(maskCache.size>=MAX_MASK_CACHE){
  const oldest=maskCache.keys().next().value
  if(oldest!==undefined)maskCache.delete(oldest)
 }
 maskCache.set(cacheKey,alpha)
 target.maskAlpha=alpha
 paint()
}
function gradedPixels(target,params){
 const {d,input,maskAlpha}=target
 const copy=new ImageData(new Uint8ClampedArray(input.data),input.width,input.height)
 const data=copy.data
 if(d.regions?.length){
  const activeRegions=previewRegionsWithPending(d.regions,d.regionReviews,d.regionPreviewPendingId,d.regionRevState||null)
  let working=data
  if(hasActiveDetailEdits(activeRegions)){
   const pKey=target.key+':'+input.width+'x'+input.height+':'+d.base
   if(target.cleanPreviewKey!==pKey||!target.cleanPreview8){
    target.cleanPreview8=fastPreviewDenoise8(input.data,input.width,input.height)
    target.cleanPreviewKey=pKey
   }
   const det=applyRegionDetailEdits(data,target.cleanPreview8,input.width,input.height,4,activeRegions,{
    genre:d.genre??target.state?.genre??'general'
   })
   working=det.pixels
   data.set(working)
  }
  applyRegionEdits(data,input.width,input.height,4,activeRegions,hasTone(params)?params:null)
  return copy
 }
 if(hasTone(params)&&(d.maskScope==='full'||maskAlpha?.length===input.width*input.height)){
  transform(data,4,params)
  if(d.maskScope!=='full'){
   const src=input.data, subj=d.maskScope==='subject'
   for(let p=0,i=0;p<maskAlpha.length;p++,i+=4){
    const a=maskAlpha[p]/255
    const w=subj?a:1-a
    const inv=1-w
    data[i]=Math.round(src[i]*inv+data[i]*w)
    data[i+1]=Math.round(src[i+1]*inv+data[i+1]*w)
    data[i+2]=Math.round(src[i+2]*inv+data[i+2]*w)
   }
  }
 }
 return copy
}
function assistantPreview(target,params){
 const src=document.createElement('canvas')
 src.width=target.input.width;src.height=target.input.height
 src.getContext('2d').putImageData(gradedPixels(target,params),0,0)
 if(!hasCrop(params))return src
 const crop=document.createElement('canvas')
 renderGeometryCanvas(src,crop,params,false)
 return crop
}
function paint(){
 const after=$('#after'), before=$('#before')
 if(!after||!before||!editor?.input)return
 const {d,input,baseCanvas}=editor
 const copy=gradedPixels(editor,d.params), data=copy.data
 histogram(data)
 if(d.clipping)for(let i=0;i<data.length;i+=4){
   const high=Math.max(data[i],data[i+1],data[i+2])
   if(high===255||high===0){data[i]=high;data[i+1]=high?45:105;data[i+2]=high?50:255}
 }
 const gradedCanvas=editor.gradedCanvas||(editor.gradedCanvas=document.createElement('canvas'))
 gradedCanvas.width=input.width; gradedCanvas.height=input.height
 gradedCanvas.getContext('2d').putImageData(copy,0,0)

 const cropped=hasCrop(d.params)
 const showOverlay=d.section===4
 if(cropped||showOverlay){
  renderGeometryCanvas(gradedCanvas,after,d.params,showOverlay)
  if(baseCanvas)renderGeometryCanvas(baseCanvas,before,d.params,showOverlay)
 }else{
  if(after.width!==input.width||after.height!==input.height){after.width=input.width;after.height=input.height}
  after.getContext('2d').drawImage(gradedCanvas,0,0)
  if(baseCanvas){
   if(before.width!==input.width||before.height!==input.height){before.width=input.width;before.height=input.height}
   before.getContext('2d').drawImage(baseCanvas,0,0)
  }
 }
 drawCurveGraph(d.params)
 paintRegionOverlay(editor)
 $('#colorHint').textContent=d.compare?t('hintCompare'):(hasAnyEdit(d.params)||hasActiveRegionEdits(d.regions)||hasActiveDetailEdits(d.regions))?t('hintPreview'):t('hintUnedited')
 buttons()
}
function divider(d){
 $('#colorView').style.setProperty('--cut',d.split+'%')
 $('#before').hidden=$('#colorLine').hidden=$('#colorSplit').hidden=!d.compare
 $('#before').style.clipPath='inset(0 '+(100-d.split)+'% 0 0)'
}
async function ensureTaste(target){
 const genre=target.d.genre??target.state.genre??'general'
 const cacheKey=String(target.state.rev||0)+':'+genre
 if(tasteCache.key===cacheKey){
  if(tasteCache.data)return tasteCache.data
  if(tasteCache.promise)return tasteCache.promise
 }
 const promise=(async()=>{
  try{
   const res=await fetch('/taste?genre='+encodeURIComponent(genre),{cache:'no-store'})
   if(!res.ok)throw Error(t('reqFailed'))
   const data=await res.json()
   if(!data.preferences?.count){usePreferences.delete(genre);strengths.delete(genre)}
   if(tasteCache.key===cacheKey)tasteCache={key:cacheKey,data,loading:false,promise:null}
   const el=$('#tasteInfo')
   if(el&&tasteCache.key===cacheKey&&editor)el.innerHTML=tasteSummaryHtml(genre)
   return data
  }catch{
   if(tasteCache.key===cacheKey)tasteCache={key:'',data:null,loading:false,promise:null}
   return null
  }
 })()
 tasteCache={key:cacheKey,data:null,loading:true,promise}
 return promise
}
function applyRefMatch(target,recordUndo=true){
 const {d,input}=target
 if(!input||!d.refAnalysis)return
 const srcTone=target.srcTone||(target.srcTone=analyzeTone(input.data,4))
 const {params,summary}=matchReference(srcTone,d.refAnalysis,{
   strength:d.refStrength/100,
   skinGuard:d.refSkinGuard
 })
 d.refPalette=summary.palette||d.refPalette
 d.noteMeta={kind:'ref',name:d.refName,summary}
 d.refNote=formatNote(d)
 if(recordUndo)update(d,params)
 else d.params=params
 persist(d)
}
async function ensureRegionBinding(target){
 const {d,f,id}=target
 if(!f?.versions?.[d.base]||d.regionUnsupportedSchema)return
 const bKey=id+':'+f.id+':'+d.base
 if(d.regionBindingKey===bKey&&d.regionBinding)return
 const reqSeq=(d.regionBindingSeq=(d.regionBindingSeq||0)+1)
 try{
  const binding=await fetchRegionBinding(id,f.id,d.base)
  if(editor?.key!==target.key||editor?.d!==d||d.regionBindingSeq!==reqSeq||d.base!==binding.baseVersion)return
  d.regionBindingKey=bKey
  d.regionBinding=binding
  if(d.regionServerBinding){
   d.regionBindingStatus=bindingsEqual(d.regionServerBinding,binding)?'verified':'mismatch'
  }else{
   d.regionBindingStatus=d.regions?.length?'unverified':'verified'
  }
  if(d.regionRevState){
   const hashChanged=d.regionRevState.baseSha256&&d.regionRevState.baseSha256!==binding.baseSha256
   d.regionRevState=hashChanged
     ? bumpEditorEpoch(d.regionRevState,{projectId:id,frameId:f.id,baseVersion:d.base,baseSha256:binding.baseSha256})
     : {...d.regionRevState,baseSha256:binding.baseSha256}
   if(hashChanged){
    const stale=markReviewsStale(d.regionReviews||{},d.regionStaleHistory||[],d.regionRevState)
    d.regionReviews=stale.reviewMap
    d.regionStaleHistory=stale.staleHistory
   }
  }
  if(d.localRecoveryCandidate&&!d.localRecoveryOffer){
   const rec=resolveDraftRecovery({serverDraft:f.regions,localDraft:d.localRecoveryCandidate,currentBinding:binding})
   if(rec.canOfferLocalRecovery)d.localRecoveryOffer=d.localRecoveryCandidate
   else d.localRecoveryCandidate=null
  }
  if($('#regionPanel')?.isConnected)editor.render()
 }catch{
  if(editor?.key===target.key&&editor?.d===d&&d.regionBindingSeq===reqSeq){d.regionBindingKey='';d.regionBindingStatus='unverified'}
 }
}
function regionHelpers(target=editor){
 const targetKey=target?.key
 const targetD=target?.d
 return {
  isCurrent(startKey,startFrame,startBase,startEpoch){
   if(!editor||editor.key!==startKey||editor.d!==targetD||editor.f?.id!==startFrame||editor.d?.base!==startBase)return false
   if(startEpoch!=null&&(editor.d?.regionRevState?.editorEpoch??0)!==startEpoch)return false
   return true
  },
  commitRegions(next,recordUndo,opts={}){
   if(!targetD||targetD.regionUnsupportedSchema)return
   const prevRegs=opts.prevRegions?cloneRegions(opts.prevRegions):cloneRegions(targetD.regions||[])
   if(recordUndo){
    update(targetD,targetD.params,targetD.base,targetD.genre,next.length?'full':targetD.maskScope,targetD.maskVersion,next,opts)
   }else{
    targetD.regions=next
    if(next.length)targetD.maskScope='full'
    targetD.regionsDirty=true
    syncRegionSafety(targetD,prevRegs,next,opts)
   }
   persist(targetD,targetKey,target?.toast)
  },
  recordUndoOnce(el){
   if(!targetD||targetD.regionUnsupportedSchema||point===el)return
   point=el
   targetD.undo.push({base:targetD.base,params:targetD.params,genre:targetD.genre,maskScope:targetD.maskScope,maskVersion:targetD.maskVersion,regions:cloneRegions(targetD.regions)})
   if(targetD.undo.length>40)targetD.undo.shift()
   targetD.redo=[]
  },
  persistDraft(){
   if(targetD)persist(targetD,targetKey,target?.toast)
  },
  clearLocalRecovery(){
   if(!targetD)return
   targetD.localRecoveryCandidate=null
   persist(targetD,targetKey,target?.toast)
  },
  repaint(){
   if(editor!==target)return
   cancelAnimationFrame(frameRequest)
   frameRequest=requestAnimationFrame(paint)
  }
 }
}
function mountEditor(){
 const img=$('#toneSource')
 if(!img)return
 const {d}=editor
 const target=editor
 void ensureTaste(target)
 if(d.regionMode)void ensureRegionBinding(target)
 mountRegionOverlay(target,regionHelpers())
 $('#regionLayer')?.addEventListener('region-escape',()=>paintRegionOverlay(target))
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
     d.noteMeta=null
     d.refNote=loaded.name?loaded.name:''
     update(d,settings(loaded.params),d.base,loaded.genre??null)
     persist(d)
     target.render()
     target.toast(isXmp?t('xmpLoaded'):t('recipeLoaded'))
   }catch(error){
     target.toast(error instanceof SyntaxError?t('recipeBadJson'):error.message)
   }
 }
 $('#batchXmpInput').onchange=async e=>{
   const list=[...(e.target.files||[])]
   e.target.value=''
   if(!list.length)return
   try{
     if(list.length>50)throw Error(t('batchXmpLimit'))
     const files=[]
     for(const file of list){
       if(file.size>262144)throw Error(t('recipeTooLarge'))
       files.push({filename:file.name,content:await file.text()})
     }
     if(editor!==target||!img.isConnected)return
     const res=await target.action('importProfilesXmp',{files,genre:d.genre??target.state.genre??'general'})
     target.toast(t('batchXmpDone',{imported:res.importedCount,updated:res.updatedCount,skipped:res.skippedCount,failed:res.failedCount}))
   }catch(error){
     target.toast(error.message)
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
     d.refAnalysis=analyzeTone(refData,4)
     d.refName=file.name
     d.refPalette=d.refAnalysis.palette
     applyRefMatch(target,true)
     target.render()
     target.toast(t('refMatched',{name:file.name}))
   }catch(error){
     target.toast(error.message||t('refDecodeFailed'))
   }finally{URL.revokeObjectURL(url)}
 }
 point=null
 divider(d)
 buttons()
 drawCurveGraph(d.params)
 const draw=()=>{
   if(!img.isConnected||!img.naturalWidth)return
   const ratio=Math.min(1,1200/img.naturalWidth,950/img.naturalHeight)
   const w=Math.max(1,Math.round(img.naturalWidth*ratio))
   const h=Math.max(1,Math.round(img.naturalHeight*ratio))
   const baseCanvas=document.createElement('canvas')
   baseCanvas.width=w; baseCanvas.height=h
   const bctx=baseCanvas.getContext('2d',{willReadFrequently:true})
   bctx.drawImage(img,0,0,w,h)
   editor.baseCanvas=baseCanvas
   editor.input=bctx.getImageData(0,0,w,h)
   editor.srcTone=null
   const before=$('#before')
   before.width=$('#after').width=w
   before.height=$('#after').height=h
   before.getContext('2d').drawImage(baseCanvas,0,0)
   for(const b of document.querySelectorAll('.look')){
     const c=b.querySelector('canvas'),context=c.getContext('2d',{willReadFrequently:true})
     const scale=Math.max(c.width/w,c.height/h)
     const tw=w*scale,th=h*scale
     context.drawImage(baseCanvas,(c.width-tw)/2,(c.height-th)/2,tw,th)
     const thumb=context.getImageData(0,0,c.width,c.height)
     transform(thumb.data,4,settings(presets[b.dataset.value][1]))
     context.putImageData(thumb,0,0)
   }
   paint()
   if(d.maskScope!=='full')void ensureMaskAlpha(editor).catch(()=>target.toast(t('missingGradeMask')))
 }
 if(img.complete&&img.naturalWidth)draw()
 else img.onload=draw
 img.onerror=()=>{if(img.isConnected)$('#colorHint').textContent=t('baseLoadFailed')}
}
function toneInput(el){
 if(!editor)return
 if(assistantPreference(el))return
 if(handleRegionInput(el,editor,regionHelpers()))return
 const {d,render}=editor
 if(el.id==='preferenceStrength'){
   strengths.set(d.genre??editor.state.genre??'general',Number(el.value))
   $('#prefValue').value=el.value+'%'
   return
 }
 if(el.id==='usePreferences'){
   const genre=d.genre??editor.state.genre??'general'
   if(el.checked)usePreferences.add(genre)
   else usePreferences.delete(genre)
   return
 }
 if(el.id==='colorSplit'){d.split=Number(el.value);divider(d);return}
 if(el.id==='base'){update(d,d.params,el.value);persist(d);render();return}
 if(el.id==='maskVersion'){update(d,d.params,d.base,d.genre,d.maskScope,el.value);persist(d);render();return}
 if(el.id==='refStrength'){
   $('.review-result')?.remove()
   if(point!==el){
     point=el
     d.undo.push({base:d.base,params:d.params,genre:d.genre,maskScope:d.maskScope,maskVersion:d.maskVersion,regions:cloneRegions(d.regions)})
     if(d.undo.length>40)d.undo.shift()
     d.redo=[]
   }
   d.refStrength=Number(el.value)
   const valEl=$('#refStrengthVal')
   if(valEl)valEl.textContent=d.refStrength+'%'
   applyRefMatch(editor,false)
   for(const inp of document.querySelectorAll('[data-tone]')){
     const key=inp.dataset.tone
     inp.value=d.params[key]
     inp.previousElementSibling.querySelector('button').textContent=fmt(key,d.params[key])
   }
   cancelAnimationFrame(frameRequest)
   frameRequest=requestAnimationFrame(paint)
   return
 }
 const k=el.dataset.tone
 if(!k)return
 $('.review-result')?.remove()
 if(point!==el){
   point=el
   d.undo.push({base:d.base,params:d.params,genre:d.genre,maskScope:d.maskScope,maskVersion:d.maskVersion,regions:cloneRegions(d.regions)})
   if(d.undo.length>40)d.undo.shift()
   d.redo=[]
 }
 d.params={...d.params,[k]:Number(el.value)}
 el.previousElementSibling.querySelector('button').textContent=fmt(k,d.params[k])
 syncRegionSafety(d,d.regions||[],d.regions||[],{geometry:d.params})
 persist(d)
 cancelAnimationFrame(frameRequest)
 frameRequest=requestAnimationFrame(paint)
}
document.addEventListener('change',()=>point=null)
function blendPersonalClient(learned,auto){
 const clampKey=(k,v)=>Math.round(Math.min(limits(k)[1],Math.max(limits(k)[0],v)))
 const expBias=Math.max(-20,Math.min(20,Math.round((learned.exposure||0)*0.35)))
 return settings({
   ...learned,
   exposure:clampKey('exposure',Math.min((auto.exposure||0)+expBias,Math.max(auto.exposure||0,28))),
   shadows:clampKey('shadows',Math.round((auto.shadows||0)*0.65+(learned.shadows||0)*0.55)),
   highlights:clampKey('highlights',Math.min(auto.highlights||0,Math.round((auto.highlights||0)*0.7+(learned.highlights||0)*0.55))),
   straighten:0,cropAspect:0,cropZoom:0,cropX:0,cropY:0
 })
}
async function toneCommand(op,value){
 const {f,d,render,toast,action,selected,input,ask}=editor
 const params=d.params
 const genre=d.genre??editor.state.genre??'general'
 if(op==='regionMode'){
  d.regionMode=!d.regionMode
  if(d.regionMode&&d.maskScope!=='full')d.maskScope='full'
  persist(d)
  return render()
 }
 if(op.startsWith('reg:')){
  return handleRegionCommand(op.slice(4),value,editor,regionHelpers())
 }
 if(op==='forget'){
   await action('clearPreference',{frame:f.id})
   return toast(t('prefForgot'))
 }
 if(op==='preference'){
   if(!input)return toast(t('waitBaseLoad'))
   if(d.maskScope!=='full'||f.mark==='skip')return toast(t('prefScope'))
   const target=editor
   const summary=(await ensureTaste(target))?.preferences
   if(editor?.key!==target.key||d.params!==params)return
   const vote=await comparePreference(d,genreName(genre),p=>assistantPreview(target,p),toast,summary)
   if(!vote||editor?.key!==target.key||d.params!==params)return
   await action('setPreference',{frame:f.id,genre,...vote})
   return toast(t('prefSaved'))
 }
 if(op==='agentCheck')return checkAssistant(toast)
 if(op==='recommend'||op==='swapRoles')return selectRoles(op==='swapRoles')
 if(op==='assist'){
   const target=editor, mask=activeMask(d,f), {base,maskScope,maskVersion}=d
   if(!input)return toast(t('waitBaseLoad'))
   if(mask&&!target.maskAlpha)return toast(t('missingGradeMask'))
   const strength=$('#usePreferences')?.checked?strengthFor(genre):0
   const preferences=strength?(await ensureTaste(target))?.preferences:null
   if(editor?.key!==target.key||d.params!==params)return
   const result=await runAssistant(target,p=>assistantPreview(target,p),preferences,strength)
   if(!result||editor?.key!==target.key||editor.d!==d||d.base!==base||d.maskScope!==maskScope||d.maskVersion!==maskVersion||!$('#toneSource')||d.params!==params)return
   d.assistantResult={...result,base:d.base,scope:d.maskScope,mask:d.maskVersion,genre:d.genre}
   if(JSON.stringify(result.params)===JSON.stringify(params)){editor.render();return editor.toast(t('assistUnchanged'))}
   update(d,result.params)
   persist(d)
   editor.render()
   if(!hasAnyEdit(d.params))return
   await editor.action('grade',{frame:f.id,base:d.base,params:d.params,...(mask&&{mask})})
   return editor.toast(t('queuedGrade'))
 }
 if(op==='ref'){if(!input)return toast(t('waitBaseLoad'));return $('#refInput').click()}
 if(op==='skinGuard'){
   d.refSkinGuard=!d.refSkinGuard
   applyRefMatch(editor,true)
   render()
   return
 }
 if(op==='upload')return $('#recipeInput').click()
 if(op==='importBatchXmp')return $('#batchXmpInput').click()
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
   if(!hasAnyEdit(params))return toast(t('adjustFirst'))
   if((d.maskScope!=='full'||d.regions?.length||hasCrop(params)||(params.mono>0&&params.mono<100))&&
      !await ask(t('xmpLimits')))return
   const xml=toXmp(params)
   const a=document.createElement('a')
   a.href=URL.createObjectURL(new Blob([xml],{type:'application/rdf+xml'}))
   a.download='ShibaRAW-look.xmp'
   a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),10000)
   return
 }
 if(op==='saveProfile'){
   if(!hasTone(params))return toast(t('adjustFirst'))
   const name=await ask(t('saveProfilePrompt'),formatNote(d)||f.name.replace(/\.[^.]+$/,''),60)
   if(!name||!name.trim())return
   if(editor.state.profiles?.some(p=>p.name.toLowerCase()===name.trim().toLowerCase())&&
      !await ask(t('replaceProfile',{name:name.trim()})))return
   await action('saveProfile',{profile:{name:name.trim(),genre:d.genre??editor.state.genre,denoiser:editor.engines[d.base]?d.base:'original',params}})
   return toast(t('profileSaved',{name:name.trim()}))
 }
 if(op==='applyProfile'){
   const prof=(editor.state.profiles||[]).find(p=>p.id===value)
   if(!prof)return
   d.noteMeta=null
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
 if(op==='myStyle'){
   if(!input)return toast(t('waitBaseLoad'))
   const target=editor,td=await ensureTaste(target)
   if(editor?.key!==target.key||d.params!==params)return
   const strength=strengthFor(genre)
   const preferences=d.maskScope==='full'&&strength?td?.preferences:null
   const n=(td?.samples||0)+(preferences?.count||0)
   if(!n)return toast(t(td?.preferences?.count?(strength?'prefScope':'prefZero'):'tasteEmpty'))
   const blended=td.samples?blendPersonalClient(td.params,autoLight(input.data)):{...params}
   for(const key of ['straighten','cropAspect','cropZoom','cropX','cropY'])blended[key]=params[key]
   if(preferences?.count){
     const proposed=personalize(blended,preferences,strength)
     const before=gradedPixels(target,params),after=gradedPixels(target,proposed)
     if(highlightRisk(before,after)||shadowRisk(before,after))return toast(t('prefRisk'))
     Object.assign(blended,proposed)
   }
   if(JSON.stringify(blended)===JSON.stringify(params))return toast(t('prefUnchanged'))
   d.noteMeta={kind:'taste',n}
   d.refNote=formatNote(d)
   update(d,blended)
   persist(d)
   render()
   return toast(t('tasteApplied',{n}))
 }
 if(op==='copy'){clipboard={...params};return toast(t('copiedParams'))}
 if(op==='paste'){
   if(!clipboard)return toast(t('copyFirst'))
   update(d,clipboard)
 }
 if(op==='undo'||op==='redo'){
   const prior=d[op].pop()
   if(!prior)return
   const prevBase=d.base
   const prevRegions=cloneRegions(d.regions||[])
   const keepUnsupported=Boolean(d.regionUnsupportedSchema)
   d[op==='undo'?'redo':'undo'].push({params,base:prevBase,genre:d.genre,maskScope:d.maskScope,maskVersion:d.maskVersion,regions:keepUnsupported?[]:prevRegions})
   Object.assign(d,prior)
   // Unknown future schema stays read-only: undo/redo must never resurrect old regions.
   d.regions=keepUnsupported?[]:cloneRegions(prior.regions||[])
   if(d.regions.length&&!d.regions.some(r=>r.id===d.activeRegionId))d.activeRegionId=d.regions[0].id
   d.regionAssistResult=null
   const baseChanged=prior.base!==prevBase
   if(baseChanged){
     d.regionBinding=null;d.regionBindingKey='';d.regionBindingStatus='pending'
     d.localRecoveryCandidate=null;d.localRecoveryOffer=null
   }
   if(!keepUnsupported){
     d.regionsDirty=true
     syncRegionSafety(d,prevRegions,d.regions,{baseChanged,geometry:d.params})
   }
 }
 if(op==='reset')update(d,settings(),d.base,null,'full',d.maskVersion)
 if(op==='resetCrop')update(d,{...params,straighten:0,cropAspect:0,cropZoom:0,cropX:0,cropY:0})
 if(op==='one')update(d,{...params,[value]:0})
 if(op==='aspect')update(d,{...params,cropAspect:Number(value)})
 if(op==='preset')update(d,settings(presets[value][1]),d.base,GENRES.includes(value)?value:null)
 if(op==='master'){
   const m=masterLooks[value]
   if(!m)return
   d.noteMeta={kind:'master',id:value}
   d.refNote=formatNote(d)
   update(d,settings(m[1]),d.base,d.genre)
 }
 if(op==='restore'){
   if(d.regionUnsupportedSchema)return toast(t('regUnsupportedSchema',{schema:d.regionUnsupportedSchema}))
   const v=f.versions[value].grade
   const nextRegs=cloneRegions(v.regions||[])
   update(d,settings(v.params),v.base,d.genre,nextRegs.length?'full':(v.mask?.scope||'full'),v.mask?.version||d.maskVersion,nextRegs,{isReplace:true})
   if(nextRegs.length){d.regionMode=true;d.activeRegionId=nextRegs[0].id}
 }
 if(op==='auto'){
   if(!input)return toast(t('waitBaseLoad'))
   update(d,{...params,...autoLight(input.data)})
 }
 if(op==='section')d.section=Number(value)
 if(op==='hslAxis')d.hslAxis=value
 if(op==='maskScope')update(d,d.params,d.base,d.genre,value,d.maskVersion)
 if(op==='compare')d.compare=!d.compare
 if(op==='clip')d.clipping=!d.clipping
 if(op==='save'||op==='batch'){
   const target=editor, startKey=target.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0
   if(d.regionUnsupportedSchema)return toast(t('regUnsupportedSchema',{schema:d.regionUnsupportedSchema}))
   if(d.regionBindingStatus==='mismatch'&&d.regions?.length)return toast(t('regImportMismatchBlock'))
   const regions=d.regions?.length?cloneRegions(d.regions):null
   const sentParams=settings(d.params)
   const sentFingerprint=regions?JSON.stringify({e:startEpoch,g:d.regionRevState?.geometryRev??0,l:d.regionRevState?.lockRev??0,o:d.regionRevState?.objectState||{},r:regions}):''
   const mask=regions?null:activeMask(d,f)
   if(mask&&(!f.versions[mask.version]?.subject||f.versions[d.base]?.cropped||!editor.maskAlpha))
     return toast(t('missingGradeMask'))
   if(op==='batch'){
     if(regions)return toast(t('regNoBatch'))
     if(!selected)return toast(t('markPicksFirst'))
     if(!await ask(t('syncBatchConfirm',{n:selected})+(mask?' '+t('syncMaskConfirm'):'')))return
   }
   if(op==='save'&&regions){
     const expectedDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0)
     d.inFlightRegionAction={expectedRev:expectedDraftRev,op:'save'}
     try{
       const saved=await action('saveRegions',{
         frame:Number(startFrame),
         baseVersion:startBase,
         expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
         expectedDraftRev,
         objects:regions
       })
       // Check stable editor identity (not object ref, since action() refreshes -> gradePage()) BEFORE mutating state.
       if(editor?.key!==startKey||editor?.d!==d||editor?.f?.id!==startFrame||d.base!==startBase||(d.regionRevState?.editorEpoch??0)!==startEpoch)return
       if(saved?.regions){
         d.regionDraftRev=saved.regions.draftRev
         if(saved.regions.binding&&saved.regions.binding.baseVersion===d.base){
           d.regionBinding=saved.regions.binding
           d.regionServerBinding=saved.regions.binding
           d.regionBindingStatus='verified'
         }else if(saved.regions.binding){
           d.regionServerBinding=saved.regions.binding
           d.regionBindingStatus='mismatch'
         }
       }
       const curFp=JSON.stringify({e:d.regionRevState?.editorEpoch??0,g:d.regionRevState?.geometryRev??0,l:d.regionRevState?.lockRev??0,o:d.regionRevState?.objectState||{},r:d.regions||[]})
       d.regionsDirty=curFp!==sentFingerprint
       persist(d,startKey,target.toast)
     }catch(err){
       if(editor?.key!==startKey||editor?.d!==d||editor?.f?.id!==startFrame||d.base!==startBase||(d.regionRevState?.editorEpoch??0)!==startEpoch)return
       d.regionsDirty=true
       render()
       return toast(String(err?.message||'').includes('DRAFT_REV_CONFLICT')?t('regDraftConflict'):(err?.message||t('regDraftSaveFailed')))
     }finally{
       d.inFlightRegionAction=null
     }
   }
   if(op==='save'&&(editor?.key!==startKey||editor?.d!==d||editor?.f?.id!==startFrame||d.base!==startBase))return
   if(op==='save'&&regions&&(d.regionRevState?.editorEpoch??0)!==startEpoch)return
   const result=await action(op==='save'?'grade':'gradeBatch',{
     frame:startFrame,base:startBase,params:sentParams,
     ...(mask&&{mask}),
     ...(regions&&{regions}),
     ...(regions&&hasActiveDetailEdits(regions)&&{detailEngine:d.regionDetailEngine||'auto',detailGenre:genre})
   })
   if(result?.skipped?.length)return toast(t('masksSkipped',{n:result.skipped.length,m:result.matched}))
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
