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
export const groups=[
  ['光线',{exposure:'曝光',contrast:'对比度',highlights:'高光',shadows:'阴影',whites:'白色色阶',blacks:'黑色色阶'}],
  ['色彩',{temperature:'冷暖',tint:'色调',vibrance:'自然饱和度',saturation:'饱和度',mono:'黑白混合'}],
  ['分色饱和度',{red:'红',orange:'橙',yellow:'黄',green:'绿',cyan:'青',blue:'蓝',purple:'紫',magenta:'洋红'}]
];
const ranges=Object.fromEntries(groups.flatMap(([,labels])=>Object.keys(labels).map(k=>[k,
  k==='exposure'?[-200,200]:k==='mono'?[0,100]:[-100,100]])));
export const limits=key=>ranges[key];
export function settings(input={}){
  if(!input||Array.isArray(input)||typeof input!=='object')throw Error('调色参数无效');
  for(const [k,v] of Object.entries(input)){
    if(!Object.hasOwn(ranges,k)||!Number.isInteger(v)||v<ranges[k][0]||v>ranges[k][1])
      throw Error('调色参数超出范围');
  }
  return Object.fromEntries(Object.keys(ranges).map(k=>[k,input[k]??0]));
}
const clip=x=>Math.min(1,Math.max(0,x));
const smooth=x=>x*x*(3-2*x);
export function transform(pixels,stride,s){
  if(!Object.values(s).some(Boolean))return;
  const max=pixels.BYTES_PER_ELEMENT===2?65535:255;
  const gain=2**(s.exposure/220);
  const red=gain*(1+s.temperature*.002+s.tint*.0008);
  const green=gain*(1-s.tint*.0016);
  const blue=gain*(1-s.temperature*.002+s.tint*.0008);
  const bands=[s.red,s.orange,s.yellow,s.green,s.cyan,s.blue,s.purple,s.magenta,s.red];
  const selective=bands.some(Boolean);
  const mono=1-s.mono/100, sat=1+s.saturation/100;
  for(let i=0;i<pixels.length;i+=stride){
    const r=pixels[i]*red/max,g=pixels[i+1]*green/max,b=pixels[i+2]*blue/max;
    const y=.2126*r+.7152*g+.0722*b, l=clip(y);
    const high=smooth(clip((l-.38)*2)),low=smooth(clip((.62-l)*2));
    const contrast=(l-.45)*l*(1-l)*s.contrast*.024;
    const level=y+contrast+high*s.highlights*.00155+low*s.shadows*.00155+
      l*l*l*s.whites*.0015+(1-l)**3*s.blacks*.0015;
    const hi=Math.max(r,g,b),lo=Math.min(r,g,b),chroma=hi-lo;
    let mix=0;
    if(selective&&chroma>.0001){
      let h=hi===r?(g-b)/chroma:hi===g?2+(b-r)/chroma:4+(r-g)/chroma;
      if(h<0)h+=6;
      const index=h<1?h*2:h<4?h+1:h<5?(h-4)*2+5:h+2;
      // The final hue interval runs from magenta (5) back to red (6).
      const j=Math.min(7,Math.floor(index));
      mix=(bands[j]+(bands[j+1]-bands[j])*smooth(index-j))/100;
    }
    const chromaScale=mono*sat*(1+mix)*(1+s.vibrance*.01*(1-clip(chroma/(hi+.03)))**2);
    pixels[i]=Math.round(clip(level+(r-y)*chromaScale)*max);
    pixels[i+1]=Math.round(clip(level+(g-y)*chromaScale)*max);
    pixels[i+2]=Math.round(clip(level+(b-y)*chromaScale)*max);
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
