import sharp from 'sharp';
import { peaks } from '../src/review.js';

const clamp = (x,lo=0,hi=1) => Math.min(hi,Math.max(lo,x));
const round = x => Math.round(x*10)/10;

// Learn a compact sharp/soft classifier from repeatable synthetic edge profiles.
// Each feature compares narrow vs broad gradients at high-contrast transitions.
function train() {
  const samples = [];
  let seed = 5701;
  const rand = () => ((seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32);
  for(let i=0;i<1400;i++){
    const label=i%2, shift=rand()-.5, amp=45+170*rand(), noise=rand()*5;
    const width=label ? .28+rand()*1.22 : 1.7+rand()*4;
    const v=Array.from({length:9},(_,j)=>amp*.5*Math.tanh((j-4+shift)/width)+noise*(rand()-.5));
    samples.push([1,(v[5]-v[3])/(v[8]-v[0]),(v[6]-v[2])/(v[8]-v[0]),label]);
  }
  const weights=[0,0,0];
  for(let e=0;e<24;e++) for(const s of samples){
    const err=s[3]-predict(s[1],s[2],weights);
    for(let k=0;k<3;k++) weights[k]+=.045*err*s[k];
  }
  return weights;
}
function predict(a,b,w) {return 1/(1+Math.exp(-w[0]-w[1]*a-w[2]*b));}
const model=train();

function tile(buf,w,x,y,width,height){
  let total=0,sum=0,edge=0,value=0;
  for(let dy=4;dy<height-4;dy++) for(let dx=4;dx<width-4;dx++){
    const i=(y+dy)*w+x+dx;
    sum+=buf[i];total++;
    const d=Math.abs(buf[i+1]-buf[i-1])>Math.abs(buf[i+w]-buf[i-w])?1:w;
    const diff=n=>Math.abs(buf[i+n*d]-buf[i-n*d]);
    const a=diff(1), b=diff(2), c=diff(4);
    if(c<24 || a<Math.abs(buf[i]-buf[i-2*d]) || a<Math.abs(buf[i+2*d]-buf[i]))continue;
    const weight=Math.sqrt(c);
    edge+=weight;
    value+=weight*predict(clamp(a/c),clamp(b/c),model);
  }
  return {mean:sum/total,strength:edge/total,focus:edge?value/edge:null};
}

// Detect salient tiles, not semantic subjects. Low information stays unscored.
export async function analyze(file){
  const {data,info:{width:w,height:h}}=await sharp(file).resize(1024,1024,{fit:'inside',withoutEnlargement:true})
    .greyscale().raw().toBuffer({resolveWithObject:true});
  if(Math.min(w,h)<42)throw Error('图像过小，无法分析');
  const nx=Math.min(7,Math.floor(w/20)),ny=Math.min(5,Math.floor(h/20));
  const tw=Math.floor(w/nx),th=Math.floor(h/ny);
  const tiles=[];
  for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
    const t=tile(data,w,x*tw,y*th,tw,th);
    const cx=(x+.5)/nx,cy=(y+.5)/ny;
    const center=1-.65*Math.hypot(cx-.5,cy-.5);
    tiles.push({...t,cx,cy,x:x*tw/w,y:y*th/h,w:tw/w,h:th/h,importance:t.strength*center});
  }
  const dark=round(100*data.reduce((n,v)=>n+(v<=4),0)/data.length);
  const white=round(100*data.reduce((n,v)=>n+(v>=251),0)/data.length);
  const signature=[...await sharp(file).resize(12,8,{fit:'fill'}).greyscale().raw().toBuffer()];
  tiles.sort((a,b)=>b.importance-a.importance);
  const strong=tiles.filter(t=>t.importance>.017).slice(0,4);
  const focus=strong.length ? Math.round(100*strong.reduce((s,t)=>s+t.importance*t.focus,0)/
    strong.reduce((s,t)=>s+t.importance,0)) : null;
  const score=focus===null?null:Math.round(clamp(focus-.7*white-.4*dark,0,100));
  const flat=tiles.filter(t=>t.mean>10&&t.mean<215)
    .sort((a,b)=>(a.strength+.001*a.mean)-(b.strength+.001*b.mean))[0];
  const point=t=>t?[t.cx,t.cy]:[.5,.5];
  const hotspots=strong.map(t=>({
    x:Math.round(t.x*1000)/1000,y:Math.round(t.y*1000)/1000,
    w:Math.round(t.w*1000)/1000,h:Math.round(t.h*1000)/1000,
    focus:Math.round(100*t.focus)
  }));
  return {focus,score,dark,white,signature,detail:point(strong[0]),shadow:point(flat),flat:!!flat&&flat.strength<.1,hotspots};
}

export function distance(a,b){
  if(!a||!b)return Infinity;
  return Math.sqrt(a.reduce((s,n,i)=>s+(n-b[i])**2,0)/a.length);
}
export function group(items){
  const groups=new Map();
  const recent=[];
  const sameBurst=(a,b)=>{
    if(distance(a.analysis.signature,b.analysis.signature)>=12)return false;
    const ta=a.exif?.time, tb=b.exif?.time;
    if(ta&&tb&&Math.abs(ta-tb)>300)return false;
    return true;
  };
  for(const f of items){
    if(!f.analysis)continue;
    const match=recent.find(g=>sameBurst(g[0],f));
    const g=match||[];
    if(!match){groups.set(f.id,g);recent.unshift(g);recent.length=Math.min(6,recent.length);}
    g.push(f);
  }
  for(const [id,g] of groups){
    const best=g.reduce((a,b)=>(a.analysis.score??-1)>=(b.analysis.score??-1)?a:b);
    for(const f of g){
      f.group=id;f.similar=g.length;f.best=f===best;
      const {score,focus,white,dark}=f.analysis;
      f.suggest=score===null?'unknown':focus<36?'soft':white>8||dark>20?'light':
        !f.best?'similar':score>=60||(score>=40&&g.some(x=>x.analysis.score!==null&&x.analysis.score<score-20))?'pick':'review';
    }
  }
}

