// Shared by the browser preview (RGBA8) and the full-resolution worker (RGB16).
export const presets={
  natural:['自然通透',{exposure:10,contrast:8,highlights:-10,shadows:8,vibrance:12}],
  airshow:['航展背光',{exposure:8,contrast:7,highlights:-30,shadows:28,blacks:-6,blue:-6}],
  overcast:['阴天提亮',{exposure:25,temperature:5,contrast:10,shadows:12,whites:6,vibrance:16}],
  portrait:['自然人像',{exposure:12,temperature:6,tint:3,shadows:10,highlights:-12,orange:-7,vibrance:6}],
  landscape:['风景层次',{contrast:16,shadows:14,highlights:-18,vibrance:20,green:-6,blue:6}],
  sunset:['日落暖调',{temperature:18,tint:6,highlights:-22,contrast:10,orange:10,blue:-10}],
  night:['夜景霓虹',{temperature:-9,tint:6,contrast:10,shadows:8,highlights:-25,vibrance:20,red:-8}],
  astro:['星空银河',{contrast:7,highlights:-18,shadows:4,blacks:-3,vibrance:6}],
  architecture:['建筑空间',{contrast:9,highlights:-24,shadows:12,whites:3,vibrance:4}],
  wildlife:['鸟类与野生动物',{highlights:-20,shadows:9,contrast:5,vibrance:8,green:-4}],
  macro:['微距生态',{highlights:-25,shadows:6,contrast:3,vibrance:5,red:-3}],
  'high-key':['清透高调',{exposure:30,contrast:-7,shadows:18,whites:8,saturation:-10}],
  film:['柔和胶片',{temperature:9,contrast:-5,blacks:18,highlights:-18,green:-16,blue:-14,saturation:-8}],
  mono:['黑白光影',{mono:100,contrast:21,highlights:-14,blacks:-10}]
};

// Curated master-inspired color signatures (pure mathematical recipes; never overwrite user base).
export const masterLooks={
  leiter:['莱特 · 雨雾暖青',{contrast:-6,highlights:-16,shadows:14,curveDarks:-10,curveLights:8,fade:18,temperature:12,vibrance:8,saturation:-10,hueRed:8,hueGreen:-18,hueBlue:-14,red:10,green:-16,blue:-12,shadowHue:198,shadowSat:24,highlightHue:42,highlightSat:22,colorBalance:-10}],
  fanho:['何藩 · 鎏金光影',{contrast:24,highlights:-18,shadows:-22,blacks:-14,curveShadows:-18,curveLights:14,temperature:10,saturation:-28,orange:12,blue:-22,lumBlue:-18,shadowHue:215,shadowSat:16,highlightHue:38,highlightSat:28,colorBalance:12}],
  kodachrome:['柯达克罗姆 · 经典纪实',{contrast:16,highlights:-14,shadows:6,blacks:-8,curveDarks:-8,curveLights:10,temperature:8,vibrance:14,hueRed:-6,hueYellow:-10,hueGreen:-14,hueCyan:12,red:14,yellow:6,green:-14,blue:8,lumRed:-8,lumBlue:-12,shadowHue:205,shadowSat:10,highlightHue:44,highlightSat:12}],
  teal_amber:['电影感 · 青橙分离',{contrast:14,highlights:-20,shadows:12,curveShadows:8,curveDarks:-10,curveLights:10,fade:8,vibrance:10,hueYellow:-18,hueGreen:-26,hueCyan:-12,hueBlue:-16,orange:12,green:-22,cyan:14,lumOrange:8,lumBlue:-14,shadowHue:196,shadowSat:32,highlightHue:34,highlightSat:26}],
  emerald_night:['夜色 · 翠金电影',{contrast:12,highlights:-24,shadows:10,curveDarks:-12,fade:10,temperature:-6,tint:-8,vibrance:14,hueYellow:-14,hueGreen:22,hueCyan:-14,green:14,cyan:12,orange:10,shadowHue:166,shadowSat:34,highlightHue:44,highlightSat:26,colorBalance:-8}],
  moriyama:['银盐 · 高反差黑白',{mono:100,contrast:38,highlights:-10,shadows:-20,whites:16,blacks:-24,curveShadows:-22,curveDarks:-16,curveLights:18,curveHighlights:10,lumRed:10,lumBlue:-20}]
};

export const CROP_ASPECTS=[null,3/2,16/9,4/5,1,4/3,2/3];
export const HSL_BANDS=['red','orange','yellow','green','cyan','blue','purple','magenta'];
const cap=s=>s[0].toUpperCase()+s.slice(1);

