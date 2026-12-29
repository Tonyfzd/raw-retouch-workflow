// Interactive Multi-Object Region Editor UI for Color Studio (v2.4 Beta + v2.5).
// Supports multi-polygon rect/lasso/extend, multi-note constraints (adjust/preserve/lock/check),
// explicit per-object local tone controls, JSON import/export, v2.5 click-to-select segmentation,
// brush +/- mask refinement, and local model note assistance with strict low-confidence gating.
import { limits } from './color.js';
import { formatControl as fmt } from './assistant.js';
import { t, getLang } from './i18n.js';
import {
  REGION_NOTE_TYPES, MAX_REGION_OBJECTS, MAX_NOTES_PER_OBJECT, MAX_STROKES_PER_OBJECT,
  DETAIL_PRESETS, OVERLAP_POLICIES, normalizeRegionDetail,
  isLockedObject, hasPreserveNote, hasCheckNote, hasAdjustNote,
  exportRegionNotes, parseRegionNotesWithMeta, rasterizeRegionMask, sparseLocalParams
} from './regions.js';
import {
  planRegionImport, createRevisionState, nextRequestSnapshot, validateResultSnapshot,
  appendStaleHistory, pickFirstPendingObjectId, resolveDraftRecovery
} from './region-safety.js';
import {
  mergeRegionReviews, acceptObjectReview, rejectObjectReview,
  quarantineStaleReview, markReviewsStale, recordAcceptedParamsRev,
  renderObjectReviewCard, reviewStatusBadge
} from './region-review.js';
import { openBurstDialog } from './region-burst-panel.js';
import { openHandoffDialog } from './region-handoff-panel.js';

export const REGION_COLORS = ['#ffbd75', '#a8f6cc', '#aac5ff', '#ffb2dc', '#ebee8e', '#9de5f0'];
export const REGION_LOCAL_SLIDERS = [
  'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
  'temperature', 'tint', 'vibrance', 'saturation'
];

const $=s=>document.querySelector(s);
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));

export function cloneRegions(list){
  return Array.isArray(list) ? structuredClone(list) : [];
}

function activeObj(d){
  if(!Array.isArray(d.regions)||!d.regions.length)return null;
  let obj=d.regions.find(r=>r.id===d.activeRegionId);
  if(!obj){obj=d.regions[0];d.activeRegionId=obj.id;}
  return obj;
}

function nextRegionId(list){
  return (list||[]).reduce((m,r)=>Math.max(m,Number(r.id)||0),0)+1;
}

function hexToRgb(hex){
  const n=parseInt(hex.slice(1),16);
  return [(n>>16)&255,(n>>8)&255,n&255];
}

function staleReasonText(code){
  if(!code)return '';
  const key='regStaleReason_'+code;
  const translated=t(key);
  return translated!==key?translated:String(code);
}

function bindingReasonText(code){
  if(!code)return '';
  const key='regBindingReason_'+code;
  const translated=t(key);
  return translated!==key?translated:String(code);
}

function bindingStatusBadge(d,f){
  if(d.regionUnsupportedSchema||f?.regions?.unsupportedSchema)return null;
  const st=d.regionBindingStatus||(d.regionBinding?'verified':(f?.regions?.objects?.length&&!f?.regions?.binding?'unverified':'pending'));
  if(st==='verified')return {cls:'reg-badge-ok',label:t('regBindingVerified')};
  if(st==='mismatch')return {cls:'reg-badge-warn',label:t('regBindingMismatch')};
  if(st==='unverified')return {cls:'reg-badge-warn',label:t('regBindingUnverified')};
  return {cls:'reg-badge-muted',label:t('regBindingPending')};
}

export function buildImportOverlaySvg(objects,dimensions=null){
  const w=dimensions?.[0]>0?dimensions[0]:960;
  const h=dimensions?.[1]>0?dimensions[1]:640;
  const escAttr=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const shapes=(objects||[]).map((obj,idx)=>{
    const color=REGION_COLORS[((obj.id||idx+1)-1)%REGION_COLORS.length];
    const locked=isLockedObject(obj);
    const paths=(obj.polygons||[]).filter(p=>p.length>=3).map(poly=>{
      const dAttr='M'+poly.map(([u,v])=>`${(u*w).toFixed(1)},${(v*h).toFixed(1)}`).join(' L')+' Z';
      return `<path d="${dAttr}" stroke="${color}" fill="${color}" fill-opacity="0.18" stroke-width="2" stroke-dasharray="${locked?'6 3':'none'}" vector-effect="non-scaling-stroke"/>`;
    }).join('');
    const anchor=obj.polygons?.[0]?.[0]||obj.clickMask?.seed||obj.strokes?.find(s=>s.op==='add')?.center||[0.5,0.5];
    const ax=clamp(anchor[0]*w,14,Math.max(14,w-14)).toFixed(1);
    const ay=clamp(anchor[1]*h,14,Math.max(14,h-14)).toFixed(1);
    return `${paths}<g transform="translate(${ax} ${ay})"><circle r="11" fill="${color}" stroke="#111" stroke-width="1.5"/><text font-size="11" y="4" text-anchor="middle" fill="#0e1714" font-weight="700">${escAttr(obj.id)}</text></g>`;
  }).join('');
  return `<svg class="reg-import-preview" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escAttr(t('regOverlayLabel'))}">${shapes}</svg>`;
}

export function buildImportPreflightHtml(replacePlan,mergePlan,incomingMeta,btn,esc,aligned=false){
  const status=replacePlan.status;
  const badgeCls=status==='verified'?'reg-badge-ok':'reg-badge-warn';
  const badgeLabel=status==='verified'?t('regBindingVerified'):status==='mismatch'?t('regBindingMismatch'):t('regBindingUnverified');
  const blocked=status==='mismatch';
  const needConfirm=status==='unverified';
  const canApply=!blocked&&(!needConfirm||aligned);
  const canMerge=canApply&&Boolean(mergePlan?.ok);
  const reasons=(replacePlan.reasons||[]).map(r=>`<li>${esc(bindingReasonText(r))}</li>`).join('');
  const canvasLine=replacePlan.canvasDiff
    ? `<small class="reg-roi-line">${esc(t('regImportCanvasDiff',{
        from:`${replacePlan.canvasDiff.from[0]}×${replacePlan.canvasDiff.from[1]}`,
        to:`${replacePlan.canvasDiff.to[0]}×${replacePlan.canvasDiff.to[1]}`
      }))}</small>`
    : '';
  const geomLine=replacePlan.geometryDiff?.length
    ? `<small class="reg-roi-line">${esc(t('regImportGeometryDiff',{fields:replacePlan.geometryDiff.join(', ')}))}</small>`
    : '';
  const mergeLimitMsg=!mergePlan?.ok&&mergePlan?.errorCode==='max_objects'
    ? `<p class="reg-gate-note">${esc(t('regImportMaxObjects',{max:MAX_REGION_OBJECTS,old:mergePlan.oldCount,add:mergePlan.newCount}))}</p>`
    : '';
  const previewObjs=mergePlan?.ok?mergePlan.previewObjects:replacePlan.previewObjects;
  const dims=incomingMeta?.dimensions||null;
  return `<div class="reg-import-body" data-import-status="${esc(status)}">
    <div class="reg-import-head">
      <strong>${esc(t('regImportTitle'))}</strong>
      <span class="reg-badge ${badgeCls}">${esc(badgeLabel)}</span>
    </div>
    <small class="reg-roi-line">${esc(t('regImportCounts',{
      old:replacePlan.oldCount,
      add:replacePlan.newCount,
      total:mergePlan?.ok?mergePlan.resultCount:replacePlan.resultCount
    }))}</small>
    ${canvasLine}
    ${geomLine}
    ${reasons?`<ul class="reg-import-reasons">${reasons}</ul>`:''}
    ${buildImportOverlaySvg(previewObjs,dims)}
    ${blocked?`<p class="reg-gate-note">${esc(t('regImportMismatchBlock'))}</p>`:''}
    ${mergeLimitMsg}
    ${needConfirm?`<label class="reg-import-confirm"><input type="checkbox" id="regImportAlignChk" ${aligned?'checked':''}><span>${esc(t('regImportAlignConfirm'))}</span></label>`:''}
    <div class="reg-import-actions">
      <button type="button" data-import-action="cancel">${esc(t('regImportCancel'))}</button>
      <button type="button" data-import-action="merge" ${canMerge?'':'disabled'}>${esc(t('regImportMergeCopy'))}</button>
      <button type="button" class="primary" data-import-action="replace" ${canApply?'':'disabled'}>${esc(t('regImportReplace'))}</button>
    </div>
  </div>`;
}

function summarizeReviews(regions,reviewMap){
  const entries=Object.values(reviewMap||{});
  const pendingId=pickFirstPendingObjectId(regions||[],reviewMap||{});
  return {
    total:entries.length,
    pending:entries.filter(r=>r?.status==='pending'&&!r.conflict&&!r.lowConfidence).length,
    accepted:entries.filter(r=>r?.status==='accepted').length,
    failed:entries.filter(r=>r?.status==='failed').length,
    stale:entries.filter(r=>r?.status==='stale').length,
    pendingId
  };
}