async function sample(file,width,height,point){
  const left=clamp(Math.round(width*point[0])-53,0,width-106);
  const top=clamp(Math.round(height*point[1])-53,0,height-106);
  const rgb=await sharp(file,{ignoreIcc:true}).extract({left,top,width:106,height:106})
    .removeAlpha().toColourspace('srgb').raw().toBuffer();
  const len=106*106, p=new Uint8Array(len), cb=new Float32Array(len), cr=new Float32Array(len);
  for(let j=0;j<len;j++){
    const r=rgb[3*j], g=rgb[3*j+1], b=rgb[3*j+2];
    const y=.299*r+.587*g+.114*b;
    p[j]=Math.round(y); cb[j]=b-y; cr[j]=r-y;
  }
  const high=[], ch=[]; let edge=0;
  for(let y=3;y<103;y++)for(let x=3;x<103;x++){
    const i=y*106+x;
    high.push(Math.abs(4*p[i]-p[i-1]-p[i+1]-p[i-106]-p[i+106]));
    const lcb=Math.abs(4*cb[i]-cb[i-1]-cb[i+1]-cb[i-106]-cb[i+106]);
    const lcr=Math.abs(4*cr[i]-cr[i-1]-cr[i+1]-cr[i-106]-cr[i+106]);
    ch.push(.5*(lcb+lcr));
    edge+=Math.max(0,Math.hypot(p[i+1]-p[i-1],p[i+106]-p[i-106])-16);
  }
  high.sort((a,b)=>a-b); ch.sort((a,b)=>a-b);
  return {...peaks(p),noise:round(high[5000]/3.016),chroma:round(ch[5000]/3.016),edge:edge/10000};
}
export async function quality(file,points,reference,{allowCropped=false}={}){
  const {width,height}=await sharp(file).metadata();
  const resized=Boolean(reference&&(width!==reference.width||height!==reference.height));
  if(resized&&!allowCropped)throw Error('尺寸不一致');
  const ref=allowCropped?null:reference;
  const geometry=allowCropped?{cropped:true,delta:null,retained:null}:{};
  if(Math.min(width,height)<106)return {width,height,warnings:['样区不足'],...geometry};
  const shadow=await sample(file,width,height,points.shadow);
  const detail=await sample(file,width,height,points.detail);
  const warnings=[];
  if(allowCropped||!points.flat)warnings.push('暗部样区可能有纹理');
  const delta=ref?round(shadow.mean-ref.shadow.mean):0;
  const retained=ref?.detail.edge>.05?Math.round(100*detail.edge/ref.detail.edge):null;
  if(Math.abs(delta)>3)warnings.push('亮度变化，噪声数值不可直接比较');
  if(retained!==null&&retained<80)warnings.push('边缘减弱，检查涂抹');
  if(retained>120)warnings.push('反差增强，检查白边');
  if(ref?.shadow?.chroma!=null&&shadow.chroma>ref.shadow.chroma+1.2)warnings.push('暗部彩噪升高，建议复核');
  if(shadow.mean<10)warnings.push('暗部接近纯黑');
  return {width,height,shadow,detail,delta,retained,warnings,...geometry};
}
export async function inspectPatch(file,point,referenceFile,{allowCropped=false}={}){
  if(!Array.isArray(point)||point.length!==2||!point.every(n=>Number.isFinite(n)&&n>=0&&n<=1))
    throw Error('样区坐标无效');
  const {width,height}=await sharp(file).metadata();
  if(Math.min(width,height)<106)throw Error('图像尺寸不足 106 像素');
  let base;
  if(allowCropped){
    const current=await sample(file,width,height,point);
    return {x:point[0],y:point[1],cropped:true,base:null,current,delta:null,retained:null,
      warnings:current.mean<10?['该区域接近纯黑']:[]};
  }
  if(referenceFile&&referenceFile!==file){
    const rm=await sharp(referenceFile).metadata();
    if(rm.width!==width||rm.height!==height)throw Error('尺寸不一致');
    base=await sample(referenceFile,width,height,point);
  }
  const current=await sample(file,width,height,point);
  if(!base)base=current;
  const warnings=[];
  const delta=round(current.mean-base.mean);
  const retained=base.edge>.05?Math.round(100*current.edge/base.edge):null;
  if(Math.abs(delta)>3)warnings.push('亮度变化，噪声数值不可直接比较');
  if(retained!==null&&retained<80)warnings.push('边缘减弱，检查涂抹');
  if(retained>120)warnings.push('反差增强，检查白边');
  if(current.chroma>base.chroma+1.2)warnings.push('彩噪升高，建议复核');
  if(current.mean<10)warnings.push('该区域接近纯黑');
  return {x:Math.round(point[0]*1000)/1000,y:Math.round(point[1]*1000)/1000,base,current,delta,retained,warnings};
}