export const groups=[
  ['光线',{exposure:'曝光',contrast:'对比度',highlights:'高光',shadows:'阴影',whites:'白色色阶',blacks:'黑色色阶'}],
  ['曲线',{curveHighlights:'曲线高光',curveLights:'曲线亮调',curveDarks:'曲线暗调',curveShadows:'曲线阴影',fade:'胶片褪色'}],
  ['色彩',{temperature:'冷暖',tint:'色调',vibrance:'自然饱和度',saturation:'饱和度',mono:'黑白混合',shadowHue:'暗部色相',shadowSat:'暗部着色',highlightHue:'亮部色相',highlightSat:'亮部着色',colorBalance:'冷暖平衡'}],
  ['HSL',{
    hueRed:'红·色相',hueOrange:'橙·色相',hueYellow:'黄·色相',hueGreen:'绿·色相',hueCyan:'青·色相',hueBlue:'蓝·色相',huePurple:'紫·色相',hueMagenta:'洋红·色相',
    red:'红',orange:'橙',yellow:'黄',green:'绿',cyan:'青',blue:'蓝',purple:'紫',magenta:'洋红',
    lumRed:'红·明度',lumOrange:'橙·明度',lumYellow:'黄·明度',lumGreen:'绿·明度',lumCyan:'青·明度',lumBlue:'蓝·明度',lumPurple:'紫·明度',lumMagenta:'洋红·明度'
  }],
  ['裁切与拉直',{straighten:'水平拉直',cropAspect:'裁切比例',cropZoom:'画面缩放',cropX:'水平偏移',cropY:'垂直偏移'}]
];

const GEOM_KEYS=new Set(['straighten','cropAspect','cropZoom','cropX','cropY']);
const ranges=Object.fromEntries(groups.flatMap(([,labels])=>Object.keys(labels).map(k=>[k,
  k==='exposure'?[-200,200]:
  k==='mono'?[0,100]:
  k==='fade'?[0,60]:
  k==='shadowHue'||k==='highlightHue'?[0,360]:
  k==='shadowSat'||k==='highlightSat'?[0,100]:
  k==='straighten'?[-150,150]:
  k==='cropAspect'?[0,CROP_ASPECTS.length-1]:
  k==='cropZoom'?[0,50]:
  k==='cropX'||k==='cropY'?[-50,50]:
  [-100,100]])));

export const limits=key=>ranges[key];
export function settings(input={}){
  if(!input||Array.isArray(input)||typeof input!=='object')throw Error('调色参数无效');
  for(const [k,v] of Object.entries(input)){
    if(!Object.hasOwn(ranges,k)||!Number.isInteger(v)||v<ranges[k][0]||v>ranges[k][1])
      throw Error('调色参数超出范围');
  }
  return Object.fromEntries(Object.keys(ranges).map(k=>[k,input[k]??0]));
}

export function hasCrop(s){
  return Boolean(s&&(s.straighten||s.cropAspect||s.cropZoom||s.cropX||s.cropY));
}
export function hasTone(s){
  if(!s)return false;
  for(const [k,v] of Object.entries(s))if(!GEOM_KEYS.has(k)&&v)return true;
  return false;
}
export function hasAnyEdit(s){
  return hasTone(s)||hasCrop(s);
}

const clip=x=>Math.min(1,Math.max(0,x));
const smooth=x=>x*x*(3-2*x);

// 4-zone parametric tone curve using normalized Bernstein basis + optional matte fade.
export function evalCurve(l,s){
  const x=clip(l);
  const inv=1-x;
  const bS=x*inv*inv*inv*inv*12.20703125;
  const bD=x*x*inv*inv*inv*28.935185185;
  const bL=x*x*x*inv*inv*28.935185185;
  const bH=x*x*x*x*inv*12.20703125;
  const delta=0.0014*(bS*(s.curveShadows||0)+bD*(s.curveDarks||0)+bL*(s.curveLights||0)+bH*(s.curveHighlights||0));
  let y=clip(x+delta);
  if(s.fade){
    const lift=s.fade*0.0028;
    y=lift+y*(1-lift);
  }
  return clip(y);
}

function buildCurveLut(s){
  const N=1024;
  const lut=new Float32Array(N+1);
  let prev=0;
  for(let i=0;i<=N;i++){
    const v=evalCurve(i/N,s);
    lut[i]=Math.max(prev,v);
    prev=lut[i];
  }
  return lut;
}

// Convert hue angle (0..360 deg) into a zero-luminance Rec.709 RGB tint direction.
function hueTintVector(deg){
  const h=((deg%360)+360)%360/60;
  const x=1-Math.abs(h%2-1);
  let r=0,g=0,b=0;
  if(h<1){r=1;g=x;}
  else if(h<2){r=x;g=1;}
  else if(h<3){g=1;b=x;}
  else if(h<4){g=x;b=1;}
  else if(h<5){r=x;b=1;}
  else {r=1;b=x;}
  const y=0.2126*r+0.7152*g+0.0722*b;
  return [r-y,g-y,b-y];
}

