import {groups,settings,limits} from './color.js'
import {GENRES} from './xmp.js'
import {t} from './i18n.js'

// Compare like with like. Framing and split toning (circular hues) stay fixed.
const keys=[...Object.keys(groups[0][1]),...Object.keys(groups[1][1]),
 'temperature','tint','vibrance','saturation','mono',...Object.keys(groups[3][1])]

export function makePreference(genre,preferred,other){
 if(!GENRES.includes(genre)||!preferred||!other)throw Error('Invalid preference')
 const a=settings(preferred),b=settings(other)
 const values=Object.fromEntries(keys.filter(k=>a[k]!==b[k]).map(k=>[k,a[k]]))
 if(!Object.keys(values).length)throw Error('No comparable adjustments')
 return {genre,values}
}

export function preferenceSummary(projects,genre){
 const buckets=new Map()
 let count=0
 for(const project of projects)for(const f of project.items){
   const vote=f.preference
   if(f.mark==='skip'||vote?.genre!==genre||!vote?.values)continue
   let valid=false
   for(const k of keys){
     const v=vote.values[k],[lo,hi]=limits(k)
     if(!Number.isInteger(v)||v<lo||v>hi)continue
     if(!buckets.has(k))buckets.set(k,[])
     buckets.get(k).push(v)
     valid=true
   }
   if(valid)count++
 }
 const targets={}
 for(const [k,list] of buckets){
   list.sort((a,b)=>a-b)
   const n=list.length
   targets[k]={value:(list[Math.floor((n-1)/2)]+list[Math.floor(n/2)])/2,n}
 }
 return {count,targets}
}

// A vote is a bounded pull toward the chosen value, including a choice of zero.
export function personalize(params,summary,strength=50){
 if(!Number.isInteger(strength)||strength<0||strength>100)throw Error('Invalid preference strength')
 const next=settings(params)
 for(const k of keys){
   const target=summary?.targets?.[k]
   if(!target)continue
   const distance=target.value-next[k],confidence=Math.min(.65,.25+.1*target.n)
   const cap=k==='exposure'?6:12
   const pull=Math.min(Math.abs(distance),Math.min(cap,Math.abs(distance)*confidence)*strength/50)
   next[k]+=Math.sign(distance)*Math.round(pull)
 }
 return next
}

// Measure progress in units of one normal-strength adjustment. A tie has no vote.
export function preferenceGain(before,after,summary){
 let sum=0,weight=0
 for(const k of keys){
   const target=summary?.targets?.[k]
   if(!target)continue
   const w=Math.min(5,target.n)
   const change=Math.abs(target.value-before[k])-Math.abs(target.value-after[k])
   sum+=w*Math.max(-1,Math.min(1,change/(k==='exposure'?6:12)))
   weight+=w
 }
 return weight?sum/weight:0
}

// Only coarse directions for the ten controls supported by external graders.
export function reviewStyle(summary,strength){
 if(!summary?.count||!strength)return
 const directions={}
 for(const k of ['exposure','contrast','highlights','shadows','whites','blacks','temperature','tint','vibrance','saturation']){
   const target=summary.targets[k]
   if(target)directions[k]=Math.sign(target.value)
 }
 if(Object.keys(directions).length)return {strength,directions}
}

export function comparisonOptions(d){
 const options=[],seen=new Set()
 const add=(label,source)=>{
   const params={...d.params}
   for(const k of keys)params[k]=source[k]
   const signature=JSON.stringify(params)
   if(!seen.has(signature))options.push({label,params})
   seen.add(signature)
 }
 const result=d.assistantResult
 const same=result?.base===d.base&&result.scope==='full'&&result.genre===d.genre
 for(const row of same?result.alternatives:[])add(row.n?t('prefRound',{n:row.n}):t('prefBefore'),row.params)
 add(t('prefNeutral'),settings())
 // Keep the current draft selectable even when it matches a reviewed round.
 const current=options.findIndex(o=>JSON.stringify(o.params)===JSON.stringify(d.params))
 if(current>=0)options[current].label+=' · '+t('prefCurrent')
 else add(t('prefCurrent'),d.params)
 return {options,current:current>=0?current:options.length-1}
}

// Rank only by controls the photographer actually compared. Leave ties unresolved.
export function closestLook(options,summary){
 if(!summary?.count)return null
 const scores=options.map(({params},index)=>{
   let distance=0
   for(const k of keys){
     const target=summary.targets[k]
     if(!target)continue
     const [lo,hi]=limits(k)
     distance+=Math.abs(params[k]-target.value)/(hi-lo)*Math.min(5,target.n)
   }
   return {index,distance}
 }).sort((a,b)=>a.distance-b.distance)
 return scores.length>1&&scores[1].distance-scores[0].distance>1e-8?scores[0].index:null
}

export function comparePreference(d,genre,render,toast,summary){
 const {options,current}=comparisonOptions(d)
 if(options.length<2){toast(t('prefNoPair'));return}
 const closest=closestLook(options,summary)
 const dlg=document.createElement('dialog')
 dlg.className='preference-dialog'
 dlg.setAttribute('aria-labelledby','prefHeading')
 const make=(tag,text,attrs)=>{
   const el=document.createElement(tag)
   if(attrs)for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v)
   if(text!=null)el.textContent=text
   return el
 }
 dlg.append(
   make('h2',t('prefCompare'),{id:'prefHeading'}),
   make('p',t('prefHelp',{genre})),
   make('div',null,{class:'preference-pair'})
 )
 if(closest!==null){
   const details=make('details')
   details.append(make('summary',t('prefShow')),make('p',t('prefClosest',{look:options[closest].label})))
   dlg.append(details)
 }
 dlg.append(make('button',t('cancel'),{class:'pref-close'}))
 const selected=[current===0?1:0,current],panels=[]
 function refresh(side){
   const select=panels[side].querySelector('select')
   select.selectedIndex=selected[side]
   panels[side].querySelector('figure').replaceChildren(render(options[selected[side]].params))
 }
 for(const [side,name] of ['A','B'].entries()){
   const panel=document.createElement('section')
   panel.innerHTML=`<label>${name}<select aria-label="${name}"></select></label><figure></figure>
     <button class="primary">${t('prefPick',{name})}</button>`
   const select=panel.querySelector('select')
   for(const option of options)select.add(new Option(option.label))
   select.onchange=()=>{
     const previous=selected[side]
     selected[side]=select.selectedIndex
     if(selected[side]===selected[1-side]){
       selected[1-side]=previous
       refresh(1-side)
     }
     refresh(side)
   }
   panel.querySelector('button').onclick=()=>dlg.close(name)
   panels.push(panel)
   dlg.querySelector('.preference-pair').append(panel)
   refresh(side)
 }
 dlg.querySelector('.pref-close').onclick=()=>dlg.close()
 return new Promise(resolve=>{
   dlg.onclose=()=>{
     dlg.remove()
     const side=['A','B'].indexOf(dlg.returnValue)
     resolve(side<0?null:{preferred:options[selected[side]].params,other:options[selected[1-side]].params})
   }
   document.body.append(dlg)
   dlg.showModal()
 })
}
