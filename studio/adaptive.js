// Contrast floors in 16-bit sRGB code values. These are starting points for
// comparing candidates, not a camera noise model or a semantic classifier.
const floors = {
  general:1350, airshow:1180, portrait:1850, overcast:1450, landscape:1200,
  night:1800, astro:1050, architecture:1250, wildlife:880, macro:760
};
const luma = (rgb,i) => (rgb[i]+2*rgb[i+1]+rgb[i+2])*.25;
const unit = x => Math.max(0,Math.min(1,x));

// A narrow bright or dark line has matching samples on its tangent,
// with both normal neighbours on the other side of its intensity.
function ridge(y,a,b,c,d) {
  if((y-c)*(y-d)<=0)return 0;
  return Math.min(Math.abs(y-c),Math.abs(y-d))-Math.abs(y-a)-Math.abs(y-b);
}

// The caller supplies an interior pixel and a row stride in RGB components.
export function detailWeight(rgb,i,stride,genre) {
  const y=luma(rgb,i),n=luma(rgb,i-stride),s=luma(rgb,i+stride);
  const w=luma(rgb,i-3),e=luma(rgb,i+3);
  const nw=luma(rgb,i-stride-3),ne=luma(rgb,i-stride+3);
  const sw=luma(rgb,i+stride-3),se=luma(rgb,i+stride+3);
  const axis=Math.max(ridge(y,n,s,w,e),ridge(y,w,e,n,s));
  const diagonal=Math.max(ridge(y,nw,se,ne,sw),ridge(y,ne,sw,nw,se));
  const gx=(ne+2*e+se)-(nw+2*w+sw),gy=(sw+2*s+se)-(nw+2*n+ne);
  const edge=Math.sqrt(gx*gx+gy*gy)*.25;
  const lo=Math.min(n,s,w,e,nw,ne,sw,se),hi=Math.max(n,s,w,e,nw,ne,sw,se);
  const spike=Math.max(0,y-hi,lo-y);
  const coherent=1-spike/(hi-lo+spike+1);
  const floor=floors[genre]*(1+.55*unit(1-y/16000));
  const edgeGain=genre==='architecture'?1.3:genre==='airshow'?1.15:1;
  const lineGain=genre==='wildlife'?1.4:genre==='macro'?1.25:1;
  const response=coherent*Math.max(edge*edgeGain,Math.max(axis,diagonal)*lineGain);
  let keep=unit((response-floor*.55)/(1.8*floor));
  // A compact point with a fading shoulder on several sides is different
  // from a lone extreme. A single frame cannot establish a star's identity.
  if(genre==='astro'){
    const sky=(nw+ne+sw+se)*.25;
    const peak=y-sky;
    const shoulder=(n+s+w+e)*.25-sky;
    if(peak>0 && shoulder>peak*.08 && Math.min(n,s,w,e)>sky+peak*.04)
      keep=Math.max(keep,unit((peak-450)/2000)*unit(shoulder/550));
  }
  return keep;
}