// Compute the largest zero-black-corner crop rectangle inside a rotated (width x height) image.
export function computeCropBox(origW,origH,s,rotW,rotH){
  const deg=(s?.straighten||0)/10;
  const rad=Math.abs(deg)*Math.PI/180;
  const cos=Math.cos(rad), sin=Math.sin(rad);
  const rw=rotW??Math.round(origW*cos+origH*sin);
  const rh=rotH??Math.round(origW*sin+origH*cos);
  const aspect=CROP_ASPECTS[s?.cropAspect||0]||(origW/Math.max(1,origH));
  // Keep the interpolation footprint and integer centering clear of the black fill.
  const inset=deg?3:0;
  const safeW=Math.max(1,origW-2*inset), safeH=Math.max(1,origH-2*inset);
  const maxH=Math.min(safeW/(aspect*cos+sin),safeH/(aspect*sin+cos));
  const maxW=aspect*maxH;
  const scale=1-(s?.cropZoom||0)/100;
  const cropW=Math.max(1,Math.min(rw,Math.floor(maxW*scale)));
  const cropH=Math.max(1,Math.min(rh,Math.floor(maxH*scale)));
  const slack1=Math.max(0,safeW-(cropW*cos+cropH*sin))/2;
  const slack2=Math.max(0,safeH-(cropW*sin+cropH*cos))/2;
  const maxDx=Math.min(slack1/Math.max(cos,1e-6),sin>1e-6?slack2/sin:Infinity);
  const maxDy=Math.min(slack2/Math.max(cos,1e-6),sin>1e-6?slack1/sin:Infinity);
  let dx=((s?.cropX||0)/50)*(Number.isFinite(maxDx)?maxDx:0);
  let dy=((s?.cropY||0)/50)*(Number.isFinite(maxDy)?maxDy:0);
  const u1=Math.abs(dx)*cos+Math.abs(dy)*sin;
  const u2=Math.abs(dx)*sin+Math.abs(dy)*cos;
  const k=Math.min(1,u1>1e-6?slack1/u1:1,u2>1e-6?slack2/u2:1);
  dx*=k; dy*=k;
  const left=Math.max(0,Math.min(rw-cropW,Math.round(rw/2-cropW/2+dx)));
  const top=Math.max(0,Math.min(rh-cropH,Math.round(rh/2-cropH/2+dy)));
  return {left,top,width:cropW,height:cropH,angle:deg,rotW:rw,rotH:rh};
}

const INV_SQRT3=1/Math.sqrt(3);

