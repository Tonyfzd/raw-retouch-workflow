import {isRawItem} from './source.js'

export function hasOriginalBaseline(f){
 return Boolean(f?.versions?.original)
}

export function createCullPreviewPref(projectId,frameId,mode){
 return mode==='original'?{projectId,frameId,mode:'original'}:null
}

export function resolveCullPreview(f,pref,projectId,photo,t){
 const raw=isRawItem(f), canOriginal=hasOriginalBaseline(f)
 const mode=canOriginal&&pref?.mode==='original'&&pref?.frameId===f?.id&&pref?.projectId===projectId?'original':'scan'
 const v=mode==='original'?'original':''
 const labelKey=mode==='original'?'cullPreviewOriginal':(raw&&f?.kind==='embedded'?'cullPreviewScanRaw':'cullPreviewScan')
 const orig=mode==='original'&&f?.versions?.original&&typeof f.versions.original==='object'?f.versions.original:null
 const width=Number(orig?.width)>0?orig.width:f?.width
 const height=Number(orig?.height)>0?orig.height:f?.height
 return {mode,v,src:photo(f,'view',v),raw,canOriginal,labelKey,label:t(labelKey),allowHotspots:mode==='scan'&&Boolean(f?.analysis?.hotspots?.length),width,height}
}

export function renderCullPreviewSwitch(pv,t,esc){
 if(!pv?.canOriginal)return ''
 const scanActive=pv.mode==='scan', origActive=pv.mode==='original'
 return `<div class="seg" role="group" aria-label="${esc(t('cullPreviewSwitchLabel'))}">`
  +`<button class="${scanActive?'active':''}" data-do="cullView" data-value="scan" aria-pressed="${scanActive}">${esc(t('cullPreviewScanShort'))}</button>`
  +`<button class="${origActive?'active':''}" data-do="cullView" data-value="original" aria-pressed="${origActive}">${esc(t('cullPreviewOriginalShort'))}</button>`
  +`</div>`
}
