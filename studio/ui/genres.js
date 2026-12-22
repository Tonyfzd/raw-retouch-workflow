// Soft review thresholds, not a quality score or a delivery decision.
export const genres = {
  general:   { maxDelta:3, minEdge:80, maxEdge:120, maxChromaDelta:1.2 },
  astro: { maxDelta:2, minEdge:92, maxEdge:110, maxChromaDelta:0.7 },
  architecture: { maxDelta:3, minEdge:92, maxEdge:108, maxChromaDelta:1 },
  wildlife: { maxDelta:3, minEdge:93, maxEdge:112, maxChromaDelta:0.9 },
  macro: { maxDelta:2, minEdge:94, maxEdge:109, maxChromaDelta:0.8 },
  airshow:   { maxDelta:3, minEdge:90, maxEdge:115, maxChromaDelta:1 },
  portrait:  { maxDelta:3, minEdge:85, maxEdge:110, maxChromaDelta:1 },
  overcast:  { maxDelta:4, minEdge:82, maxEdge:115, maxChromaDelta:1.2 },
  landscape: { maxDelta:3, minEdge:90, maxEdge:118, maxChromaDelta:1.2 },
  night:     { maxDelta:2, minEdge:78, maxEdge:112, maxChromaDelta:0.8 }
};
export function reviewQa(genre,qa,baseline){
  if(!Object.hasOwn(genres,genre))throw Error('Unknown QA genre');
  const limits=genres[genre], flags=[], unavailable=[];
  if(qa.cropped)return {genre,limits,flags,unavailable:['luma','edge','chroma'],chromaDelta:null};
  const current=qa.current??qa.shadow, original=qa.base??baseline?.shadow;
  const chromaDelta=Number.isFinite(current?.chroma)&&Number.isFinite(original?.chroma)
    ? Math.round((current.chroma-original.chroma)*100)/100 : null;
  const {delta,retained}=qa;
  if(!Number.isFinite(delta))unavailable.push('luma');
  else if(Math.abs(delta)>limits.maxDelta)flags.push('luma');
  if(!Number.isFinite(retained))unavailable.push('edge');
  else if(retained<limits.minEdge)flags.push('soft');
  else if(retained>limits.maxEdge)flags.push('halo');
  if(chromaDelta===null)unavailable.push('chroma');
  else if(chromaDelta>limits.maxChromaDelta)flags.push('chroma');
  return {genre,limits,flags,unavailable,chromaDelta};
}
