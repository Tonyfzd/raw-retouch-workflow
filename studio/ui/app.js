import {gradePage,mountEditor,toneCommand,toneInput,titleOf} from './editor.js'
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
const titles={select:'智能选片',lab:'降噪实验室',grade:'调色工作室',queue:'任务队列',deliver:'成片交付'}
const marks={edit:'要修',hold:'待定',skip:'跳过'}, labels={soft:'疑似偏软',pick:'优选',review:'待复核',unknown:'纹理不足',light:'检查曝光',similar:'相似帧'}
const engines={original:'基准显影',local:'局部平滑',median:'中值滤波',guided:'Z · Guided',scunet:'Z · SCUNet',waifu2x:'waifu2x'}
const tasks={scan:'预览分析',version:'生成版本',export:'导出 JPEG',pack:'汇总交付'}
const stages={queued:'排队中',running:'处理中',failed:'失败',done:'完成',cancelled:'已取消'}
const btn=(op,title,cls='',attr='')=>`<button class="${cls}" data-do="${op}" ${attr}>${title}</button>`
let state={},id=localStorage.project||'',tab='select',focus=1,filter='all',page=0,sort='name',search='',currentGroup=0
let health={},zoom=0,region='detail',blind=false,variant='',split=50,jobFilter='all',uploading=false
let manualPoint=null
const chosen=new Set(['local','median']), pageSize=36, orders=new Map()
let serial=0,toastTimer
function toast(msg){clearTimeout(toastTimer);$('#toast').textContent=msg;$('#toast').classList.add('show');toastTimer=setTimeout(()=>$('#toast').classList.remove('show'),4300)}
function modal(body){dialog.innerHTML=btn('close',icon('cross'),'close')+body;if(!dialog.open)dialog.showModal()}
async function api(path,data){
 const r=await fetch(path,{method:data?'POST':'GET',headers:{'X-Studio':'local'},body:data instanceof File?data:JSON.stringify(data)})
 const json=await r.json()
 if(!r.ok)throw Error(json.error||'请求失败')
 return json
}
const path=route=>'/'+route+'?id='+id
async function refresh(force=false){
 const ticket=++serial
 const d=await api(path('state')+(force?'':'&rev='+state.rev))
 if(ticket!==serial||d.unchanged)return
 state=d;id=d.id||'';localStorage.project=id
 render()
}
async function action(op,args={}){
 const res=await api(path('action'),{op,...args})
 if(['create','demo','source'].includes(op))reset(res.id)
 await refresh(true)
}
function reset(project){
 id=project;focus=1;tab='select';page=0;search='';filter='all';currentGroup=0;variant='';zoom=0;state={};main.scrollTop=0
}
function photo(f,type='thumb',v='',pt=null){
 return path('photo')+`&f=${f.id}&type=${type}&v=${v}`+(pt?`&x=${pt[0]}&y=${pt[1]}`:'')+(type==='final'?'&rev='+state.rev:'')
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
function status(){
 const {active,free}=health
 $('#connect').innerHTML=`<div class="row"><small>本地引擎</small><div class="spacer"></div>${btn('health',icon('refresh'),'icon')}</div>`+
 [['LibRaw',true],['Z Process',!!active],['SCUNet',active?.some(x=>x.includes('denoise_models'))],['waifu2x',state.waifu]]
 .map(([k,on])=>`<p><i class="${on?'on':''}"></i>${k}<span>${on?(k==='waifu2x'?'已配置':'就绪'):k==='Z Process'?'未连接':'未启用'}</span></p>`).join('')
 $('#disk').textContent=free!=null?'本机可用 '+free+' GB':'本地处理'
}
async function check(){health=await api('/health');status();if(tab==='lab')render()}
function newProject(){
 modal(`<small>NEW PROJECT</small><h2>新建项目</h2><p>选中的文件将复制到本机 work/studio。项目之间独立保存，原片保持只读。</p>
 <input id="name" placeholder="输入项目名称" maxlength="80" value="${esc(new Date().toLocaleDateString('zh-CN'))} 拍摄">
 ${btn('upload',icon('plus')+' 选择照片并导入','primary wide')}
 <p>RAW、JPEG、TIFF、PNG、WebP · 单张 ≤ 1 GiB</p>
 ${state.source?btn('source',icon('folder')+' 直接读取 '+esc(state.source),'wide'):''}
 ${btn('demo','体验合成示例 · 12 张','wide')}<p>整批 RAW 可用 npm run studio -- --source "照片目录" 直接读取，避免复制。</p>`)
}
function detail(f){
 if(!f?.analysis)return `<div class="blank">选择一张已完成分析的照片</div>`
 const a=f.analysis
 const metric=(k,v,n)=>`<div class="metric"><span>${k}</span><b>${v}</b></div><div class="track"><div style="width:${n}%"></div></div>`
 return `<section class="details">
 <div class="row"><small>照片详情 &nbsp;/&nbsp; ${String(f.id).padStart(3,'0')}</small><div class="spacer"></div>${btn('expand',icon('eye'),'icon')}</div>
 <button class="preview" data-do="expand"><img src="${photo(f,'view')}"></button>
 <h3 title="${esc(f.name)}">${esc(f.name)}</h3><span>${esc(f.camera)} ${['sensor','embedded'].includes(f.kind)?'RAW 预览 · ':''}${f.width} × ${f.height}</span>
 <div class="stars">${[1,2,3,4,5].map(i=>btn('star','★',i<=f.stars?'lit':'',`data-value="${i}"`)).join('')}</div>
 <div class="seg">${Object.entries(marks).map(([k,v])=>btn('mark',v,f.mark===k?'active':'',`data-value="${k}"`)).join('')}</div>
 <hr><div class="row"><small>清晰度分析</small><div class="spacer"></div><em class="${f.suggest}">${labels[f.suggest]}</em></div>
 ${metric('显著区域',a.focus??'—',a.focus||0)}
 <div class="metric">高光截断 / 暗部截断<b>${a.white}% / ${a.dark}%</b></div>
 <p>${f.similar>1?btn('group',`相似组 · ${f.similar} 张 ${icon('arrow')}`,'link'):'未发现相似帧'}</p>
 <p>分数来自预览图的边缘模型，仅供参考。请放大核对实际焦点。</p>
 ${btn('grade','进入调色工作室 '+icon('arrow'),'primary wide')}${btn('lab','比较降噪版本','wide')}</section>`
}
function sheet(){
 const all=state.items, data=list(),pages=Math.max(1,Math.ceil(data.length/pageSize))
 page=Math.min(page,pages-1)
 if(data.length&&!data.some(f=>f.id===focus))focus=data[0].id
 const filters={all:'全部',pick:'AI 优选',edit:'要修',hold:'待定',skip:'跳过',soft:'疑似偏软',pairs:'相似',star:'星标'}
 if(currentGroup)filters.group='当前组'
 return `<div class="workspace"><div class="library">
 <div class="toolbar"><input id="search" placeholder="搜索文件名" value="${esc(search)}">
 <select id="sort">${[['name','文件顺序'],['score','推荐分最高'],['stars','星级最高'],['group','相似组']].map(([k,v])=>`<option value="${k}" ${sort===k?'selected':''}>${v}</option>`).join('')}</select>
 <div class="spacer"></div>${btn('import','导入选单')}${btn('save','导出选单')}</div>
 <div class="filters">${Object.entries(filters).map(([k,v])=>btn('filter',v+' <span>'+all.filter(f=>k==='all'||k===f.mark||k===f.suggest||k==='pairs'&&f.similar>1||k==='star'&&f.stars>0||k==='group'&&f.group===currentGroup).length+'</span>',k===filter?'active':'',`data-value="${k}"`)).join('')}</div>
 <div class="grid">${data.slice(page*pageSize,(page+1)*pageSize).map(f=>{
 const a=f.analysis
 return `<article data-do="focus" data-value="${f.id}" class="${focus===f.id?'selected':''} ${f.mark}">
 <div class="tile">${a?`<img loading="lazy" src="${photo(f)}" alt="${esc(f.name)}">`:`<span>${state.jobs.find(j=>j.type==='scan'&&j.frame===f.id)?.status==='failed'?'读取失败 · 查看队列':'等待分析'}</span>`}
 ${a?`<em class="${f.suggest}">${labels[f.suggest]}</em>${btn('toggle',f.mark==='edit'?icon('check'):'','toggle',`data-value="${f.id}" aria-label="切换要修"`)}
 ${f.similar>1?`<span class="stack">▱ ${f.similar}</span>`:''}`:''}</div>
 <div class="caption"><b>${esc(f.name)}</b><span>${a?.score??'—'}</span></div>
 <div class="caption sub"><span>${f.mark==='skip'?'跳过':f.stars?'★'.repeat(f.stars):esc(f.camera||ext(f.name))}</span><span>${f.mark==='edit'?'要修':'推荐分'}</span></div></article>`
 }).join('')}</div>
 ${data.length?'':`<div class="blank">当前筛选没有照片 ${btn('filter','查看全部','',`data-value="all"`)}</div>`}
 ${pages>1?`<div class="row center">${btn('prev','上一页')} ${page+1} / ${pages} ${btn('next','下一页')}</div>`:''}</div>
 <div class="inspector">${detail(data.length?get():null)}</div></div>`
}
function ext(s){return s.split('.').at(-1).toUpperCase()}

function lab(){
 const f=get()
 if(!f?.analysis)return `<div class="blank">请先在选片页选中一张已分析的照片${btn('select','回到选片')}</div>`
 const k=Object.keys(f.versions),qa=f.versions, base=qa.original
 const key=id+'/'+f.id
 if(!orders.has(key)||orders.get(key).length!==k.filter(e=>e!=='original').length)orders.set(key,k.filter(x=>x!=='original').sort(()=>Math.random()-.5))
 const vs=blind?['original',...orders.get(key)].filter(x=>qa[x]):k
 if(!qa[variant])variant=vs.at(-1)
 const label=e=>blind&&e!=='original'?'版本 '+String.fromCharCode(64+vs.indexOf(e)):titleOf(f,e,engines)
 const a=qa[variant],pt=manualPoint?.key===key?manualPoint.point:f.analysis[region]
 const renderImg=v=>`<img class="proof" style="${zoom?`width:${Math.min(base.width,850)*zoom}px;height:${Math.min(base.height,650)*zoom}px`:''}" src="${photo(f,zoom?'crop':'view',v,pt)}">`
 const dataRow=(name,sub)=>`<div class="metric">${name}<b>${sub}</b></div>`
 return `<div class="workspace"><div class="library">
 <div class="toolbar"><b class="ellipsis">${esc(f.name)}</b>${btn('walk','‹','','data-value="-1"')}${btn('walk','›','','data-value="1"')}
 <div class="spacer"></div>${btn('blind',blind?'揭示名称':'盲选模式',blind?'active':'')}</div>
 <div class="filters">${vs.map(v=>btn('variant',esc(label(v))+(v===f.choice?' ✓':''),variant===v?'active':'',`data-value="${v}"`)).join('')}</div>
 ${base?`<div class="compare" id="proof" style="--split:${split}%">
 ${renderImg(variant)}<div class="before">${renderImg('original')}</div><div class="line"></div>
 <span class="tag left">基准</span><span class="tag right">${esc(label(variant))}</span>
 <input id="split" type="range" min="0" max="100" value="${split}" aria-label="对比位置"></div>
 <div class="toolbar">${[0,1,2,4].map(n=>btn('zoom',n?n*100+'%':'全图',zoom===n?'active':'',`data-value="${n}"`)).join('')}
 <div class="spacer"></div>${['shadow','detail'].map(r=>btn('region',r==='shadow'?'暗部':'细节',region===r&&zoom&&manualPoint?.key!==key?'active':'',`data-value="${r}"`)).join('')}</div>
 <p>拖动分隔线比较两侧。全图模式下按住 Shift 单击可选取放大位置，右侧指标仍取自动样区。默认基准是独立显影或导入的图像。</p>
 <div class="row"><b>${base.width} × ${base.height}</b><div class="spacer"></div>
 ${btn('tograde','继续调色')}${btn('choose',f.choice===variant&&f.mark==='edit'?'已选作交付版本':icon('check')+' 选用并标记要修','primary')}</div>`:
 `<div class="compare"><img class="proof" src="${photo(f,'view')}"></div><p>这是选片预览。勾选右侧引擎，生成独立的基准和试修版本。RAW 使用 LibRaw 显影，不应用 Lightroom 调整。</p>`}
 </div><div class="inspector"><section class="details">
 <small>可用引擎</small>${Object.keys(engines).slice(1).map(e=>{
 const ok=['local','median'].includes(e)||e==='waifu2x'&&state.waifu||e==='guided'&&health.active||e==='scunet'&&health.active?.some(x=>x.includes('denoise_models'))
 return `<label class="${ok?'':'off'}"><input type="checkbox" data-engine="${e}" ${chosen.has(e)&&ok?'checked':''} ${ok?'':'disabled'}>${engines[e]}<div class="spacer"></div>${!ok?'未连接':qa[e]?'✓':''}</label>`}).join('')}
 ${btn('trial',icon('play')+' 生成单张对比','primary wide')}${btn('batch','为要修照片生成版本 · '+state.inventory.length,'wide')}
 <p>各引擎均从同一基准单独处理。批量生成不会自动改动交付版本。</p>
 ${a?`<hr><small>画质检查 · 基准 / 当前</small>
 ${dataRow('暗部亮度',`${base.shadow?.mean??'—'} / ${a.shadow?.mean??'—'}`)}
 ${dataRow('噪声估值',`${base.shadow?.noise??'—'} / ${a.shadow?.noise??'—'}`)}
 ${dataRow('亮点数',`${base.shadow?.bright??'—'} / ${a.shadow?.bright??'—'}`)}
 ${dataRow('边缘强度比',a.retained==null?'—':a.retained+'%')}
 ${a.warnings.map(w=>`<p class="warn">${esc(w)}</p>`).join('')}<p>100 × 100 样区，数值仅供同图比较。亮度、纹理和锐化都会影响结果。</p>`:''}
 </section></div></div>`
}
function queue(){
 const jobs=state.jobs,failed=jobs.filter(j=>j.status==='failed').length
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
 const rank={running:0,failed:1,queued:2,done:3,cancelled:4}
 rows.sort((a,b)=>rank[a.status]-rank[b.status]||(a.status==='done'?b.started-a.started:0))
 const total=jobs.filter(j=>j.status!=='cancelled').length
 return `<div class="panel"><div class="row"><h2>${state.paused?'队列已暂停':jobs.some(busy)?'正在处理':'本轮已结束'}</h2><div class="spacer"></div>
 ${btn('pause',state.paused?'继续全部项目':'暂停全部项目','primary')}</div>
 <p>${done} / ${total} 已完成 · ${failed} 失败 · ${eta?'按最近同类任务估计还需约 '+Math.ceil(eta/1000)+' 秒 · ':''}暂停将在当前任务结束后生效，关闭网页不影响本机服务。</p>
 <div class="track"><div style="width:${total?done/total*100:0}%"></div></div></div>
 <div class="filters">${Object.entries({all:'全部',...stages}).map(([k,v])=>btn('jobfilter',v,jobFilter===k?'active':'',`data-value="${k}"`)).join('')}</div>
 <div class="table">${rows.slice(0,queueLimit).map(j=>`<div class="tr"><div><b>${esc(state.items[j.frame-1]?.name)}</b><p>${j.grade?'渲染调色':tasks[j.type]} ${titleOf(state.items[j.frame-1],j.engine,engines)} · 第 ${j.attempt||1} 次</p>
 ${j.error?`<p class="warn">${esc(j.error)}</p>`:''}</div><em class="${j.status}">${stages[j.status]}</em>
 <span>${j.duration!=null?(j.duration/1000).toFixed(1)+' s':'—'}</span>
 <div>${j.status==='failed'?btn('retry','重试','',`data-value="${j.id}"`):j.status==='queued'&&j.type!=='scan'?btn('cancel','取消','',`data-value="${j.id}"`):''}</div></div>`).join('')||'<p>没有符合条件的任务</p>'}</div>
 ${rows.length>queueLimit?btn('more','查看更多'):''}`
}
let queueLimit=100
function deliver(){
 const rows=state.inventory,ready=rows.filter(r=>r.ready).length
 return `<div class="panel"><small>交付核对 · JPEG / sRGB</small><h2>${ready} / ${rows.length} 张已就绪</h2>
 <p>先为每张照片选定版本。未试修的选片按基准版本导出，缺失或变更的版本可单独补齐。新批次保留原有交付。</p>
 <div class="toolbar">${btn('export','补齐导出 · '+(rows.length-ready),'primary',ready===rows.length?'disabled':'')}
 ${btn('pack','校验并汇总到新文件夹','',!rows.length||ready!==rows.length?'disabled':'')}${btn('inventory','下载核对清单')}${btn('verify','刷新核对')}</div></div>
 ${state.batches.map((b,i)=>`<div class="panel"><b>已交付快照 · ${b.count} 张 · ${new Date(b.created).toLocaleString()}</b><p>${esc(b.dir)}</p>${!i&&navigator.userAgent.includes('Windows')?btn('reveal','打开最新文件夹'):''}</div>`).join('')}
 <div class="table">${rows.map(r=>`<div class="tr"><div><b>${esc(r.name)}</b><p>${titleOf(state.items[r.id-1],r.engine,engines)} · ${r.ready?r.width+' × '+r.height:'等待导出'}</p></div><em class="${r.ready?'done':'pending'}">${r.ready?'已就绪':'缺少'}</em>
 ${btn('edit','换版本','',`data-value="${r.id}"`)}${r.ready?`<a href="${photo({id:r.id},'final')}" download>下载</a>`:'<span></span>'}</div>`).join('')||'<p>回到智能选片，标记要修的照片。</p>'}</div>`
}
function render(){
 const elem=document.activeElement, restore=elem?.id==='search',pos=restore?elem.selectionStart:0
 $('#project').innerHTML=icon('folder')+esc(state.name||'选择项目')+' ﹀'
 const work=state.jobs?.filter(busy).length||0, fail=state.jobs?.filter(j=>j.status==='failed').length||0
 $('#nav').innerHTML=Object.keys(titles).map(k=>btn(k,icon(k)+titles[k]+(k==='queue'&&(work||fail)?`<strong>${work||fail}</strong>`:''),tab===k?'active':'')).join('')
 status()
 const length=state.items?.length
 if(!length){
 main.innerHTML=`<div class="welcome"><div class="ridge"><div class="sun"></div></div><small>ShibaRAW — AI Photography Workflow</small><h1>Your photos. Your style. Your local AI.</h1><p>在本机选片、对比降噪、调整色彩，逐张核对交付。</p>
 <div class="row">${btn('new','导入照片','primary')}${btn('demo','试用合成示例')}${state.source?btn('source','读取 '+esc(state.source)):''}</div></div>`
 return
 }
 main.innerHTML=`<div class="heading"><div><div class="eyebrow">WORKSPACE &nbsp; / &nbsp; ${String(Object.keys(titles).indexOf(tab)+1).padStart(2,'0')}</div>
 <h1>${titles[tab]}</h1></div><div class="spacer"></div>
 <div class="stats"><span><b>${length}</b> 照片</span><span><b>${state.inventory.length}</b> 要修</span>
 <span><b>${state.inventory.filter(r=>r.ready).length}</b> 就绪</span></div></div>
 ${work||fail||state.paused?`<button class="notice" data-do="queue">${state.paused?'已暂停 · ':''}${work} 项排队或执行中 &nbsp; ${fail?fail+' 项失败，查看原因':'查看队列'} ${icon('arrow')}</button>`:''}
 ${{select:sheet,lab,grade:()=>gradePage({f:get(),id,engines,btn,icon,esc,photo,selected:state.inventory.length,force:gradeBase,state,toast,render,action}),queue,deliver}[tab]()}`
 if(tab==='grade'){gradeBase='';mountEditor()}
 if(restore&&$('#search')){$('#search').focus();$('#search').setSelectionRange(pos,pos)}
}

function walk(n){
 const l=['lab','grade'].includes(tab)?state.items.filter(f=>f.analysis):list()
 if(!l.length)return
 const idx=Math.max(0,Math.min(l.length-1,l.findIndex(f=>f.id===focus)+n))
 focus=l[idx].id;variant='';page=Math.floor(idx/pageSize);render()
 main.querySelector('.selected')?.scrollIntoView({block:'nearest'})
}
async function dispatch(op,value){
 const f=get()
 if(['new','demo','upload','source'].includes(op)&&uploading)return toast('正在导入，请稍候')
 if(op==='close')return dialog.close()
 if(op==='new')return newProject()
 if(op==='projects')return modal(`<h2>切换项目</h2>${state.projects.map(p=>btn('switch',esc(p.name)+' · '+p.count,'wide',`data-value="${p.id}"`)).join('')}${btn('new','＋ 新建项目','primary wide')}`)
 if(op==='switch'){dialog.close();reset(value);return refresh(true)}
 if(op==='help')return modal('<small>ShibaRAW — AI Photography Workflow</small><h2>选片快捷键</h2><p>← / →　切换照片</p><p>P　要修　 X　跳过　 U　待定</p><p>0 – 5　设置星级</p><p>空格　大图预览　　 Esc　关闭弹窗</p><p>选片与星级自动保存到本机。AI 仅给出建议，不会删除照片。</p>')
 if(op==='health')return check()
 if(op==='upload')return $('#files').click()
 if(op==='demo'||op==='source'){dialog.close();toast('正在建立项目…');return action(op)}
 if(!id)return newProject()
 if(op.startsWith('tone-'))return toneCommand(op.slice(5),value)
 if(op==='tograde'){gradeBase=variant;op='grade'}
 if(op in titles){tab=op;main.scrollTop=0;render();return}
 if(op==='filter'){filter=value;page=0;focus=list()[0]?.id||1}
 if(op==='group'){currentGroup=f.group;filter='group';page=0}
 if(op==='focus'||op==='edit'){focus=Number(value);variant='';if(op==='edit')tab='lab'}
 if(op==='expand'&&f?.analysis)return modal(`<h3>${esc(f.name)} · 选片预览</h3><img class="large" src="${photo(f,'view')}">`)
 if(op==='star')return action('mark',{frame:focus,stars:Number(value)})
 if(op==='mark')return action('mark',{frame:focus,mark:value})
 if(op==='toggle'){
  const frame=Number(value);return action('mark',{frame,mark:state.items[frame-1].mark==='edit'?'hold':'edit'})
 }
 if(op==='walk')return walk(Number(value))
 if(op==='prev'||op==='next'){
  page=Math.max(0,Math.min(page+(op==='next'?1:-1),Math.floor((list().length-1)/pageSize)))
  focus=list()[page*pageSize]?.id;main.scrollTop=0
 }
 if(op==='import')return $('#selection').click()
 if(op==='save'||op==='inventory'){
  const route=op==='save'?'selection':'inventory'
  await api(path(route));const a=document.createElement('a');a.href=path(route);return a.click()
 }
 if(op==='variant')variant=value
 if(op==='zoom')zoom=Number(value)
 if(op==='blind')blind=!blind
 if(op==='region'){manualPoint=null;region=value;zoom=zoom||1}
 if(op==='choose'){await action('mark',{frame:focus,choice:variant,mark:'edit'});return toast('已保存交付选择')}
 if(op==='batch'||op==='trial'){
  const targets=[...document.querySelectorAll('[data-engine]:checked:not(:disabled)')].map(el=>el.dataset.engine)
  if(!targets.length)throw Error('请至少勾选一个可用引擎')
  if(op==='batch'&&!confirm('为 '+state.inventory.length+' 张选片生成 '+targets.length+' 组版本？全尺寸中间文件可能占用较大空间。'))return
  await action(op,{frame:focus,engines:targets});return toast('已检查任务，跳过已有的版本')
 }
 if(op==='more')queueLimit+=100
 if(op==='jobfilter'){jobFilter=value;queueLimit=100}
 if(op==='retry'||op==='cancel')return action(op,{job:value})
 if(op==='pause')return action(state.paused?'resume':'pause')
 if(op==='verify')return refresh(true)
 if(op==='export'||op==='pack'||op==='reveal')return action(op)
 render()
}
const safe=fn=>(...args)=>Promise.resolve().then(()=>fn(...args)).catch(e=>toast(e.message))
document.addEventListener('click',safe(e=>{
 if(e.target.id==='split'&&e.shiftKey&&!zoom){
  const f=get(),{width,height}=f.versions.original
  const box=e.target.getBoundingClientRect(),scale=Math.min(box.width/width,box.height/height)
  const x=.5+(e.clientX-box.left-box.width/2)/(width*scale)
  const y=.5+(e.clientY-box.top-box.height/2)/(height*scale)
  if(x>=0&&x<=1&&y>=0&&y<=1){manualPoint={key:id+'/'+f.id,point:[x,y]};zoom=1;render()}
  return
 }
 const el=e.target.closest('[data-do]')
 if(el)return dispatch(el.dataset.do,el.dataset.value)
}))
document.addEventListener('keydown',e=>{
 if(dialog.open||e.ctrlKey||e.metaKey||e.altKey||['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName))return
 const k=e.key.toLowerCase()
 if(k==='?')return safe(dispatch)('help')
 if(!id||!['select','lab','grade'].includes(tab))return
 if(k==='arrowright'||k==='arrowleft')return walk(k==='arrowright'?1:-1)
 if(tab!=='select'||!list().length)return
 if(k===' '){e.preventDefault();return safe(dispatch)('expand')}
 if(['p','x','u'].includes(k))return safe(dispatch)('mark',{p:'edit',x:'skip',u:'hold'}[k])
 if(/^[0-5]$/.test(k))return safe(dispatch)('star',k)
})
main.addEventListener('input',e=>{
 const el=e.target
 if(tab==='grade')toneInput(el)
 if(el.id==='split'){split=el.value;$('#proof').style.setProperty('--split',split+'%')}
 if(el.id==='search'){search=el.value;page=0;render()}
 if(el.id==='sort'){sort=el.value;page=0;focus=list()[0]?.id||1;render()}
 const key=el.dataset.engine
 if(key)el.checked?chosen.add(key):chosen.delete(key)
})
$('#selection').onchange=safe(async e=>{
 const file=e.target.files[0];e.target.value=''
 if(file&&confirm('按文件主名匹配选单，并替换匹配照片的选片状态？'))await action('selection',{rows:JSON.parse(await file.text())})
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
   toast('本机导入 '+(i+1)+' / '+files.length+'  ·  '+file.name)
   try{await api(dest+'&name='+encodeURIComponent(file.name),file)}
   catch(e){failures.push(file.name+' · '+e.message)}
  }
  await refresh(true)
  if(failures.length)modal('<h2>未导入 '+failures.length+' 张</h2>'+failures.map(t=>`<p>${esc(t)}</p>`).join(''))
  else toast('导入完成')
 }finally{uploading=false}
})
try{await refresh(true)}catch{reset('');await refresh(true)}
safe(check)()
setInterval(safe(async()=>{if(!document.hidden&&!dialog.open)await refresh()}),1700)