export function renderDetailBlockHtml(obj,d,btn,esc){
  if(!obj)return '';
  const locked=isLockedObject(obj);
  const checkOnly=hasCheckNote(obj)&&!hasAdjustNote(obj)&&!hasPreserveNote(obj)&&!locked;
  if(locked||checkOnly)return '';
  const det=obj.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
  const mode=det.mode||'off';
  const analysis=d.regionDetailResult;
  const objRes=analysis?.objects?.find(o=>o.id===obj.id)||null;
  const curQa=objRes?.current||null;
  const fmtPin=pt=>Array.isArray(pt)?`${Math.round(pt[0]*100)}%, ${Math.round(pt[1]*100)}%`:t('regDetPinUnset');
  const engine=d.regionDetailEngine||'auto';
  const engOpts={
    auto:t('regDetEngineAuto'),
    chroma:'YCbCr Chroma',
    local:'Local',
    drunet:'DRUNet AI',
    scunet_onnx:'SCUNet AI'
  };
  let qaCard='';
  if(curQa){
    const isWarn=curQa.vetoSuggested||curQa.status==='insufficient'||curQa.blurHint==='possible_motion_blur'||curQa.blurHint==='possible_oversharpen'||curQa.blurHint==='possible_softness';
    const flatLine=curQa.flat
      ? esc(t('regDetFlatMetrics',{luma:curQa.flat.lumaNoise,chroma:curQa.flat.chromaNoise,hot:curQa.flat.hotPixels}))
      : '';
    const detailLine=curQa.detail
      ? esc(t('regDetDetailMetrics',{
          edge:curQa.detail.edgeStrength,
          ret:curQa.detailRetainedPct!=null?curQa.detailRetainedPct:'—',
          dir:curQa.detail.directionalRatio
        }))
      : '';
    const blurHint=curQa.blurHint||'insufficient';
    const blurWarn=blurHint==='possible_motion_blur'||blurHint==='possible_oversharpen'||blurHint==='possible_softness';
    const blurText=esc(t('regDetBlur_'+blurHint));
    qaCard=`<div class="reg-detail-card ${isWarn?'is-warn':''}" id="regDetailCard">
      <div class="row">
        <strong>${esc(t('regDetTitle'))}</strong>
        ${curQa.vetoSuggested?`<span class="reg-badge reg-badge-warn">${esc(t('regDetVetoBadge'))}</span>`:`<span class="reg-badge ${blurWarn?'reg-badge-warn':'reg-badge-ok'}">${blurText}</span>`}
      </div>
      ${curQa.status==='insufficient'
        ? `<small>${esc(t('regDetInsufficient'))}</small>`
        : `${flatLine?`<small>${flatLine}</small>`:''}${detailLine?`<small>${detailLine}</small>`:''}${curQa.vetoSuggested&&curQa.vetoReason?`<small>${esc(curQa.vetoReason)}</small>`:''}${curQa.vetoSuggested?`<small>${blurText}</small>`:''}`}
      ${analysis?.alreadyDenoised?`<small class="warn">${esc(t('regDetAlreadyDenoised'))}</small>`:''}
      ${analysis?.fallbackFrom?`<small>${esc(t('regDetFallbackNotice',{engine:analysis.cleanEngine||'chroma'}))}</small>`:''}
      ${analysis?.proxyAnalysis&&!analysis?.fallbackFrom?`<small>${esc(t('regDetProxyNotice',{engine:analysis.cleanEngine||'chroma'}))}</small>`:''}
      ${curQa.vetoSuggested?btn('reg-vetoDetail',esc(t('regDetVetoAction')),'',`data-value="${obj.id}"`):''}
    </div>`;
  }
  return `<div class="reg-detail-block" id="regDetailBlock">
    <div class="row reg-detail-head">
      <strong>${esc(t('regDetTitle'))}</strong>
      <small>${esc(t('regDetPinsSummary',{flat:fmtPin(det.flatSample),detail:fmtPin(det.detailSample)}))}</small>
    </div>
    <div class="reg-detail-seg">
      ${['off','light','standard','custom'].map(m=>btn('reg-detailPreset',esc(t('regDetMode_'+m)),mode===m?'active':'',`data-value="${m}"`)).join('')}
    </div>
    <div class="tone">
      <span><em>${esc(t('regDetDenoiseMix'))}</em><button data-do="reg-resetDetailMix" title="${esc(t('clickToReset'))}">${det.denoiseMix}%</button></span>
      <input type="range" id="regDetailMix" min="0" max="100" step="1" value="${det.denoiseMix}" aria-label="${esc(t('regDetDenoiseMix'))}">
    </div>
    <div class="tone">
      <span><em>${esc(t('regDetTextureProtect'))}</em><button data-do="reg-resetDetailProtect" title="${esc(t('clickToReset'))}">${det.textureProtect}%</button></span>
      <input type="range" id="regDetailProtect" min="0" max="100" step="1" value="${det.textureProtect}" aria-label="${esc(t('regDetTextureProtect'))}">
    </div>
    <div class="reg-detail-row">
      <label><span>${esc(t('regDetEdgeLift'))}</span><select id="regDetailEdgeLift">${[0,1,2].map(n=>`<option value="${n}" ${det.edgeLift===n?'selected':''}>${n}</option>`).join('')}</select></label>
      <label><span>${esc(t('regDetOverlapOrder'))}</span><input type="number" id="regDetailOrder" min="0" max="9999" value="${det.overlapOrder??0}"></label>
    </div>
    <div class="reg-detail-row">
      <label><span>${esc(t('regDetOverlapPolicy'))}</span><select id="regDetailOverlapPolicy">${OVERLAP_POLICIES.map(k=>`<option value="${k}" ${det.overlapPolicy===k?'selected':''}>${esc(t('regDetOverlap_'+k))}</option>`).join('')}</select></label>
      <label><span>${esc(t('regDetEngine'))}</span><select id="regDetailEngine">${Object.entries(engOpts).map(([k,v])=>`<option value="${k}" ${engine===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>
    </div>
    <div class="reg-pin-row">
      ${btn('reg-tool',esc(t('regDetPinFlat')),d.regionTool==='pinFlat'?'active':'','data-value="pinFlat"')}
      ${btn('reg-tool',esc(t('regDetPinDetail')),d.regionTool==='pinDetail'?'active':'','data-value="pinDetail"')}
      ${(det.flatSample||det.detailSample)?btn('reg-clearPins',esc(t('regDetClearPins')),'link'):''}
    </div>
    ${btn('reg-analyzeDetail',esc(t('regDetAnalyzeBtn')),'wide')}
    ${qaCard}
    <small class="reg-model-hint">${esc(t('regDetNoGenerativeNote'))}</small>
  </div>`;
}

export function regionToolbarHtml(d,btn){
  const tool=d.regionTool||'rect';
  const extend=Boolean(d.regionExtend&&activeObj(d));
  const show=d.regionShow!==false;
  const tol=d.regionTolerance??26;
  const brushPct=Math.round((d.regionBrushRadius??0.05)*100);
  const zoom=d.regionZoom||0;
  const readOnly=Boolean(d.regionUnsupportedSchema);
  const dis=readOnly?'disabled':'';
  const b=(op,label,cls='',val='',extra='')=>btn('reg-'+op,label,cls,`data-value="${val}" ${extra}`);
  return `<div class="region-toolbar" role="toolbar" aria-label="${t('regToolsLabel')}">
    <div class="region-tool-row">
      ${b('extend',t('regNewObj'),!extend?'active':'','0',dis)}
      ${b('extend',t('regExtendObj'),extend?'active':'','1',dis)}
      <span class="reg-sep"></span>
      ${b('tool',t('regToolRect'),tool==='rect'?'active':'','rect',dis)}
      ${b('tool',t('regToolLasso'),tool==='lasso'?'active':'','lasso',dis)}
      ${b('tool',t('regToolClick'),tool==='click'?'active':'','click',dis)}
      ${b('tool',t('regToolBrushAdd'),tool==='brushAdd'?'active':'','brushAdd',dis)}
      ${b('tool',t('regToolBrushSub'),tool==='brushSub'?'active':'','brushSub',dis)}
      <span class="reg-sep"></span>
      ${b('toggleShow',show?t('regHideOverlay'):t('regShowOverlay'))}
      ${b('toggleOverlap',t('regDetShowOverlap'),d.regionShowOverlap?'active':'')}
      <span class="reg-zoom-group" role="group" aria-label="${t('regDetZoomLabel')}">
        ${b('zoom',t('regDetZoomReset'),!zoom?'active':'','0')}
        ${b('zoom','100%',zoom===1?'active':'','1')}
        ${b('zoom','200%',zoom===2?'active':'','2')}
      </span>
      <span class="reg-sep"></span>
      ${b('importJson',t('regImportJson'),'','',dis)}
      <input type="file" id="regionJsonInput" accept=".json,application/json" hidden>
      ${b('exportJson',t('regExportJson'))}
      ${d.regions?.length?b('clearAll',t('regClearAll'),'danger-link','',dis):''}
    </div>
    ${tool==='click'?`<div class="region-sub-row"><label>${t('regTolerance')} <b id="regTolVal">${tol}</b><input type="range" id="regionTol" min="8" max="65" step="1" value="${tol}"></label><small>${t('regClickHint')}</small></div>`:''}
    ${(tool==='brushAdd'||tool==='brushSub')?`<div class="region-sub-row"><label>${t('regBrushSize')} <b id="regBrushVal">${brushPct}%</b><input type="range" id="regionBrush" min="1" max="25" step="1" value="${brushPct}"></label><small>${t('regBrushHint')}</small></div>`:''}
    ${tool==='pinFlat'?`<div class="region-sub-row"><small>${t('regDetPinHintFlat')}</small></div>`:''}
    ${tool==='pinDetail'?`<div class="region-sub-row"><small>${t('regDetPinHintDetail')}</small></div>`:''}
  </div>`;
}

function assistCardHtml(res,btn,esc){
  if(!res)return '';
  const pct=Math.round((res.confidence??0)*100);
  const roi=res.roiStats;
  const roiLine=roi?t('regRoiSummary',{
    cov:roi.coveragePct,luma:roi.meanLuma,hi:roi.highlightClipPct,lo:roi.shadowClipPct
  }):'';
  const badgeCls=res.conflict||res.lowConfidence?'reg-badge-warn':res.action==='lock'?'reg-badge-lock':'reg-badge-ok';
  const badgeText=res.conflict?t('regAssistConflict'):res.lowConfidence?t('regAssistLowConf',{pct}):res.action==='lock'?t('regKind_lock'):t('regAssistConf',{pct});
  const paramEntries=Object.entries(res.suggestedParams||{});
  const paramChips=paramEntries.map(([k,v])=>`<span class="reg-param-chip">${esc(t('tone_'+k))} ${esc(fmt(k,v))}</span>`).join('');
  const reasons=(res.reasons||[]).map(r=>`<li>${esc(r)}</li>`).join('');
  return `<div class="region-assist-card ${res.lowConfidence||res.conflict?'is-warn':''}" id="regionAssistCard">
    <div class="row"><strong>${t('regAssistResult')}</strong><span class="reg-badge ${badgeCls}">${esc(badgeText)}</span></div>
    ${roiLine?`<small class="reg-roi-line">${esc(roiLine)}</small>`:''}
    ${reasons?`<ul class="reg-reasons">${reasons}</ul>`:''}
    ${paramChips?`<div class="reg-param-chips">${paramChips}</div>`:''}
    ${res.lowConfidence||res.conflict
      ? `<p class="reg-gate-note">${t('regLowConfBlocked')}</p>${paramEntries.length&&!res.conflict&&res.action!=='lock'?btn('reg-applyAssistForce',t('regApplyAnyway'),'',`data-value="${res.id}"`):''}`
      : (res.autoApply?btn('reg-applyAssist',t('regApplySuggested'),'primary',`data-value="${res.id}"`):'')}
  </div>`;
}

export function regionPanelHtml(d,f,state,btn,esc){
  const list=d.regions||[];
  const obj=activeObj(d);
  const noteCount=list.reduce((n,r)=>n+(r.notes?.length||0),0);
  const modelStatus=state.regionAssist||{};
  const assist=d.regionAssistResult;
  const activeAssist=assist?.objects?.find(o=>o.id===obj?.id)||null;
  const safeCount=assist?.summary?.autoApplicable||0;
  const reviewMap=d.regionReviews||{};
  const activeReview=obj?reviewMap[obj.id]||null:null;
  const regEditor=d.regionAgentEditor||'local';
  const regReviewer=d.regionAgentReviewer||'local';
  const regRounds=d.regionAgentRounds||2;
  const unsupported=d.regionUnsupportedSchema||(f?.regions?.unsupportedSchema?f.regions.schema:'');
  const draftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f?.regions?.draftRev)?f.regions.draftRev:0);
  const hasPrev=Boolean(!unsupported&&Array.isArray(f?.regions?.previous?.objects)&&f.regions.previous.objects.length);
  const bindBadge=bindingStatusBadge(d,f);
  const revSum=summarizeReviews(list,reviewMap);
  const staleList=d.regionStaleHistory||[];
  const providerOpts={
    local:t('assistLocal'),
    codex:'Codex · '+t('assistVision'),
    agyVision:'Antigravity · '+t('assistVision'),
    agy:'Antigravity · '+t('assistStats')
  };
  const unsupportedBanner=unsupported
    ? `<div class="region-unsupported-banner" role="alert"><span>${esc(t('regUnsupportedSchema',{schema:unsupported}))}</span></div>`
    : '';
  const recoveryBar=d.localRecoveryOffer?.objects?.length&&!unsupported
    ? `<div class="region-recovery-bar" role="status">
        <span>${esc(t('regLocalRecoveryOffer',{n:d.localRecoveryOffer.objects.length}))}</span>
        <div class="row">${btn('reg-useLocalRecovery',esc(t('regLocalRecoveryUse')),'primary')}${btn('reg-dropLocalRecovery',esc(t('regLocalRecoveryDrop')))}</div>
      </div>`
    : '';
  const draftBar=`<div class="region-draft-bar">
    ${d.regionsDirty?`<span class="reg-badge reg-badge-unsaved">${esc(t('regDraftUnsaved'))}</span>`:(draftRev>0?`<span class="reg-badge reg-badge-saved">${esc(t('regDraftSaved',{rev:draftRev}))}</span>`:'')}
    ${bindBadge?`<span class="reg-badge ${bindBadge.cls}">${esc(bindBadge.label)}</span>`:''}
    ${hasPrev?btn('reg-restorePrev',esc(t('regDraftRestorePrev')),'link'):''}
  </div>`;
  const summaryBar=revSum.total
    ? `<div class="region-summary-bar" role="group" aria-label="${esc(t('regSummaryBarLabel'))}">
        ${revSum.pending&&revSum.pendingId!=null?`<button class="region-summary-btn" data-do="reg-jumpPending" data-value="${revSum.pendingId}">${esc(t('regSummaryPendingJump',{n:revSum.pending}))}</button>`:''}
        ${revSum.accepted?`<span class="reg-badge reg-badge-ok">${esc(t('regSummaryAccepted',{n:revSum.accepted}))}</span>`:''}
        ${revSum.failed?`<span class="reg-badge reg-badge-warn">${esc(t('regSummaryFailed',{n:revSum.failed}))}</span>`:''}
        ${revSum.stale?`<span class="reg-badge reg-badge-stale">${esc(t('regSummaryStale',{n:revSum.stale}))}</span>`:''}
      </div>`
    : '';
  const staleHtml=staleList.length
    ? `<details class="region-stale-box"><summary>${esc(t('regStaleHistoryTitle',{n:staleList.length}))}</summary>
        <ul class="region-stale-list">${staleList.slice().reverse().map(item=>
          `<li>#${esc(item.id)} ${esc(item.name||'')} · ${esc(staleReasonText(item.reason))} · #${esc(item.attempt||1)}</li>`
        ).join('')}</ul>
      </details>`
    : '';

  const listHtml=list.length
    ? list.map(r=>{
        const color=REGION_COLORS[(r.id-1)%REGION_COLORS.length];
        const locked=isLockedObject(r);
        const lowClick=r.clickMask&&r.clickMask.confidence<0.65;
        const aRes=assist?.objects?.find(o=>o.id===r.id);
        const rBadge=reviewStatusBadge(reviewMap[r.id]);
        const tag=rBadge?`<em class="reg-badge ${rBadge.cls}">${t(rBadge.key)}</em>`
          :locked?`<em class="reg-badge reg-badge-lock">${t('regKind_lock')}</em>`
          :(lowClick||aRes?.lowConfidence)?`<em class="reg-badge reg-badge-warn">${t('regLowShort')}</em>`
          :r.clickMask?`<em class="reg-badge reg-badge-ok">${Math.round(r.clickMask.confidence*100)}%</em>`:'';
        return `<button class="reg-item ${obj?.id===r.id?'active':''} ${r.enabled===false?'muted':''}" data-do="reg-select" data-value="${r.id}">
          <i class="reg-dot" style="background:${color}">${r.id}</i>
          <span class="ellipsis">${esc(r.name)}</span>
          ${tag}
          <small>${(r.notes||[]).length}</small>
        </button>`;
      }).join('')
    : `<p class="color-note">${t('regEmptyHint')}</p>`;

  let detailHtml='';
  if(obj){
    const locked=isLockedObject(obj);
    const checkOnly=hasCheckNote(obj)&&!hasAdjustNote(obj)&&!hasPreserveNote(obj)&&!locked;
    const preserved=hasPreserveNote(obj)&&!locked;
    const notesHtml=(obj.notes||[]).map((n,i)=>`<div class="reg-note-box">
      <div class="row">
        <select data-reg-note-type="${i}" aria-label="${esc(t('regNoteType'))} ${i+1}">
          ${REGION_NOTE_TYPES.map(k=>`<option value="${k}" ${n.type===k?'selected':''}>${esc(t('regKind_'+k))}</option>`).join('')}
        </select>
        ${obj.notes.length>1?btn('reg-delNote','×','icon',`data-value="${i}" aria-label="${esc(t('regDelNote'))}"`):''}
      </div>
      <textarea data-reg-note-text="${i}" maxlength="500" rows="2" placeholder="${esc(t('regNotePlaceholder'))}" aria-label="${esc(t('regNoteText'))} ${i+1}">${esc(n.text)}</textarea>
    </div>`).join('');

    const slidersHtml=locked
      ? `<p class="reg-lock-notice">${t('regLockedNotice')}</p>`
      : checkOnly
        ? `<p class="color-note">${t('regCheckOnlyNotice')}</p>`
        : `${preserved?`<p class="reg-preserve-notice">${t('regPreserveNotice')}</p>`:''}
           <div class="tone">
             <span><em>${t('regFeather')}</em><button data-do="reg-resetFeather" title="${t('clickToReset')}">${obj.feather??8}</button></span>
             <input type="range" id="regionFeather" min="0" max="40" step="1" value="${obj.feather??8}" aria-label="${esc(t('regFeather'))}">
           </div>
           ${REGION_LOCAL_SLIDERS.map(k=>{
             const val=obj.params?.[k]??0;
             const [lo,hi]=limits(k);
             return `<div class="tone">
               <span><em>${t('tone_'+k)}</em><button data-do="reg-resetSlider" data-value="${k}" title="${t('clickToReset')}">${fmt(k,val)}</button></span>
               <input type="range" data-reg-tone="${k}" min="${lo}" max="${hi}" step="1" value="${val}" aria-label="${esc(t('tone_'+k))}">
             </div>`;
           }).join('')}
           <div class="row" style="margin-top:6px">${btn('reg-resetParams',t('regResetParams'),'link')}</div>`;

    detailHtml=`<div class="region-detail" id="regionDetail">
      <div class="row reg-name-row">
        <input type="text" id="regionName" maxlength="48" value="${esc(obj.name)}" aria-label="${esc(t('regObjName'))}">
        <label class="reg-enable"><input type="checkbox" id="regionEnabled" ${obj.enabled!==false?'checked':''}>${t('regEnabled')}</label>
        ${btn('reg-delObj',t('regDelObj'),'danger-link')}
      </div>
      <div class="row reg-mask-meta">
        <small>${t('regMaskSummary',{polys:(obj.polygons||[]).length,strokes:(obj.strokes||[]).length})}${obj.clickMask?' · '+t('regClickBadge',{pct:Math.round(obj.clickMask.confidence*100)}):''}</small>
        ${obj.strokes?.length?btn('reg-undoStroke',t('regUndoStroke'),'link'):''}
        ${obj.clickMask?btn('reg-clearClick',t('regClearClick'),'link'):''}
      </div>
      <div id="regionNotes">${notesHtml}</div>
      ${(obj.notes?.length||0)<MAX_NOTES_PER_OBJECT?btn('reg-addNote',t('regAddNote'),'link'):''}
      ${renderObjectReviewCard(activeReview,btn,esc,d.regionPreviewPendingId===obj.id)}
      ${assistCardHtml(activeAssist,btn,esc)}
      ${renderDetailBlockHtml(obj,d,btn,esc)}
      <div class="reg-params-block">${slidersHtml}</div>
    </div>`;
  }

  const ovRep=d.regionDetailResult?.overlapReport;
  const ovBanner=ovRep?.pairs?.length
    ? `<div class="reg-overlap-banner" role="status">${esc(t('regDetOverlapWarn',{n:ovRep.pairs.length,dd:ovRep.pairs.filter(p=>p.doubleDenoiseRisk).length}))}</div>`
    : '';

  return `<div class="region-panel" id="regionPanel">
    <div class="row region-panel-head">
      <strong>${t('regPanelTitle')}</strong>
      <small>${t('regCountSummary',{objs:list.length,notes:noteCount})}</small>
    </div>
    ${unsupportedBanner}
    ${recoveryBar}
    ${draftBar}
    ${summaryBar}
    ${ovBanner}
    <p class="reg-model-hint">${modelStatus.subjectModelInstalled?t('regModelReady'):t('regModelMissingHint')}</p>
    <div class="row region-assist-bar">
      ${btn('reg-assist',t('regAssistBtn'),'wide-half',list.length&&!unsupported?'':'disabled')}
      ${safeCount&&!unsupported?btn('reg-applyAllSafe',t('regApplyAllSafe',{n:safeCount}),'primary wide-half'):''}
      ${btn('reg-save',t('regSaveDraft'),'wide-half',(list.length||f.regions)&&!unsupported?'':'disabled')}
    </div>
    <div class="row region-assist-bar">
      ${btn('reg-saveTemplate',t('regBurstSaveTpl'),'wide-half',list.length&&!unsupported?'':'disabled')}
      ${btn('reg-openBurst',t('regBurstOpenBtn'),'wide-half',unsupported?'disabled':'')}
      ${btn('reg-openHandoff',t('regHandoffBtn'),'wide-half',unsupported?'disabled':'')}
    </div>
    <div class="region-agent-bar">
      <div class="row reg-agent-selects">
        <label><span>${t('assistEditor')}</span><select id="regAgentEditor">${Object.entries(providerOpts).map(([k,v])=>`<option value="${k}" ${regEditor===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>
        <label><span>${t('assistReviewer')}</span><select id="regAgentReviewer">${Object.entries(providerOpts).map(([k,v])=>`<option value="${k}" ${regReviewer===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>
        <label><span>${t('assistRounds')}</span><select id="regAgentRounds">${[1,2,3].map(n=>`<option value="${n}" ${regRounds===n?'selected':''}>${n}</option>`).join('')}</select></label>
      </div>
      <div class="row region-assist-bar">
        ${btn('reg-agentOne',t('regRevRunOne'),'primary wide-half',obj&&!unsupported?'':'disabled')}
        ${btn('reg-agentAll',t('regRevRunAll'),'wide-half',list.length&&!unsupported?'':'disabled')}
      </div>
    </div>
    ${modelStatus.localVisionValid?`<label class="pref-use"><input type="checkbox" id="regUseLocalVision" ${d.regionUseLocalVision?'checked':''}>${t('regUseLocalVision',{model:esc(modelStatus.localVisionModel||'local-vision')})}</label>`:''}
    ${assist?.notice?`<p class="color-note">${esc(assist.notice)}</p>`:''}
    ${staleHtml}
    <div class="region-list" id="regionList">${listHtml}</div>
    ${detailHtml}
  </div>`;
}

let activeDrag=null;

export function paintRegionOverlay(editor){
  const layer=$('#regionLayer');
  const maskCanvas=$('#regionMaskCanvas');
  const after=$('#after');
  if(!layer||!after)return;
  const {d}=editor;
  const w=Math.max(1,after.width||960), h=Math.max(1,after.height||640);
  const z=d.regionMode&&d.regionZoom?(d.regionZoom===2?2:1):0;
  for(const node of [after,$('#before'),maskCanvas,layer]){
    if(!node)continue;
    if(z){
      node.style.width=(w*z)+'px';
      node.style.height=(h*z)+'px';
    }else if(node.style.width||node.style.height){
      node.style.width='';
      node.style.height='';
    }
  }
  const show=Boolean(d.regionMode&&d.regionShow!==false);
  layer.hidden=!show;
  if(maskCanvas)maskCanvas.hidden=!show;
  layer.replaceChildren();
  if(!show)return;
  layer.setAttribute('viewBox',`0 0 ${w} ${h}`);
  if(maskCanvas&&(maskCanvas.width!==w||maskCanvas.height!==h)){
    maskCanvas.width=w; maskCanvas.height=h;
  }

  // Draw click masks & brush strokes onto translucent overlay canvas.
  if(maskCanvas){
    const ctx=maskCanvas.getContext('2d');
    ctx.clearRect(0,0,w,h);
    const list=d.regions||[];
    if(list.some(r=>r.enabled!==false&&(r.clickMask||r.strokes?.length))){
      const imgData=ctx.createImageData(w,h);
      const px=imgData.data;
      for(const r of list){
        if(r.enabled===false||(!r.clickMask&&!r.strokes?.length))continue;
        const [cr,cg,cb]=hexToRgb(REGION_COLORS[(r.id-1)%REGION_COLORS.length]);
        const {left,top,w:bw,h:bh,alpha}=rasterizeRegionMask(r,w,h,{lockMode:isLockedObject(r)});
        const selected=r.id===d.activeRegionId;
        const tintA=selected?0.26:0.15;
        for(let y=0;y<bh;y++){
          const srcRow=y*bw, dstRow=(top+y)*w+left;
          for(let x=0;x<bw;x++){
            const aByte=alpha[srcRow+x];
            if(!aByte)continue;
            const i=(dstRow+x)*4;
            px[i]=cr; px[i+1]=cg; px[i+2]=cb;
            px[i+3]=Math.max(px[i+3],Math.round(aByte*tintA));
          }
        }
      }
      ctx.putImageData(imgData,0,0);
    }
  }

  const ns='http://www.w3.org/2000/svg';
  const svgEl=(tag,attrs,parent=layer)=>{
    const el=document.createElementNS(ns,tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));
    parent.append(el);
    return el;
  };
  const box=containedRect(layer.getBoundingClientRect(),w,h);
  const scaleX=w/Math.max(1,box.width||w);
  const scaleY=h/Math.max(1,box.height||h);

  for(const r of d.regions||[]){
    if(r.enabled===false)continue;
    const color=REGION_COLORS[(r.id-1)%REGION_COLORS.length];
    const sel=r.id===d.activeRegionId;
    const locked=isLockedObject(r);
    for(const poly of r.polygons||[]){
      if(poly.length<3)continue;
      const pts=poly.map(([u,v])=>`${(u*w).toFixed(1)},${(v*h).toFixed(1)}`).join(' L');
      svgEl('path',{
        d:`M${pts} Z`,
        stroke:color,
        fill:r.clickMask?'none':color,
        'fill-opacity':sel?0.16:0.08,
        'stroke-width':sel?2.4:1.6,
        'stroke-dasharray':locked?'6 3':(sel?'none':'5 4'),
        'vector-effect':'non-scaling-stroke',
        'pointer-events':'none'
      });
    }
    // Anchor numbered badge at first polygon vertex, click seed, or first add stroke.
    const anchor=r.polygons?.[0]?.[0] || r.clickMask?.seed || r.strokes?.find(s=>s.op==='add')?.center || [0.5,0.5];
    const ax=clamp(anchor[0]*w,14*scaleX,Math.max(14*scaleX,w-14*scaleX));
    const ay=clamp(anchor[1]*h,14*scaleY,Math.max(14*scaleY,h-14*scaleY));
    const g=svgEl('g',{
      transform:`translate(${ax.toFixed(1)} ${ay.toFixed(1)}) scale(${scaleX.toFixed(3)} ${scaleY.toFixed(3)})`,
      'data-rid':r.id,
      style:'cursor:pointer'
    });
    svgEl('circle',{r:12,fill:color,stroke:sel?'#fff':'#111','stroke-width':1.6},g);
    const txt=svgEl('text',{'font-size':11,y:4,'text-anchor':'middle',fill:'#0e1714','font-weight':700,'pointer-events':'none'},g);
    txt.textContent=String(r.id);
    // Render pinned v2.7 flat (F) and detail (D) sample markers.
    if(r.detail?.flatSample){
      const [fu,fv]=r.detail.flatSample;
      const fg=svgEl('g',{transform:`translate(${(fu*w).toFixed(1)} ${(fv*h).toFixed(1)}) scale(${scaleX.toFixed(3)} ${scaleY.toFixed(3)})`,'pointer-events':'none'});
      svgEl('circle',{r:8,fill:'rgba(56,189,248,.28)',stroke:'#38bdf8','stroke-width':1.6},fg);
      const ft=svgEl('text',{'font-size':9,y:3,'text-anchor':'middle',fill:'#e0f2fe','font-weight':700},fg);
      ft.textContent='F';
    }
    if(r.detail?.detailSample){
      const [du,dv]=r.detail.detailSample;
      const dg=svgEl('g',{transform:`translate(${(du*w).toFixed(1)} ${(dv*h).toFixed(1)}) scale(${scaleX.toFixed(3)} ${scaleY.toFixed(3)})`,'pointer-events':'none'});
      svgEl('circle',{r:8,fill:'rgba(251,191,36,.28)',stroke:'#fbbf24','stroke-width':1.6},dg);
      const dt=svgEl('text',{'font-size':9,y:3,'text-anchor':'middle',fill:'#fef3c7','font-weight':700},dg);
      dt.textContent='D';
    }
  }
  const hot=d.regionShowOverlap&&d.regionDetailResult?.overlapReport?.hotBounds;
  if(hot&&d.regionDetailResult.width&&d.regionDetailResult.height){
    const sx=w/d.regionDetailResult.width, sy=h/d.regionDetailResult.height;
    svgEl('rect',{
      x:(hot.left*sx).toFixed(1),y:(hot.top*sy).toFixed(1),
      width:Math.max(4,hot.w*sx).toFixed(1),height:Math.max(4,hot.h*sy).toFixed(1),
      fill:'rgba(249,115,22,.18)',stroke:'#fb923c','stroke-width':2,'stroke-dasharray':'4 3',
      'vector-effect':'non-scaling-stroke','pointer-events':'none'
    });
  }

  if(activeDrag?.points?.length>=2){
    const pts=activeDrag.points.map(([u,v])=>`${(u*w).toFixed(1)},${(v*h).toFixed(1)}`).join(' L');
    svgEl('path',{
      d:`M${pts} Z`,
      stroke:'#ffffff',
      fill:'#ffffff',
      'fill-opacity':0.15,
      'stroke-width':2,
      'vector-effect':'non-scaling-stroke',
      'pointer-events':'none'
    });
  }
}

function containedRect(rect,imgW,imgH){
  if(!rect.width||!rect.height)return {left:rect.left,top:rect.top,width:imgW||1,height:imgH||1};
  const boxAR=rect.width/rect.height;
  const imgAR=Math.max(1,imgW)/Math.max(1,imgH);
  let width=rect.width, height=rect.height, left=rect.left, top=rect.top;
  if(imgAR>boxAR){
    height=rect.width/imgAR;
    top=rect.top+(rect.height-height)/2;
  }else{
    width=rect.height*imgAR;
    left=rect.left+(rect.width-width)/2;
  }
  return {left,top,width,height};
}

function normPos(e,layer){
  const after=$('#after');
  const w=after?.width||960, h=after?.height||640;
  const rect=containedRect(layer.getBoundingClientRect(),w,h);
  if(!rect.width||!rect.height)return [0.5,0.5];
  return [
    clamp((e.clientX-rect.left)/rect.width,0,1),
    clamp((e.clientY-rect.top)/rect.height,0,1)
  ];
}

function rectPoly([x0,y0],[x1,y1]){
  return [[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
}

function polyArea(pts){
  let sum=0;
  for(let i=0;i<pts.length;i++){
    const [x1,y1]=pts[i], [x2,y2]=pts[(i+1)%pts.length];
    sum+=x1*y2-y1*x2;
  }
  return Math.abs(sum)/2;
}

function ensureRevState(d,f,id){
  if(!d.regionRevState){
    d.regionRevState=createRevisionState({
      projectId:id,
      frameId:f.id,
      baseVersion:d.base,
      baseSha256:d.regionBinding?.baseSha256||'',
      geometry:d.params,
      regions:d.regions||[]
    });
  }
  return d.regionRevState;
}

export async function fetchRegionBinding(id,frameId,baseVersion){
  const res=await fetch('/region-binding?id='+encodeURIComponent(id)+'&f='+encodeURIComponent(frameId)+'&v='+encodeURIComponent(baseVersion),{cache:'no-store'});
  const data=await res.json();
  if(!res.ok)throw Error(data.error||t('reqFailed'));
  return data.binding;
}

function regionEditFingerprint(d){
  return JSON.stringify({
    e:d.regionRevState?.editorEpoch??0,
    g:d.regionRevState?.geometryRev??0,
    l:d.regionRevState?.lockRev??0,
    o:d.regionRevState?.objectState||{},
    r:d.regions||[]
  });
}

function isSameRegionTarget(editorObj,helpers,targetKey,startFrame,startBase,startEpoch){
  if(typeof helpers?.isCurrent==='function')return helpers.isCurrent(targetKey,startFrame,startBase,startEpoch);
  if(!editorObj||editorObj.key!==targetKey||editorObj.f?.id!==startFrame||editorObj.d?.base!==startBase)return false;
  if(startEpoch!=null&&(editorObj.d?.regionRevState?.editorEpoch??0)!==startEpoch)return false;
  return true;
}

function showImportPreflightDialog(incomingMeta,currentBinding,editor,helpers){
  const {d,f,toast,render,btn,esc}=editor;
  const {commitRegions}=helpers;
  const startKey=editor.key, startFrame=f.id, startBase=d.base;
  const startDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f?.regions?.draftRev)?f.regions.draftRev:0);
  const startEpoch=d.regionRevState?.editorEpoch??0;
  const startSha=currentBinding?.baseSha256||'';
  const startRegionsJson=JSON.stringify(d.regions||[]);
  const replacePlan=planRegionImport({currentRegions:d.regions||[],incomingMeta,currentBinding,mode:'replace'});
  const mergePlan=planRegionImport({currentRegions:d.regions||[],incomingMeta,currentBinding,mode:'merge-copy'});
  let dlg=document.querySelector('#regionImportDialog');
  if(!dlg){
    dlg=document.createElement('dialog');
    dlg.id='regionImportDialog';
    document.body.append(dlg);
  }
  let aligned=false;
  const close=()=>{
    if(dlg.open)dlg.close();
    dlg.replaceChildren();
  };
  const drawDialog=()=>{
    dlg.innerHTML=buildImportPreflightHtml(replacePlan,mergePlan,incomingMeta,btn,esc,aligned);
    const chk=dlg.querySelector('#regImportAlignChk');
    if(chk){
      chk.onchange=()=>{
        aligned=Boolean(chk.checked);
        drawDialog();
      };
    }
    dlg.querySelectorAll('[data-import-action]').forEach(b=>{
      b.onclick=()=>{
        const act=b.dataset.importAction;
        if(act==='cancel'){
          close();
          toast(t('regImportCancelled'));
          return;
        }
        // Re-verify state at commit time so background refreshes cannot drop objects silently.
        const curDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f?.regions?.draftRev)?f.regions.draftRev:0);
        const curSha=d.regionBinding?.baseSha256||currentBinding?.baseSha256||'';
        if(d.regionUnsupportedSchema||!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch)||
           curDraftRev!==startDraftRev||curSha!==startSha||JSON.stringify(d.regions||[])!==startRegionsJson){
          close();
          toast(t('regDraftConflict'));
          render();
          return;
        }
        const plan=planRegionImport({
          currentRegions:d.regions||[],
          incomingMeta,
          currentBinding:d.regionBinding||currentBinding,
          mode:act==='merge'?'merge-copy':'replace'
        });
        if(!plan.ok||plan.status==='mismatch'||(plan.status==='unverified'&&!aligned))return;
        if(act==='merge'&&d.regionBindingStatus==='mismatch'){
          close();
          toast(t('regImportMismatchBlock'));
          return;
        }
        close();
        if(act==='replace'){
          d.activeRegionId=plan.previewObjects[0]?.id??null;
          d.regionAssistResult=null;
          d.regionPreviewPendingId=null;
          commitRegions(plan.previewObjects,true,{isReplace:true});
          d.regionBindingStatus=plan.status==='verified'?'verified':'unverified';
          render();
          toast(t('regImported',{n:plan.newCount}));
        }else{
          if(!d.activeRegionId)d.activeRegionId=plan.previewObjects[0]?.id??null;
          d.regionAssistResult=null;
          commitRegions(plan.previewObjects,true,{isReplace:false});
          d.regionBindingStatus=plan.status==='verified'?'verified':'unverified';
          render();
          toast(t('regImportMerged',{n:plan.newCount}));
        }
      };
    });
  };
  dlg.oncancel=e=>{
    e.preventDefault();
    close();
    toast(t('regImportCancelled'));
  };
  drawDialog();
  if(!dlg.open)dlg.showModal();
}

export function mountRegionOverlay(editor,helpers){
  const layer=$('#regionLayer');
  if(!layer)return;
  const {d,f,id,toast,render}=editor;
  const {commitRegions,repaint}=helpers;

  const jsonInput=$('#regionJsonInput');
  if(jsonInput){
    jsonInput.onchange=async e=>{
      const file=e.target.files?.[0];
      e.target.value='';
      if(!file)return;
      if(d.regionUnsupportedSchema)return toast(t('regUnsupportedSchema',{schema:d.regionUnsupportedSchema}));
      const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
      try{
        if(file.size>512*1024)throw Error(t('recipeTooLarge'));
        const incomingMeta=parseRegionNotesWithMeta(JSON.parse(await file.text()));
        if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
        let currentBinding=d.regionBinding;
        if(!currentBinding||currentBinding.projectId!==id||currentBinding.frameId!==startFrame||currentBinding.baseVersion!==startBase){
          currentBinding=await fetchRegionBinding(id,startFrame,startBase);
          if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch)||startBase!==currentBinding.baseVersion)return;
          d.regionBinding=currentBinding;
        }
        showImportPreflightDialog(incomingMeta,currentBinding,editor,helpers);
      }catch(err){
        toast(err.message||t('recipeBadJson'));
      }
    };
  }

  layer.onpointerdown=async e=>{
    if(!d.regionMode||d.regionShow===false||d.regionUnsupportedSchema||e.button!==0)return;
    const badge=e.target.closest?.('[data-rid]');
    if(badge){
      d.activeRegionId=Number(badge.getAttribute('data-rid'));
      render();
      return;
    }
    const tool=d.regionTool||'rect';
    const pt=normPos(e,layer);

    if(tool==='pinFlat'||tool==='pinDetail'){
      const prevRegions=cloneRegions(d.regions);
      const next=cloneRegions(d.regions);
      const target=next.find(r=>r.id===d.activeRegionId);
      if(!target)return toast(t('regPickFirst'));
      const cur=target.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
      const pinned=[Number(pt[0].toFixed(6)),Number(pt[1].toFixed(6))];
      target.detail=normalizeRegionDetail({
        ...cur,
        ...(tool==='pinFlat'?{flatSample:pinned}:{detailSample:pinned})
      });
      d.regionTool='rect';
      commitRegions(next,true,{prevRegions});
      render();
      return;
    }

    if(tool==='click'){
      if(!editor.input)return toast(t('waitBaseLoad'));
      const extend=Boolean(d.regionExtend&&activeObj(d));
      if(!extend&&(d.regions?.length||0)>=MAX_REGION_OBJECTS)return toast(t('regMaxObjects'));
      const startKey=editor.key, startFrame=f.id, startBase=d.base;
      const targetId=extend?d.activeRegionId:null;
      const revState=ensureRevState(d,f,id);
      const startEpoch=revState.editorEpoch;
      const {nextState,snapshot}=nextRequestSnapshot(revState,'segment',targetId);
      d.regionRevState=nextState;
      toast(t('regSegmenting'));
      try{
        const res=await fetch('/region-segment?id='+encodeURIComponent(id),{
          method:'POST',
          headers:{'Content-Type':'application/json','X-Studio':'local'},
          body:JSON.stringify({
            frame:startFrame,
            version:startBase,
            expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
            point:pt,
            tolerance:d.regionTolerance??26,
            useModel:true,
            snapshot
          })
        });
        const data=await res.json();
        if(!res.ok)throw Error(data.error||t('reqFailed'));
        if(!layer.isConnected||!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
        const hashMismatch=Boolean(d.regionBinding?.baseSha256&&data.binding?.baseSha256&&data.binding.baseSha256!==d.regionBinding.baseSha256);
        const check=hashMismatch?{valid:false,reason:'base_changed'}:validateResultSnapshot(snapshot,d.regionRevState,{mode:'segment'});
        if(!check.valid){
          d.regionStaleHistory=appendStaleHistory(d.regionStaleHistory,{
            id:targetId??0,name:t('regToolClick'),reason:check.reason,at:Date.now(),attempt:snapshot.requestSeq
          });
          render();
          return toast(t('regStaleIgnoredToast',{reason:staleReasonText(check.reason)}));
        }
        if(data.binding&&!d.regionBinding)d.regionBinding=data.binding;
        const next=cloneRegions(d.regions);
        if(extend){
          const target=next.find(r=>r.id===d.activeRegionId);
          if(target){
            target.clickMask=data.mask;
            if(!target.polygons?.length&&data.polygon?.length>=3)target.polygons=[data.polygon];
          }
        }else{
          const rid=nextRegionId(next);
          next.push({
            id:rid,
            name:t('regDefaultName',{n:rid}),
            polygons:data.polygon?.length>=3?[data.polygon]:[],
            clickMask:data.mask,
            notes:[{type:'adjust',text:''}],
            params:{},
            feather:8,
            enabled:true
          });
          d.activeRegionId=rid;
        }
        d.regionAssistResult=null;
        commitRegions(next,true);
        render();
        toast(data.lowConfidence
          ? t('regClickLowConf',{pct:Math.round(data.confidence*100),reason:data.reason})
          : t('regClickOk',{pct:Math.round(data.confidence*100),cov:data.coverage}));
      }catch(err){
        toast(err.message);
      }
      return;
    }

    if(tool==='brushAdd'||tool==='brushSub'){
      const op=tool==='brushSub'?'subtract':'add';
      const radius=d.regionBrushRadius??0.05;
      const next=cloneRegions(d.regions);
      let target=next.find(r=>r.id===d.activeRegionId);
      if(!target){
        if(op==='subtract')return toast(t('regPickFirst'));
        if(next.length>=MAX_REGION_OBJECTS)return toast(t('regMaxObjects'));
        const rid=nextRegionId(next);
        target={id:rid,name:t('regDefaultName',{n:rid}),polygons:[],strokes:[],notes:[{type:'adjust',text:''}],params:{},feather:8,enabled:true};
        next.push(target);
        d.activeRegionId=rid;
      }
      if(!Array.isArray(target.strokes))target.strokes=[];
      if(target.strokes.length>=MAX_STROKES_PER_OBJECT)return toast(t('regMaxStrokes'));
      target.strokes.push({center:[Number(pt[0].toFixed(6)),Number(pt[1].toFixed(6))],radius,op});
      d.regionAssistResult=null;
      commitRegions(next,true);
      repaint();
      paintRegionOverlay(editor);
      render();
      return;
    }

    // Rect or lasso drag
    layer.setPointerCapture(e.pointerId);
    activeDrag={id:e.pointerId,tool,start:pt,points:[pt]};
  };

  layer.onpointermove=e=>{
    if(!activeDrag||e.pointerId!==activeDrag.id)return;
    const pt=normPos(e,layer);
    if(activeDrag.tool==='lasso'){
      const prev=activeDrag.points.at(-1);
      if(Math.hypot(pt[0]-prev[0],pt[1]-prev[1])>0.004&&activeDrag.points.length<240){
        activeDrag.points.push(pt);
      }
    }else{
      activeDrag.points=rectPoly(activeDrag.start,pt);
    }
    paintRegionOverlay(editor);
  };

  layer.onpointerup=e=>{
    if(!activeDrag||e.pointerId!==activeDrag.id)return;
    const pts=activeDrag.tool==='lasso'?activeDrag.points:rectPoly(activeDrag.start,normPos(e,layer));
    activeDrag=null;
    if(pts.length<3||polyArea(pts)<0.00025){
      paintRegionOverlay(editor);
      return toast(t('regTooSmall'));
    }
    const cleanPoly=pts.map(([u,v])=>[Number(u.toFixed(6)),Number(v.toFixed(6))]);
    const next=cloneRegions(d.regions);
    const extend=Boolean(d.regionExtend&&next.some(r=>r.id===d.activeRegionId));
    if(extend){
      const target=next.find(r=>r.id===d.activeRegionId);
      if((target.polygons?.length||0)>=12)return toast(t('regMaxPolys'));
      target.polygons.push(cleanPoly);
    }else{
      if(next.length>=MAX_REGION_OBJECTS)return toast(t('regMaxObjects'));
      const rid=nextRegionId(next);
      next.push({
        id:rid,
        name:t('regDefaultName',{n:rid}),
        polygons:[cleanPoly],
        notes:[{type:'adjust',text:''}],
        params:{},
        feather:8,
        enabled:true
      });
      d.activeRegionId=rid;
    }
    d.regionAssistResult=null;
    commitRegions(next,true);
    render();
  };

  layer.onpointercancel=()=>{activeDrag=null;paintRegionOverlay(editor);};
  paintRegionOverlay(editor);
}

export async function handleRegionCommand(op,value,editor,helpers){
  const {d,f,id,toast,render,action,ask}=editor;
  const {commitRegions,repaint}=helpers;

  if(op==='extend'){d.regionExtend=value==='1';render();return;}
  if(op==='tool'){d.regionTool=value;d.regionShow=true;render();return;}
  if(op==='toggleShow'){d.regionShow=d.regionShow===false;render();return;}
  if(op==='toggleOverlap'){d.regionShowOverlap=!d.regionShowOverlap;d.regionShow=true;render();return;}
  if(op==='zoom'){
    d.regionZoom=Number(value)||0;
    render();
    return;
  }
  if((d.regionUnsupportedSchema||f?.regions?.unsupportedSchema)&&!['exportJson','toggleShow','select'].includes(op)){
    return toast(t('regUnsupportedSchema',{schema:d.regionUnsupportedSchema||f?.regions?.schema}));
  }
  if(op==='detailPreset'){
    const preset=Object.hasOwn(DETAIL_PRESETS,value)?DETAIL_PRESETS[value]:null;
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj)return toast(t('regPickFirst'));
    const cur=obj.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
    obj.detail=normalizeRegionDetail(preset?{...cur,...preset}:{...cur,mode:'custom'});
    commitRegions(next,true,{prevRegions});
    render();
    return toast(t('regDetPresetApplied',{mode:t('regDetMode_'+(preset?value:'custom'))}));
  }
  if(op==='vetoDetail'){
    const rid=Number(value)||d.activeRegionId;
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===rid);
    if(!obj)return;
    const cur=obj.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
    obj.detail=normalizeRegionDetail({...cur,...DETAIL_PRESETS.off});
    commitRegions(next,true,{prevRegions});
    render();
    return toast(t('regDetVetoApplied',{name:obj.name}));
  }
  if(op==='clearPins'){
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj?.detail)return;
    obj.detail=normalizeRegionDetail({...obj.detail,flatSample:null,detailSample:null});
    commitRegions(next,true,{prevRegions});
    render();
    return;
  }
  if(op==='resetDetailMix'||op==='resetDetailProtect'){
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj)return;
    const cur=obj.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
    obj.detail=normalizeRegionDetail({
      ...cur,
      mode:'custom',
      ...(op==='resetDetailMix'?{denoiseMix:0}:{textureProtect:60})
    });
    commitRegions(next,true,{prevRegions});
    render();
    return;
  }
  if(op==='analyzeDetail'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
    const reqSeq=(d.regionDetailReqSeq=(d.regionDetailReqSeq||0)+1);
    const sentEngine=d.regionDetailEngine||'auto';
    const sentGenre=d.genre??editor.state.genre??'general';
    const sentRegionsJson=JSON.stringify(d.regions);
    toast(t('regDetAnalyzing'));
    const res=await fetch('/region-detail-analyze?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:startFrame,
        version:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        genre:sentGenre,
        detailEngine:sentEngine,
        objects:d.regions
      })
    });
    const data=await res.json();
    if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    if(d.regionDetailReqSeq!==reqSeq||(d.regionDetailEngine||'auto')!==sentEngine||
       (d.genre??editor.state.genre??'general')!==sentGenre||JSON.stringify(d.regions)!==sentRegionsJson){
      return;
    }
    if(!res.ok)throw Error(data.error||t('reqFailed'));
    if(data.binding?.baseSha256&&d.regionBinding?.baseSha256&&data.binding.baseSha256!==d.regionBinding.baseSha256){
      return;
    }
    d.regionDetailResult=data;
    if(data.overlapReport?.pairs?.length)d.regionShowOverlap=true;
    render();
    return toast(t('regDetAnalyzeDone',{n:data.objects?.length||0,ov:data.overlapReport?.pairs?.length||0}));
  }
  if(op==='select'){d.activeRegionId=Number(value);d.regionShow=true;render();return;}
  if(op==='jumpPending'){
    const pid=Number(value)||pickFirstPendingObjectId(d.regions||[],d.regionReviews||{});
    if(pid==null)return;
    d.activeRegionId=pid;
    d.regionShow=true;
    render();
    document.querySelector('#regionReviewCard')?.scrollIntoView?.({block:'nearest'});
    return;
  }
  if(op==='useLocalRecovery'){
    if(d.regionUnsupportedSchema)return toast(t('regUnsupportedSchema',{schema:d.regionUnsupportedSchema}));
    if(!d.localRecoveryOffer?.objects?.length)return;
    // Require authoritative binding matching current d.base before applying local recovery.
    if(d.regionBindingStatus==='mismatch'||!d.regionBinding||d.regionBinding.baseVersion!==d.base||
       (d.regionServerBinding&&d.regionServerBinding.baseVersion!==d.base)){
      return toast(d.regionBindingStatus==='mismatch'?t('regImportMismatchBlock'):t('regBindingPending'));
    }
    const rec=resolveDraftRecovery({serverDraft:f.regions,localDraft:d.localRecoveryOffer,currentBinding:d.regionBinding});
    if(!rec.canOfferLocalRecovery){
      d.localRecoveryOffer=null;
      helpers.clearLocalRecovery?.();
      render();
      return toast(t('regImportMismatchBlock'));
    }
    const recovered=cloneRegions(d.localRecoveryOffer.objects);
    d.localRecoveryOffer=null;
    helpers.clearLocalRecovery?.();
    d.activeRegionId=recovered[0]?.id??null;
    commitRegions(recovered,true,{isReplace:true});
    repaint();
    render();
    return toast(t('regLocalRecoveryApplied'));
  }
  if(op==='dropLocalRecovery'){
    d.localRecoveryOffer=null;
    helpers.clearLocalRecovery?.();
    render();
    return;
  }
  if(op==='importJson'){return $('#regionJsonInput')?.click();}
  if(op==='exportJson'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    let dims=d.regionBinding?.canvas?[d.regionBinding.canvas.width,d.regionBinding.canvas.height]:[0,0];
    if(!dims[0]&&f?.versions?.[d.base]){
      try{
        const b=await fetchRegionBinding(id,f.id,d.base);
        d.regionBinding=b;
        dims=[b.canvas.width,b.canvas.height];
      }catch{
        // Omit dimensions rather than exporting downscaled preview dims that falsely trigger canvas_mismatch.
        dims=[0,0];
      }
    }
    const json=JSON.stringify(exportRegionNotes(d.regions,dims),null,2);
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    a.download='ShibaRAW-region-notes.json';
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    return;
  }
  if(op==='saveTemplate'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    if(d.regionBindingStatus==='mismatch')return toast(t('regImportMismatchBlock'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
    const rawName=await ask(t('regBurstTplNamePrompt'),t('regBurstTplDefaultName'),48);
    if(!rawName||!rawName.trim())return;
    if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    const res=await fetch('/region-burst-template?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:Number(startFrame),
        version:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        name:rawName.trim(),
        genre:d.genre??editor.state?.genre??'general',
        includeNoteText:false,
        objects:d.regions
      })
    });
    let data=null;
    try{data=await res.json();}catch{}
    if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    if(!res.ok)throw Error(data?.error||t('reqFailed'));
    await editor.refreshState?.();
    return toast(t('regBurstTplSaved',{name:data?.template?.name||rawName.trim(),n:data?.template?.objects?.length||0}));
  }
  if(op==='openBurst'){
    return openBurstDialog({
      id,f,d,state:editor.state,getState:editor.getState,toast,render,
      jumpToFrame:editor.jumpToFrame,
      refreshState:editor.refreshState
    });
  }
  if(op==='openHandoff'){
    return openHandoffDialog({
      id,f,d,state:editor.state,toast,
      psEnabled:Boolean(editor.state?.photoshop)
    });
  }
  if(op==='save'){
    if(d.regionBindingStatus==='mismatch')return toast(t('regImportMismatchBlock'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
    const sentRegions=cloneRegions(d.regions||[]);
    const sentFingerprint=regionEditFingerprint(d);
    const expectedDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0);
    d.inFlightRegionAction={expectedRev:expectedDraftRev,op:'save'};
    try{
      const res=await action('saveRegions',{
        frame:Number(startFrame),
        baseVersion:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        expectedDraftRev,
        objects:sentRegions
      });
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      if(res?.regions){
        d.regionDraftRev=res.regions.draftRev;
        if(res.regions.binding&&res.regions.binding.baseVersion===d.base){
          d.regionBinding=res.regions.binding;
          d.regionServerBinding=res.regions.binding;
          d.regionBindingStatus='verified';
        }else if(res.regions.binding){
          d.regionServerBinding=res.regions.binding;
          d.regionBindingStatus='mismatch';
        }
      }
      // Only mark clean if nothing changed while save was in flight.
      d.regionsDirty=regionEditFingerprint(d)!==sentFingerprint;
      if(!d.regionsDirty)d.localRecoveryOffer=null;
      helpers.persistDraft?.();
      render();
      return toast(t(d.regionsDirty?'regDraftUnsaved':'regSaved'));
    }catch(err){
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      d.regionsDirty=true;
      render();
      return toast(String(err?.message||'').includes('DRAFT_REV_CONFLICT')?t('regDraftConflict'):(err?.message||t('regDraftSaveFailed')));
    }finally{
      d.inFlightRegionAction=null;
    }
  }
  if(op==='restorePrev'){
    if(d.regionBindingStatus==='mismatch')return toast(t('regImportMismatchBlock'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
    const prevRegs=cloneRegions(d.regions||[]);
    const expectedDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0);
    d.inFlightRegionAction={expectedRev:expectedDraftRev,op:'restore'};
    try{
      const res=await action('restoreRegions',{frame:Number(startFrame),expectedDraftRev});
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      if(res?.regions){
        const next=cloneRegions(res.regions.objects||[]);
        d.regionDraftRev=res.regions.draftRev;
        const rBind=res.regions.binding||null;
        if(rBind&&rBind.baseVersion===d.base){
          d.regionBinding=rBind;
          d.regionServerBinding=rBind;
          d.regionBindingStatus='verified';
        }else if(rBind){
          d.regionServerBinding=rBind;
          d.regionBindingStatus='mismatch';
        }else{
          d.regionServerBinding=null;
          d.regionBindingStatus=next.length?'unverified':d.regionBindingStatus;
        }
        d.activeRegionId=next[0]?.id??null;
        commitRegions(next,true,{isReplace:true,prevRegions:prevRegs});
        d.regionsDirty=false;
        d.localRecoveryOffer=null;
        helpers.persistDraft?.();
        repaint();
        render();
        return toast(t('regDraftRestored'));
      }
    }catch(err){
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      return toast(String(err?.message||'').includes('DRAFT_REV_CONFLICT')?t('regDraftConflict'):err.message);
    }finally{
      d.inFlightRegionAction=null;
    }
    return;
  }
  if(op==='clearAll'){
    if(d.regionBindingStatus==='mismatch')return toast(t('regImportMismatchBlock'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base, startEpoch=d.regionRevState?.editorEpoch??0;
    const prevRegs=cloneRegions(d.regions||[]);
    if(!await ask(t('regClearConfirm')))return;
    if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    const expectedDraftRev=Number.isInteger(d.regionDraftRev)?d.regionDraftRev:(Number.isInteger(f.regions?.draftRev)?f.regions.draftRev:0);
    d.inFlightRegionAction={expectedRev:expectedDraftRev,op:'clear'};
    try{
      const res=await action('clearRegions',{
        frame:Number(startFrame),
        baseVersion:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        expectedDraftRev
      });
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      if(res?.regions)d.regionDraftRev=res.regions.draftRev;
      d.activeRegionId=null;
      d.regionAssistResult=null;
      d.regionDetailResult=null;
      d.regionPreviewPendingId=null;
      commitRegions([],true,{isReplace:true,prevRegions:prevRegs});
      d.regionsDirty=false;
      helpers.persistDraft?.();
      render();
      return toast(t('regCleared'));
    }catch(err){
      if(!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
      return toast(String(err?.message||'').includes('DRAFT_REV_CONFLICT')?t('regDraftConflict'):err.message);
    }finally{
      d.inFlightRegionAction=null;
    }
  }
  if(op==='delObj'){
    const next=cloneRegions(d.regions).filter(r=>r.id!==d.activeRegionId);
    d.activeRegionId=next.at(-1)?.id??null;
    d.regionAssistResult=null;
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='addNote'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj||(obj.notes?.length||0)>=MAX_NOTES_PER_OBJECT)return;
    obj.notes.push({type:'adjust',text:''});
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='delNote'){
    const idx=Number(value);
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj||obj.notes.length<=1)return;
    obj.notes.splice(idx,1);
    d.regionAssistResult=null;
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='undoStroke'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj?.strokes?.length)return;
    obj.strokes.pop();
    if(!obj.strokes.length)delete obj.strokes;
    if(!obj.polygons?.length&&!obj.clickMask&&!obj.strokes?.some(s=>s.op==='add')){
      return toast(t('regCannotEmptyMask'));
    }
    d.regionAssistResult=null;
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='clearClick'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj?.clickMask)return;
    if(!obj.polygons?.length&&!obj.strokes?.some(s=>s.op==='add'))return toast(t('regCannotEmptyMask'));
    delete obj.clickMask;
    d.regionAssistResult=null;
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='resetFeather'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj)return;
    obj.feather=8;
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='resetSlider'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj)return;
    delete obj.params[value];
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='resetParams'){
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===d.activeRegionId);
    if(!obj)return;
    obj.params={};
    commitRegions(next,true);
    render();
    return;
  }
  if(op==='assist'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    const startKey=editor.key, startFrame=f.id, startBase=d.base;
    const revState=ensureRevState(d,f,id);
    const startEpoch=revState.editorEpoch;
    const req=nextRequestSnapshot(revState,'assist',null);
    d.regionRevState=req.nextState;
    const snapById={};
    for(const o of d.regions){
      const per=nextRequestSnapshot(d.regionRevState,'assist',o.id);
      d.regionRevState=per.nextState;
      snapById[o.id]=per.snapshot;
    }
    toast(t('regAssisting'));
    const res=await fetch('/region-assist?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:startFrame,
        version:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        genre:d.genre??editor.state.genre??'general',
        mode:d.regionUseLocalVision?'local-vision':'local',
        snapshot:req.snapshot,
        objects:d.regions
      })
    });
    const data=await res.json();
    if(!res.ok)throw Error(data.error||t('reqFailed'));
    if(!$('#regionPanel')?.isConnected||!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    const hashMismatch=Boolean(d.regionBinding?.baseSha256&&data.binding?.baseSha256&&data.binding.baseSha256!==d.regionBinding.baseSha256);
    const wholeCheck=hashMismatch?{valid:false,reason:'base_changed'}:validateResultSnapshot(req.snapshot,d.regionRevState,{mode:'assist'});
    if(!wholeCheck.valid){
      d.regionStaleHistory=appendStaleHistory(d.regionStaleHistory,{
        id:0,name:t('regAssistResult'),reason:wholeCheck.reason,at:Date.now(),attempt:req.snapshot.requestSeq
      });
      render();
      return toast(t('regStaleIgnoredToast',{reason:staleReasonText(wholeCheck.reason)}));
    }
    if(data.binding&&!d.regionBinding)d.regionBinding=data.binding;
    d.regionAssistResult={...data,snapshots:snapById};
    render();
    const s=data.summary||{};
    return toast(t('regAssistDone',{ok:s.autoApplicable||0,review:s.needsReview||0,locked:s.locked||0}));
  }
  if(op==='agentOne'||op==='agentAll'||op==='redoRev'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    const targetId=op==='agentAll'?null:(op==='redoRev'?Number(value):activeObj(d)?.id??null);
    if(op!=='agentAll'&&!targetId)return toast(t('regPickFirst'));
    const regEditor=d.regionAgentEditor||'local';
    const regReviewer=d.regionAgentReviewer||'local';
    const regRounds=d.regionAgentRounds||2;
    const needsConsent=regEditor!=='local'||regReviewer!=='local';
    if(needsConsent&&!await ask(t('regRevConsentPrompt',{editor:regEditor,reviewer:regReviewer})))return;

    const prevRev=targetId?(d.regionReviews?.[targetId]||null):null;
    const targetObj=targetId?(d.regions||[]).find(r=>r.id===targetId):null;
    const attempt=op==='redoRev'?((prevRev?.attempt||1)+1):1;
    const beforeParamsById={};
    // Only reuse previous beforeParams when the review is still active (pending, or unedited accepted).
    // Redoing a rejected/stale/failed review must always start fresh from the object's current parameters.
    const sameAcceptedRev=prevRev?.status==='accepted'&&prevRev.acceptedParamsRev!=null&&
      prevRev.acceptedParamsRev===d.regionRevState?.objectState?.[targetId]?.paramsRev;
    if(op==='redoRev'&&targetId&&targetObj&&prevRev&&prevRev.beforeParams&&
       (prevRev.status==='pending'||sameAcceptedRev)){
      beforeParamsById[targetId]=prevRev.beforeParams;
    }
    const startKey=editor.key, startFrame=f.id, startBase=d.base;
    let revState=ensureRevState(d,f,id);
    const startEpoch=revState.editorEpoch;
    const targets=targetId!=null?d.regions.filter(o=>o.id===targetId):d.regions.filter(o=>o.enabled!==false);
    const snapById={};
    for(const o of targets){
      const per=nextRequestSnapshot(revState,'review',o.id);
      revState=per.nextState;
      snapById[o.id]=per.snapshot;
    }
    d.regionRevState=revState;
    toast(t('regRevRunning'));
    const res=await fetch('/region-grade-agent?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:startFrame,
        version:startBase,
        expectedBaseSha256:d.regionBinding?.baseSha256||undefined,
        objectId:targetId,
        editor:regEditor,
        reviewer:regReviewer,
        rounds:regRounds,
        genre:d.genre??editor.state.genre??'general',
        lang:getLang(),
        consent:needsConsent?true:undefined,
        attempt,
        beforeParamsById,
        objects:d.regions
      })
    });
    const data=await res.json();
    if(!res.ok)throw Error(data.error||t('reqFailed'));
    if(!$('#regionPanel')?.isConnected||!isSameRegionTarget(editor,helpers,startKey,startFrame,startBase,startEpoch))return;
    const hashMismatch=Boolean(d.regionBinding?.baseSha256&&data.binding?.baseSha256&&data.binding.baseSha256!==d.regionBinding.baseSha256);
    if(data.binding&&!d.regionBinding)d.regionBinding=data.binding;
    const freshResults=[];
    const freshSnaps={};
    let staleCount=0;
    let lastStaleReason='';
    for(const item of data.results||[]){
      const snap=snapById[item.id];
      const check=hashMismatch
        ? {valid:false,reason:'base_changed'}
        : (!snap||!d.regionRevState?{valid:false,reason:'editor_changed'}:validateResultSnapshot(snap,d.regionRevState,{mode:'review'}));
      if(!check.valid){
        staleCount++;
        lastStaleReason=check.reason;
        const q=quarantineStaleReview(d.regionReviews||{},d.regionStaleHistory||[],{...item,engine:data.engine,snapshot:snap},check.reason);
        d.regionReviews=q.reviewMap;
        d.regionStaleHistory=q.staleHistory;
      }else{
        freshResults.push(item);
        freshSnaps[item.id]=snap;
      }
    }
    if(freshResults.length){
      d.regionReviews=mergeRegionReviews(d.regionReviews,freshResults,data.engine,freshSnaps);
      // Only let fresh results affect the active preview state.
      if(targetId&&freshResults.some(r=>r.id===targetId)&&d.regionReviews?.[targetId]?.status==='pending'){
        d.regionPreviewPendingId=targetId;
      }
    }
    if(d.regionPreviewPendingId&&d.regionReviews?.[d.regionPreviewPendingId]?.status!=='pending'){
      d.regionPreviewPendingId=null;
    }
    repaint();
    render();
    if(staleCount&&!freshResults.length){
      return toast(t('regStaleIgnoredToast',{reason:staleReasonText(lastStaleReason)}));
    }
    const s=data.summary||{};
    return toast(t('regRevDone',{ok:s.proposed||0,rej:s.rejected||0,fail:s.failed||0}));
  }
  if(op==='acceptRev'){
    const rid=Number(value);
    const out=acceptObjectReview(d.regions,d.regionReviews,rid,d.regionRevState||null);
    if(!out.changed){
      const status=d.regionReviews?.[rid]?.status;
      return toast(status==='stale'?t('regStaleBlocked'):t('regLowConfBlocked'));
    }
    d.regionReviews=out.reviewMap;
    if(d.regionPreviewPendingId===rid)d.regionPreviewPendingId=null;
    commitRegions(out.regions,true);
    if(d.regionRevState)d.regionReviews=recordAcceptedParamsRev(d.regionReviews,rid,d.regionRevState);
    repaint();
    render();
    return toast(t('regRevAcceptedToast',{name:out.object?.name||''}));
  }
  if(op==='rejectRev'){
    const rid=Number(value);
    const wasAccepted=d.regionReviews?.[rid]?.status==='accepted';
    const out=rejectObjectReview(d.regions,d.regionReviews,rid,d.regionRevState||null);
    if(!out.changed){
      if(out.staleReason){
        if(d.regionReviews?.[rid]?.status==='accepted')return toast(t('regRevertBlockedEdited'));
        return toast(t('regStaleBlocked'));
      }
      return;
    }
    d.regionReviews=out.reviewMap;
    if(d.regionPreviewPendingId===rid)d.regionPreviewPendingId=null;
    if(wasAccepted)commitRegions(out.regions,true);
    repaint();
    render();
    return toast(t(wasAccepted?'regRevRevertedToast':'regRevRejectedToast',{name:out.object?.name||''}));
  }
  if(op==='previewRev'){
    const rid=Number(value);
    const rev=d.regionReviews?.[rid];
    if(!rev||rev.status!=='pending')return toast(t('regStaleBlocked'));
    if(rev.snapshot&&d.regionRevState){
      const check=validateResultSnapshot(rev.snapshot,d.regionRevState,{mode:'review'});
      if(!check.valid){
        const m=markReviewsStale(d.regionReviews,d.regionStaleHistory,d.regionRevState,{onlyIds:[rid]});
        d.regionReviews=m.reviewMap;
        d.regionStaleHistory=m.staleHistory;
        d.regionPreviewPendingId=null;
        render();
        return toast(t('regStaleBlocked'));
      }
    }
    d.regionPreviewPendingId=d.regionPreviewPendingId===rid?null:rid;
    repaint();
    render();
    return;
  }
  if(op==='applyAssist'||op==='applyAssistForce'){
    const rid=Number(value);
    const item=d.regionAssistResult?.objects?.find(o=>o.id===rid);
    if(!item||item.action==='lock'||item.conflict)return toast(t('regLowConfBlocked'));
    if(op==='applyAssist'&&!item.autoApply)return toast(t('regLowConfBlocked'));
    const snap=d.regionAssistResult?.snapshots?.[rid];
    if(d.regionRevState){
      const check=snap?validateResultSnapshot(snap,d.regionRevState,{mode:'assist'}):{valid:false,reason:'editor_changed'};
      if(!check.valid)return toast(t('regStaleIgnoredToast',{reason:staleReasonText(check.reason)}));
    }
    const next=cloneRegions(d.regions);
    const obj=next.find(r=>r.id===rid);
    if(!obj)return;
    obj.params=sparseLocalParams(item.suggestedParams||{});
    commitRegions(next,true);
    repaint();
    render();
    return toast(t('regAppliedOne',{name:obj.name}));
  }
  if(op==='applyAllSafe'){
    const items=(d.regionAssistResult?.objects||[]).filter(o=>o.autoApply&&!o.lowConfidence&&!o.conflict&&o.action==='apply');
    if(!items.length)return toast(t('regNoSafeApply'));
    const next=cloneRegions(d.regions);
    let applied=0;
    for(const item of items){
      const snap=d.regionAssistResult?.snapshots?.[item.id];
      if(d.regionRevState&&(!snap||!validateResultSnapshot(snap,d.regionRevState,{mode:'assist'}).valid))continue;
      const obj=next.find(r=>r.id===item.id);
      if(!obj||isLockedObject(obj))continue;
      obj.params=sparseLocalParams(item.suggestedParams||{});
      applied++;
    }
    if(!applied)return toast(t('regNoSafeApply'));
    commitRegions(next,true);
    repaint();
    render();
    return toast(t('regAppliedSafe',{n:applied}));
  }
}

export function handleRegionInput(el,editor,helpers){
  const {d,render}=editor;
  const {commitRegions,repaint,recordUndoOnce}=helpers;
  if(el.id==='regionTol'){
    d.regionTolerance=Number(el.value);
    const out=$('#regTolVal'); if(out)out.textContent=String(d.regionTolerance);
    return true;
  }
  if(el.id==='regionBrush'){
    d.regionBrushRadius=Number(el.value)/100;
    const out=$('#regBrushVal'); if(out)out.textContent=el.value+'%';
    return true;
  }
  if(el.id==='regUseLocalVision'){
    d.regionUseLocalVision=Boolean(el.checked);
    return true;
  }
  if(el.id==='regAgentEditor'){d.regionAgentEditor=el.value;return true;}
  if(el.id==='regAgentReviewer'){d.regionAgentReviewer=el.value;return true;}
  if(el.id==='regAgentRounds'){d.regionAgentRounds=Number(el.value);return true;}
  if(el.id==='regDetailEngine'){
    d.regionDetailEngine=el.value;
    d.regionDetailResult=null;
    helpers.persistDraft?.();
    repaint();
    render();
    return true;
  }
  if(d.regionUnsupportedSchema)return Boolean(el.id?.startsWith('region')||el.id?.startsWith('regDetail')||el.dataset?.regTone||el.dataset?.regNoteType!==undefined||el.dataset?.regNoteText!==undefined);
  const obj=activeObj(d);
  if(!obj)return false;

  if(el.id==='regDetailMix'||el.id==='regDetailProtect'||el.id==='regDetailEdgeLift'||el.id==='regDetailOverlapPolicy'||el.id==='regDetailOrder'){
    const prevRegions=cloneRegions(d.regions);
    const cur=obj.detail||normalizeRegionDetail(DETAIL_PRESETS.off);
    const patch=el.id==='regDetailMix'?{mode:'custom',denoiseMix:Number(el.value)}
      :el.id==='regDetailProtect'?{mode:'custom',textureProtect:Number(el.value)}
      :el.id==='regDetailEdgeLift'?{mode:'custom',edgeLift:Number(el.value)}
      :el.id==='regDetailOverlapPolicy'?{overlapPolicy:el.value}
      :{overlapOrder:Math.max(0,Math.min(9999,Math.round(Number(el.value)||0)))};
    recordUndoOnce(el);
    obj.detail=normalizeRegionDetail({...cur,...patch});
    d.regionDetailResult=null;
    const outBtn=el.previousElementSibling?.querySelector?.('button');
    if(outBtn&&(el.id==='regDetailMix'||el.id==='regDetailProtect'))outBtn.textContent=el.value+'%';
    if(el.id==='regDetailMix'||el.id==='regDetailProtect'||el.id==='regDetailEdgeLift'){
      document.querySelectorAll?.('.reg-detail-seg [data-do="reg-detailPreset"]').forEach(b=>{
        b.classList?.toggle?.('active',b.dataset?.value==='custom');
      });
    }
    commitRegions(d.regions,false,{prevRegions});
    repaint();
    if(el.id==='regDetailOverlapPolicy'||el.id==='regDetailOrder')render();
    return true;
  }

  if(el.id==='regionName'){
    recordUndoOnce(el);
    const prevRegions=cloneRegions(d.regions);
    obj.name=el.value.slice(0,48);
    commitRegions(d.regions,false,{prevRegions});
    const itemBtn=document.querySelector(`.reg-item[data-value="${obj.id}"] span`);
    if(itemBtn)itemBtn.textContent=obj.name||t('regDefaultName',{n:obj.id});
    return true;
  }
  if(el.id==='regionEnabled'){
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const target=next.find(r=>r.id===obj.id);
    if(target)target.enabled=Boolean(el.checked);
    commitRegions(next,true,{prevRegions});
    repaint();
    render();
    return true;
  }
  if(el.id==='regionFeather'){
    recordUndoOnce(el);
    const prevRegions=cloneRegions(d.regions);
    obj.feather=Number(el.value);
    const btn=el.previousElementSibling?.querySelector('button');
    if(btn)btn.textContent=String(obj.feather);
    commitRegions(d.regions,false,{prevRegions});
    repaint();
    return true;
  }
  if(el.dataset.regTone){
    const k=el.dataset.regTone;
    recordUndoOnce(el);
    const prevRegions=cloneRegions(d.regions);
    const val=Number(el.value);
    if(!obj.params)obj.params={};
    if(val)obj.params[k]=val;
    else delete obj.params[k];
    const btn=el.previousElementSibling?.querySelector('button');
    if(btn)btn.textContent=fmt(k,val);
    commitRegions(d.regions,false,{prevRegions});
    repaint();
    return true;
  }
  if(el.dataset.regNoteType!==undefined){
    const idx=Number(el.dataset.regNoteType);
    const prevRegions=cloneRegions(d.regions);
    const next=cloneRegions(d.regions);
    const target=next.find(r=>r.id===obj.id);
    if(target?.notes?.[idx])target.notes[idx].type=el.value;
    d.regionAssistResult=null;
    commitRegions(next,true,{prevRegions});
    repaint();
    render();
    return true;
  }
  if(el.dataset.regNoteText!==undefined){
    const idx=Number(el.dataset.regNoteText);
    recordUndoOnce(el);
    const prevRegions=cloneRegions(d.regions);
    if(obj.notes?.[idx])obj.notes[idx].text=el.value.slice(0,500);
    commitRegions(d.regions,false,{prevRegions});
    return true;
  }
  return false;
}

document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&activeDrag){
    activeDrag=null;
    const layer=$('#regionLayer');
    if(layer)layer.dispatchEvent(new CustomEvent('region-escape'));
  }
});
