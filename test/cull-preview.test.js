import test from 'node:test'
import assert from 'node:assert/strict'
import {
 createCullPreviewPref,
 hasOriginalBaseline,
 renderCullPreviewSwitch,
 resolveCullPreview,
} from '../studio/ui/cull-preview.js'

import {dict} from '../studio/ui/i18n.js'
const tEn=k=>dict.en[k]??k
const tZh=k=>dict.zh[k]??k
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const photo=(f,type='thumb',v='')=>`/photo?f=${f.id}&type=${type}&v=${v}`

test('labels scan preview explicitly, calling out RAW embedded previews',()=>{
 const rawFrame={id:1,kind:'embedded',raw:true,name:'DSC0001.ARW',width:1600,height:1066,analysis:{hotspots:[{x:.1,y:.2,w:.2,h:.2,focus:88}]}}
 const jpgFrame={id:2,name:'IMG_0002.JPG',width:1600,height:1066,analysis:{hotspots:[]}}

 assert.equal(resolveCullPreview({raw:true,kind:'sensor'},null,'p1',photo,tEn).label,'Scan preview')

 const pvRaw=resolveCullPreview(rawFrame,null,'p1',photo,tEn)
 assert.equal(pvRaw.mode,'scan')
 assert.equal(pvRaw.label,'Scan preview (RAW embedded)')
 assert.equal(pvRaw.src,'/photo?f=1&type=view&v=')
 assert.equal(pvRaw.canOriginal,false)
 assert.equal(pvRaw.allowHotspots,true)
 assert.equal(renderCullPreviewSwitch(pvRaw,tEn,esc),'')

 const pvJpg=resolveCullPreview(jpgFrame,null,'p1',photo,tZh)
 assert.equal(pvJpg.label,'扫描预览')
 assert.equal(pvJpg.allowHotspots,false)
})

test('switches to developed baseline (v=original), never cropped/final, and suppresses scan focus boxes',()=>{
 const frame={
  id:3,name:'DSC0003.CR3',width:1600,height:1066,
  analysis:{hotspots:[{x:.3,y:.3,w:.1,h:.1,focus:92}]},
  versions:{original:{width:6000,height:4000},final:{width:4000,height:3000}},
 }
 assert.equal(hasOriginalBaseline(frame),true)
 assert.equal(hasOriginalBaseline({id:4,versions:{final:{width:4000,height:3000}}}),false)

 const pref=createCullPreviewPref('p1',3,'original')
 const pv=resolveCullPreview(frame,pref,'p1',photo,tEn)
 assert.equal(pv.mode,'original')
 assert.equal(pv.v,'original')
 assert.equal(pv.src,'/photo?f=3&type=view&v=original')
 assert.doesNotMatch(pv.src,/type=final|v=final/)
 assert.equal(pv.label,'Developed baseline preview')
 assert.equal(pv.allowHotspots,false)
 assert.equal(pv.width,6000)
 assert.equal(pv.height,4000)

 const html=renderCullPreviewSwitch(pv,tEn,esc)
 assert.match(html,/role="group"/)
 assert.match(html,/aria-label="Culling preview source"/)
 assert.match(html,/data-do="cullView" data-value="scan" aria-pressed="false"/)
 assert.match(html,/class="active" data-do="cullView" data-value="original" aria-pressed="true"/)
})

test('prevents baseline preview state leak across photo or project changes and missing original',()=>{
 const f1={id:1,name:'A.DNG',width:1600,height:1066,analysis:{hotspots:[{x:.2,y:.2,w:.1,h:.1,focus:80}]},versions:{original:{}}}
 const f2={id:2,name:'B.DNG',width:1600,height:1066,analysis:{hotspots:[{x:.2,y:.2,w:.1,h:.1,focus:80}]},versions:{original:{}}}
 const fNoOrig={id:1,name:'A.DNG',width:1600,height:1066,analysis:{hotspots:[]},versions:{final:{}}}
 const pref=createCullPreviewPref('projA',1,'original')

 // Same project + frame -> baseline
 assert.equal(resolveCullPreview(f1,pref,'projA',photo,tEn).mode,'original')
 // Different photo in same project -> scan, hotspots allowed again
 const pvOtherPhoto=resolveCullPreview(f2,pref,'projA',photo,tEn)
 assert.equal(pvOtherPhoto.mode,'scan')
 assert.equal(pvOtherPhoto.allowHotspots,true)
 // Same frame id in different project -> scan
 const pvOtherProj=resolveCullPreview(f1,pref,'projB',photo,tEn)
 assert.equal(pvOtherProj.mode,'scan')
 assert.equal(pvOtherProj.allowHotspots,true)
 // Original removed/absent -> scan
 const pvMissing=resolveCullPreview(fNoOrig,pref,'projA',photo,tEn)
 assert.equal(pvMissing.mode,'scan')
 assert.equal(pvMissing.src,'/photo?f=1&type=view&v=')
 // Switching back to scan clears preference
 assert.equal(createCullPreviewPref('projA',1,'scan'),null)
})

test('uses zh labels and escapes HTML in switcher attributes/text',()=>{
 const frame={id:5,name:'C.RAF',width:1200,height:800,analysis:{hotspots:[]},versions:{original:true}}
 const pv=resolveCullPreview(frame,createCullPreviewPref('p1',5,'original'),'p1',photo,tZh)
 assert.equal(pv.label,'显影基准预览')
 const html=renderCullPreviewSwitch(pv,k=>`${tZh(k)}<"`,esc)
 assert.match(html,/aria-label="选片预览来源&lt;&quot;"/)
})
