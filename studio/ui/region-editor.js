// Interactive Multi-Object Region Editor UI for Color Studio (v2.4 Beta + v2.5).
// Supports multi-polygon rect/lasso/extend, multi-note constraints (adjust/preserve/lock/check),
// explicit per-object local tone controls, JSON import/export, v2.5 click-to-select segmentation,
// brush +/- mask refinement, and local model note assistance with strict low-confidence gating.
import { limits } from './color.js';
import { formatControl as fmt } from './assistant.js';
import { t, getLang } from './i18n.js';
import {
  REGION_NOTE_TYPES, MAX_REGION_OBJECTS, MAX_NOTES_PER_OBJECT, MAX_STROKES_PER_OBJECT,
  isLockedObject, hasPreserveNote, hasCheckNote, hasAdjustNote,
  exportRegionNotes, parseRegionNotes, rasterizeRegionMask, sparseLocalParams
} from './regions.js';
import {
  mergeRegionReviews, acceptObjectReview, rejectObjectReview,
  renderObjectReviewCard, reviewStatusBadge
} from './region-review.js';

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

export function regionToolbarHtml(d,btn){
  const tool=d.regionTool||'rect';
  const extend=Boolean(d.regionExtend&&activeObj(d));
  const show=d.regionShow!==false;
  const tol=d.regionTolerance??26;
  const brushPct=Math.round((d.regionBrushRadius??0.05)*100);
  const b=(op,label,cls='',val='')=>btn('reg-'+op,label,cls,`data-value="${val}"`);
  return `<div class="region-toolbar" role="toolbar" aria-label="${t('regToolsLabel')}">
    <div class="region-tool-row">
      ${b('extend',t('regNewObj'),!extend?'active':'','0')}
      ${b('extend',t('regExtendObj'),extend?'active':'','1')}
      <span class="reg-sep"></span>
      ${b('tool',t('regToolRect'),tool==='rect'?'active':'','rect')}
      ${b('tool',t('regToolLasso'),tool==='lasso'?'active':'','lasso')}
      ${b('tool',t('regToolClick'),tool==='click'?'active':'','click')}
      ${b('tool',t('regToolBrushAdd'),tool==='brushAdd'?'active':'','brushAdd')}
      ${b('tool',t('regToolBrushSub'),tool==='brushSub'?'active':'','brushSub')}
      <span class="reg-sep"></span>
      ${b('toggleShow',show?t('regHideOverlay'):t('regShowOverlay'))}
      ${b('importJson',t('regImportJson'))}
      <input type="file" id="regionJsonInput" accept=".json,application/json" hidden>
      ${b('exportJson',t('regExportJson'))}
      ${d.regions?.length?b('clearAll',t('regClearAll'),'danger-link'):''}
    </div>
    ${tool==='click'?`<div class="region-sub-row"><label>${t('regTolerance')} <b id="regTolVal">${tol}</b><input type="range" id="regionTol" min="8" max="65" step="1" value="${tol}"></label><small>${t('regClickHint')}</small></div>`:''}
    ${(tool==='brushAdd'||tool==='brushSub')?`<div class="region-sub-row"><label>${t('regBrushSize')} <b id="regBrushVal">${brushPct}%</b><input type="range" id="regionBrush" min="1" max="25" step="1" value="${brushPct}"></label><small>${t('regBrushHint')}</small></div>`:''}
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
  const providerOpts={
    local:t('assistLocal'),
    codex:'Codex · '+t('assistVision'),
    agyVision:'Antigravity · '+t('assistVision'),
    agy:'Antigravity · '+t('assistStats')
  };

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
      <div class="reg-params-block">${slidersHtml}</div>
    </div>`;
  }

  return `<div class="region-panel" id="regionPanel">
    <div class="row region-panel-head">
      <strong>${t('regPanelTitle')}</strong>
      <small>${t('regCountSummary',{objs:list.length,notes:noteCount})}</small>
    </div>
    <p class="reg-model-hint">${modelStatus.subjectModelInstalled?t('regModelReady'):t('regModelMissingHint')}</p>
    <div class="row region-assist-bar">
      ${btn('reg-assist',t('regAssistBtn'),'wide-half',list.length?'':'disabled')}
      ${safeCount?btn('reg-applyAllSafe',t('regApplyAllSafe',{n:safeCount}),'primary wide-half'):''}
      ${btn('reg-save',t('regSaveDraft'),'wide-half',list.length||f.regions?'':'disabled')}
    </div>
    <div class="region-agent-bar">
      <div class="row reg-agent-selects">
        <label><span>${t('assistEditor')}</span><select id="regAgentEditor">${Object.entries(providerOpts).map(([k,v])=>`<option value="${k}" ${regEditor===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>
        <label><span>${t('assistReviewer')}</span><select id="regAgentReviewer">${Object.entries(providerOpts).map(([k,v])=>`<option value="${k}" ${regReviewer===k?'selected':''}>${esc(v)}</option>`).join('')}</select></label>
        <label><span>${t('assistRounds')}</span><select id="regAgentRounds">${[1,2,3].map(n=>`<option value="${n}" ${regRounds===n?'selected':''}>${n}</option>`).join('')}</select></label>
      </div>
      <div class="row region-assist-bar">
        ${btn('reg-agentOne',t('regRevRunOne'),'primary wide-half',obj?'':'disabled')}
        ${btn('reg-agentAll',t('regRevRunAll'),'wide-half',list.length?'':'disabled')}
      </div>
    </div>
    ${modelStatus.localVisionValid?`<label class="pref-use"><input type="checkbox" id="regUseLocalVision" ${d.regionUseLocalVision?'checked':''}>${t('regUseLocalVision',{model:esc(modelStatus.localVisionModel||'local-vision')})}</label>`:''}
    ${assist?.notice?`<p class="color-note">${esc(assist.notice)}</p>`:''}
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
  const show=Boolean(d.regionMode&&d.regionShow!==false);
  layer.hidden=!show;
  if(maskCanvas)maskCanvas.hidden=!show;
  layer.replaceChildren();
  if(!show)return;

  const w=Math.max(1,after.width||960), h=Math.max(1,after.height||640);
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
      try{
        if(file.size>512*1024)throw Error(t('recipeTooLarge'));
        const parsed=parseRegionNotes(JSON.parse(await file.text()));
        d.activeRegionId=parsed[0]?.id??null;
        d.regionAssistResult=null;
        commitRegions(parsed,true);
        render();
        toast(t('regImported',{n:parsed.length}));
      }catch(err){
        toast(err.message||t('recipeBadJson'));
      }
    };
  }

  layer.onpointerdown=async e=>{
    if(!d.regionMode||d.regionShow===false||e.button!==0)return;
    const badge=e.target.closest?.('[data-rid]');
    if(badge){
      d.activeRegionId=Number(badge.getAttribute('data-rid'));
      render();
      return;
    }
    const tool=d.regionTool||'rect';
    const pt=normPos(e,layer);

    if(tool==='click'){
      if(!editor.input)return toast(t('waitBaseLoad'));
      const extend=Boolean(d.regionExtend&&activeObj(d));
      if(!extend&&(d.regions?.length||0)>=MAX_REGION_OBJECTS)return toast(t('regMaxObjects'));
      const startFrame=f.id, startBase=d.base;
      toast(t('regSegmenting'));
      try{
        const res=await fetch('/region-segment?id='+encodeURIComponent(id),{
          method:'POST',
          headers:{'Content-Type':'application/json','X-Studio':'local'},
          body:JSON.stringify({
            frame:startFrame,
            version:startBase,
            point:pt,
            tolerance:d.regionTolerance??26,
            useModel:true
          })
        });
        const data=await res.json();
        if(!res.ok)throw Error(data.error||t('reqFailed'));
        if(!layer.isConnected||editor.f?.id!==startFrame||d.base!==startBase)return;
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
  if(op==='select'){d.activeRegionId=Number(value);d.regionShow=true;render();return;}
  if(op==='importJson'){return $('#regionJsonInput')?.click();}
  if(op==='exportJson'){
    if(!d.regions?.length)return toast(t('regEmptyExport'));
    const dims=editor.input?[editor.input.width,editor.input.height]:[0,0];
    const json=JSON.stringify(exportRegionNotes(d.regions,dims),null,2);
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    a.download='ShibaRAW-region-notes.json';
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    return;
  }
  if(op==='save'){
    await action('saveRegions',{frame:f.id,objects:d.regions||[]});
    return toast(t('regSaved'));
  }
  if(op==='clearAll'){
    if(!await ask(t('regClearConfirm')))return;
    d.activeRegionId=null;
    d.regionAssistResult=null;
    commitRegions([],true);
    await action('clearRegions',{frame:f.id});
    render();
    return toast(t('regCleared'));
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
    const startFrame=f.id, startBase=d.base;
    toast(t('regAssisting'));
    const res=await fetch('/region-assist?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:startFrame,
        version:startBase,
        genre:d.genre??editor.state.genre??'general',
        mode:d.regionUseLocalVision?'local-vision':'local',
        objects:d.regions
      })
    });
    const data=await res.json();
    if(!res.ok)throw Error(data.error||t('reqFailed'));
    if(!$('#regionPanel')?.isConnected||editor.f?.id!==startFrame||d.base!==startBase)return;
    d.regionAssistResult=data;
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
    const attempt=op==='redoRev'?((prevRev?.attempt||1)+1):1;
    const beforeParamsById={};
    if(op==='redoRev'&&targetId&&prevRev?.beforeParams){
      beforeParamsById[targetId]=prevRev.beforeParams;
    }
    const startFrame=f.id, startBase=d.base;
    toast(t('regRevRunning'));
    const res=await fetch('/region-grade-agent?id='+encodeURIComponent(id),{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Studio':'local'},
      body:JSON.stringify({
        frame:startFrame,
        version:startBase,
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
    if(!$('#regionPanel')?.isConnected||editor.f?.id!==startFrame||d.base!==startBase)return;
    d.regionReviews=mergeRegionReviews(d.regionReviews,data.results,data.engine);
    if(targetId&&d.regionReviews[targetId]?.status==='pending'){
      d.regionPreviewPendingId=targetId;
    }else if(d.regionPreviewPendingId&&d.regionReviews[d.regionPreviewPendingId]?.status!=='pending'){
      d.regionPreviewPendingId=null;
    }
    repaint();
    render();
    const s=data.summary||{};
    return toast(t('regRevDone',{ok:s.proposed||0,rej:s.rejected||0,fail:s.failed||0}));
  }
  if(op==='acceptRev'){
    const rid=Number(value);
    const out=acceptObjectReview(d.regions,d.regionReviews,rid);
    if(!out.changed)return toast(t('regLowConfBlocked'));
    d.regionReviews=out.reviewMap;
    if(d.regionPreviewPendingId===rid)d.regionPreviewPendingId=null;
    commitRegions(out.regions,true);
    repaint();
    render();
    return toast(t('regRevAcceptedToast',{name:out.object?.name||''}));
  }
  if(op==='rejectRev'){
    const rid=Number(value);
    const wasAccepted=d.regionReviews?.[rid]?.status==='accepted';
    const out=rejectObjectReview(d.regions,d.regionReviews,rid);
    if(!out.changed)return;
    d.regionReviews=out.reviewMap;
    if(d.regionPreviewPendingId===rid)d.regionPreviewPendingId=null;
    if(wasAccepted)commitRegions(out.regions,true);
    repaint();
    render();
    return toast(t(wasAccepted?'regRevRevertedToast':'regRevRejectedToast',{name:out.object?.name||''}));
  }
  if(op==='previewRev'){
    const rid=Number(value);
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
      const obj=next.find(r=>r.id===item.id);
      if(!obj||isLockedObject(obj))continue;
      obj.params=sparseLocalParams(item.suggestedParams||{});
      applied++;
    }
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
  const obj=activeObj(d);
  if(!obj)return false;

  if(el.id==='regionName'){
    recordUndoOnce(el);
    obj.name=el.value.slice(0,48);
    commitRegions(d.regions,false);
    const itemBtn=document.querySelector(`.reg-item[data-value="${obj.id}"] span`);
    if(itemBtn)itemBtn.textContent=obj.name||t('regDefaultName',{n:obj.id});
    return true;
  }
  if(el.id==='regionEnabled'){
    const next=cloneRegions(d.regions);
    const target=next.find(r=>r.id===obj.id);
    if(target)target.enabled=Boolean(el.checked);
    commitRegions(next,true);
    repaint();
    render();
    return true;
  }
  if(el.id==='regionFeather'){
    recordUndoOnce(el);
    obj.feather=Number(el.value);
    const btn=el.previousElementSibling?.querySelector('button');
    if(btn)btn.textContent=String(obj.feather);
    commitRegions(d.regions,false);
    repaint();
    return true;
  }
  if(el.dataset.regTone){
    const k=el.dataset.regTone;
    recordUndoOnce(el);
    const val=Number(el.value);
    if(!obj.params)obj.params={};
    if(val)obj.params[k]=val;
    else delete obj.params[k];
    const btn=el.previousElementSibling?.querySelector('button');
    if(btn)btn.textContent=fmt(k,val);
    commitRegions(d.regions,false);
    repaint();
    return true;
  }
  if(el.dataset.regNoteType!==undefined){
    const idx=Number(el.dataset.regNoteType);
    const next=cloneRegions(d.regions);
    const target=next.find(r=>r.id===obj.id);
    if(target?.notes?.[idx])target.notes[idx].type=el.value;
    d.regionAssistResult=null;
    commitRegions(next,true);
    repaint();
    render();
    return true;
  }
  if(el.dataset.regNoteText!==undefined){
    const idx=Number(el.dataset.regNoteText);
    recordUndoOnce(el);
    if(obj.notes?.[idx])obj.notes[idx].text=el.value.slice(0,500);
    commitRegions(d.regions,false);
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
