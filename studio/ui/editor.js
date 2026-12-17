import { settings, presets, groups, limits, transform, autoLight } from './color.js'

const $=s=>document.querySelector(s)
const fmt=(k,v)=>(v>0?'+':'')+(k==='exposure'?(v/100).toFixed(2)+' EV':v)
const drafts=new Map()
let editor,clipboard,frameRequest,point
function grades(f){return Object.keys(f.versions).filter(k=>f.versions[k].grade)}
function titleOf(f,engine,names){
 if(!f?.versions[engine]?.grade)return names[engine]||''
 return '调色 '+(grades(f).indexOf(engine)+1)+' · '+names[f.versions[engine].grade.base]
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
 try{localStorage.setItem(editor.key,JSON.stringify({base:d.base,params:d.params}))}
 catch{editor.toast('浏览器无法保存草稿，请生成版本保留参数')}
}
function update(d,params,base=d.base){
 if(base===d.base&&JSON.stringify(d.params)===JSON.stringify(params))return
 d.undo.push({base:d.base,params:d.params})
 if(d.undo.length>40)d.undo.shift()
 d.redo=[];d.params=params;d.base=base
}
function sliders(d){
 return Object.entries(groups[d.section][1]).map(([k])=>{
 const label=groups[d.section][1][k]
 return `<div class="tone">
 <span>${label}<button data-do="tone-one" data-value="${k}" title="单击归零">${fmt(k,d.params[k])}</button></span>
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
 if(!f?.analysis){editor=null;return `<div class="blank">请先选择完成分析的照片${btn('select',"去选片")}</div>`}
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
 <div class="spacer"></div>${button('undo',"撤销")}${button('redo',"重做")}${button('reset',"重置")}</div>
 <div class="color-view" id="colorView">
 <canvas id="after"></canvas><canvas id="before"></canvas>
 <div id="colorLine"></div><input type="range" id="colorSplit" aria-label="前后对比" min="0" max="100" value="${d.split}">
 <em id="colorHint">正在加载预览…</em></div>
 <div class="toolbar color-tools">${button('compare',icon('eye')+' '+"前后对比",d.compare?'active':'')}${button('clip',"曝光警告",d.clipping?'active':'')}
 <div class="spacer"></div>${button('copy',"复制参数")}${button('paste',"粘贴参数")}</div>
 <div class="preset-track">${Object.entries(presets).map(([k])=>button('preset',`<canvas width="144" height="91"></canvas><span>${presets[k][0]}</span>`,'look',k)).join('')}</div>
 <p class="color-note">${f.versions[base]?"预览来自所选底图的缩略图。":"暂用选片预览，首次保存会生成全尺寸基准。RAW 机内预览和 LibRaw 显影可能有差异。"}
 ${d.clipping?"红色为高光溢出，蓝色为暗部截断。警告色不会写入文件。":''}调色不会覆盖底图。</p>
 <div class="color-history color-files">${button('download',"导出配方")}${button('upload',"导入配方")}<input type="file" id="recipeInput" accept=".json,application/json" hidden><span>本地 JSON · 仅含参数</span></div>
 <div class="color-history"><small>已生成版本</small>
 ${grades(f).length?grades(f).map(k=>button('restore',titleOf(f,k,engines)+(f.choice===k?' ✓':''),'',k)).join(''):`<span>尚未生成，参数草稿保存在当前浏览器。</span>`}</div>
 </div><section class="color-panel">
 <div class="row"><small>底图</small><select id="base" aria-label="底图">${options.map(k=>`<option value="${k}" ${base===k?'selected':''}>${engines[k]}</option>`).join('')}</select>
 <div class="spacer"></div>${button('auto',"自动明暗",'link')}</div>
 <canvas id="hist" width="512" height="112" aria-label="RGB Histogram"></canvas><div id="readout"></div>
 <div class="seg">${groups.map((_,i)=>button('section',groups[i][0],i===d.section?'active':'',i)).join('')}</div>
 <div id="sliders">${sliders(d)}</div>
 <div id="saveColor"></div>
 ${button('batch','同步到要修 · '+selected+' 张','wide')}
 </section></div><img hidden id="toneSource" src="${baseUrl}" alt="">`
}
function buttons(){
 const {d,f,btn,photo,state}=editor
 const v=current(d,f)
 const waiting=state.jobs.some(j=>j.frame===f.id&&['running','queued'].includes(j.status)&&
   j.grade?.base===d.base&&JSON.stringify(j.grade.params)===JSON.stringify(d.params))
 $('#saveColor').innerHTML=v?`${btn('tone-choose',f.choice===v&&f.mark==='edit'?"已选作交付版本":"选用此版并标记要修",'primary wide',`data-value="${v}"`)}
 <a class="wide" href="${photo(f,'master',v)}" download>下载 16 位 TIFF</a>`:
 btn('tone-save',waiting?"正在生成 · 查看任务队列":"生成全尺寸版本",'primary wide',waiting||!Object.values(d.params).some(Boolean)?'disabled':'')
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
 $('#readout').textContent='暗部截断 '+percent(black)+'   ·   高光溢出 '+percent(white)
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
 $('#colorHint').textContent=d.compare?"左 · 底图   /   右 · 调色":Object.values(d.params).some(Boolean)?"调色预览":"未调整"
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
   if(!file)return
   try{
     if(file.size>16384)throw Error('配方文件过大')
     const parsed=JSON.parse(await file.text())
     if(editor!==target||!img.isConnected)return
     if(parsed?.format!=='ShibaRAW-color'||parsed.version!==1||!parsed.params)
       throw Error('请选择 ShibaRAW 导出的调色配方')
     update(d,settings(parsed.params))
     persist(d)
     target.render()
     target.toast('配方已加载到草稿，底图保持不变')
   }catch(error){
     e.target.value=''
     target.toast(error instanceof SyntaxError?'配方 JSON 格式错误':error.message)
   }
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
 img.onerror=()=>{if(img.isConnected)$('#colorHint').textContent="底图读取失败，请检查文件"}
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
   d.undo.push({base:d.base,params:d.params})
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
 const {f,d,render,toast,action,selected,input}=editor
 const params=d.params
 if(op==='upload')return $('#recipeInput').click()
 if(op==='download'){
   const json=JSON.stringify({format:'ShibaRAW-color',version:1,params},null,2)
   const a=document.createElement('a')
   a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}))
   a.download='ShibaRAW-color.json'
   a.click()
   setTimeout(()=>URL.revokeObjectURL(a.href),10000)
   return
 }
 if(op==='copy'){clipboard={...params};return toast('已复制参数，可切换照片后粘贴')}
 if(op==='paste'){
   if(!clipboard)return toast('请先复制一张照片的参数')
   update(d,clipboard)
 }
 if(op==='undo'||op==='redo'){
   const prior=d[op].pop()
   if(!prior)return
   d[op==='undo'?'redo':'undo'].push({params,base:d.base})
   Object.assign(d,prior)
 }
 if(op==='reset')update(d,settings())
 if(op==='one')update(d,{...params,[value]:0})
 if(op==='preset')update(d,settings(presets[value][1]))
 if(op==='restore'){
   const v=f.versions[value].grade
   update(d,v.params,v.base)
 }
 if(op==='auto'){
   if(!input)return toast('请等待底图加载')
   update(d,{...params,...autoLight(input.data)})
 }
 if(op==='section')d.section=Number(value)
 if(op==='compare')d.compare=!d.compare
 if(op==='clip')d.clipping=!d.clipping
 if(op==='save'||op==='batch'){
   if(op==='batch'){
     if(!selected)return toast('请先标记要修照片')
     if(!confirm('对 '+selected+' 张要修照片同步当前参数？每张沿用已选底图，生成独立版本，不替换当前交付选择。'))return
   }
   await action(op==='save'?'grade':'gradeBatch',{frame:f.id,base:d.base,params})
   return toast('已检查调色队列，完成后可选用对应版本')
 }
 if(op==='choose'){
   await action('mark',{frame:f.id,mark:'edit',choice:value})
   return toast('已选用调色版本，可前往成片交付')
 }
 persist(d)
 render()
}
export {gradePage,mountEditor,toneCommand,toneInput,titleOf}
