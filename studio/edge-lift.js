// Equal increments preserve channel differences. Skip flat areas, impulses,
// and local extrema. Never move past the neighbouring luminance range.
function luma(rgb,i) {
  return (rgb[i]+2*rgb[i+1]+rgb[i+2])/4;
}

export function edgeLift(rgb,i,stride,strength) {
  const y=luma(rgb,i);
  const n=luma(rgb,i-stride), s=luma(rgb,i+stride);
  const w=luma(rgb,i-3), e=luma(rgb,i+3);
  const lo=Math.min(n,s,w,e), hi=Math.max(n,s,w,e);
  if(y<=lo || y>=hi)return 0;
  const contrast=hi-lo;
  const threshold=y<8192 ? 2100 : 1150;
  if(contrast<=threshold || Math.max(Math.abs(e-w),Math.abs(s-n))<contrast*.65)return 0;
  const detail=y-(n+s+w+e)/4;
  if(Math.abs(detail)<200)return 0;
  const gain=Math.min(1,(contrast-threshold)/4096);
  const limit=strength*640;
  const delta=detail*strength*.22*gain;
  const r=rgb[i],g=rgb[i+1],b=rgb[i+2];
  return Math.max(-limit,lo-y,-Math.min(r,g,b),
    Math.min(limit,hi-y,65535-Math.max(r,g,b),delta));
}