export function transform(pixels,stride,s){
  if(!hasTone(s))return;
  const max=pixels.BYTES_PER_ELEMENT===2?65535:255;
  const gain=2**(s.exposure/220);
  const red=gain*(1+s.temperature*.002+s.tint*.0008);
  const green=gain*(1-s.tint*.0016);
  const blue=gain*(1-s.temperature*.002+s.tint*.0008);
  const satBands=[s.red,s.orange,s.yellow,s.green,s.cyan,s.blue,s.purple,s.magenta,s.red];
  const hueBands=[s.hueRed,s.hueOrange,s.hueYellow,s.hueGreen,s.hueCyan,s.hueBlue,s.huePurple,s.hueMagenta,s.hueRed];
  const lumBands=[s.lumRed,s.lumOrange,s.lumYellow,s.lumGreen,s.lumCyan,s.lumBlue,s.lumPurple,s.lumMagenta,s.lumRed];
  const hasSat=satBands.some(Boolean);
  const hasHue=hueBands.some(Boolean);
  const hasLum=lumBands.some(Boolean);
  const selective=hasSat||hasHue||hasLum;
  const hasCurve=Boolean(s.curveHighlights||s.curveLights||s.curveDarks||s.curveShadows||s.fade);
  const curveLut=hasCurve?buildCurveLut(s):null;
  const hasSplit=Boolean(s.shadowSat||s.highlightSat);
  const shVec=hasSplit&&s.shadowSat?hueTintVector(s.shadowHue||0):null;
  const hiVec=hasSplit&&s.highlightSat?hueTintVector(s.highlightHue||0):null;
  const splitMid=0.5-(s.colorBalance||0)*0.0025;
  const shAmt=(s.shadowSat||0)*0.0016;
  const hiAmt=(s.highlightSat||0)*0.0016;
  const mono=1-s.mono/100, sat=1+s.saturation/100;

  for(let i=0;i<pixels.length;i+=stride){
    const r=pixels[i]*red/max,g=pixels[i+1]*green/max,b=pixels[i+2]*blue/max;
    const y=.2126*r+.7152*g+.0722*b, l=clip(y);
    const high=smooth(clip((l-.38)*2)),low=smooth(clip((.62-l)*2));
    const contrast=(l-.45)*l*(1-l)*s.contrast*.024;
    let level=y+contrast+high*s.highlights*.00155+low*s.shadows*.00155+
      l*l*l*s.whites*.0015+(1-l)**3*s.blacks*.0015;
    if(curveLut){
      const cl=clip(level)*1024;
      const idx=Math.min(1023,Math.floor(cl));
      const frac=cl-idx;
      level=curveLut[idx]+(curveLut[idx+1]-curveLut[idx])*frac;
    }
    const hi=Math.max(r,g,b),lo=Math.min(r,g,b),chroma=hi-lo;
    let satMix=0, hueMix=0, lumMix=0;
    if(selective&&chroma>.0001){
      let h=hi===r?(g-b)/chroma:hi===g?2+(b-r)/chroma:4+(r-g)/chroma;
      if(h<0)h+=6;
      const index=h<1?h*2:h<4?h+1:h<5?(h-4)*2+5:h+2;
      // The final hue interval runs from magenta (5) back to red (6).
      const j=Math.min(7,Math.floor(index));
      const w=smooth(index-j);
      if(hasSat)satMix=(satBands[j]+(satBands[j+1]-satBands[j])*w)/100;
      if(hasHue)hueMix=(hueBands[j]+(hueBands[j+1]-hueBands[j])*w)/100;
      if(hasLum)lumMix=(lumBands[j]+(lumBands[j+1]-lumBands[j])*w)/100;
    }
    if(lumMix){
      const satW=clip(chroma/(hi+.04));
      const cl=clip(level);
      level+=lumMix*satW*0.22*(cl*(1-cl)*3.6+0.15);
    }
    let dr=r-y, dg=g-y, db=b-y;
    if(hueMix){
      const th=hueMix*(Math.PI/6);
      const c=Math.cos(th), sn=Math.sin(th);
      const dot=(dr+dg+db)*INV_SQRT3;
      const oneMinusC=1-c;
      const kx=(db-dg)*INV_SQRT3, ky=(dr-db)*INV_SQRT3, kz=(dg-dr)*INV_SQRT3;
      const nr=dr*c+kx*sn+INV_SQRT3*dot*oneMinusC;
      const ng=dg*c+ky*sn+INV_SQRT3*dot*oneMinusC;
      const nb=db*c+kz*sn+INV_SQRT3*dot*oneMinusC;
      const dy=.2126*nr+.7152*ng+.0722*nb;
      dr=nr-dy; dg=ng-dy; db=nb-dy;
    }
    const chromaScale=mono*sat*(1+satMix)*(1+s.vibrance*.01*(1-clip(chroma/(hi+.03)))**2);
    let outR=level+dr*chromaScale;
    let outG=level+dg*chromaScale;
    let outB=level+db*chromaScale;
    if(hasSplit){
      const cl=clip(level);
      if(shVec){
        const ws=smooth(clip(1-cl/splitMid))*smooth(clip(cl/0.04))*shAmt;
        outR+=shVec[0]*ws; outG+=shVec[1]*ws; outB+=shVec[2]*ws;
      }
      if(hiVec){
        const wh=smooth(clip((cl-splitMid)/(1-splitMid)))*smooth(clip((1-cl)/0.04))*hiAmt;
        outR+=hiVec[0]*wh; outG+=hiVec[1]*wh; outB+=hiVec[2]*wh;
      }
    }
    pixels[i]=Math.round(clip(outR)*max);
    pixels[i+1]=Math.round(clip(outG)*max);
    pixels[i+2]=Math.round(clip(outB)*max);
  }
}

// Estimate a gentle exposure correction from the ungraded preview.
export function autoLight(rgba){
  const bins=new Uint32Array(256);
  for(let i=0;i<rgba.length;i+=4)bins[Math.round(.2126*rgba[i]+.7152*rgba[i+1]+.0722*rgba[i+2])]++;
  function quantile(f){
    let count=0;
    for(let i=0;i<256;i++)if((count+=bins[i])>=f*rgba.length/4)return i;
    return 255;
  }
  const median=quantile(.5), hi=quantile(.99),lo=quantile(.08);
  const exposure=Math.max(-55,Math.min(55,Math.round(120*Math.log2(117/Math.max(median,1))),
    Math.round(220*Math.log2(250/Math.max(hi,1)))+8));
  return {exposure,shadows:Math.max(0,Math.min(22,Math.round((45-lo)*.55))),
    highlights:Math.min(0,Math.round((225-hi)*.6))};
}
export const hslKey=(axis,band)=>axis==='sat'?band:axis+cap(band);
