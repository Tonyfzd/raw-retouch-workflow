// Trusted in-process adapters. Never load code, paths or commands from a recipe.
import { join, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { prepare, compose16 } from '../src/prepare.js';
import { zProcess } from '../src/zprocess.js';

function smooth(id){
  return {
    id, provider:id==='waifu2x'?'waifu2x':'local',
    available:({model})=>id!=='waifu2x'||!!model&&isAbsolute(model),
    async run({input,dir,model}){
      await prepare(input,dir,id==='waifu2x'?model:undefined);
      const file=id==='refine'?await compose16(dir,join(dir,'refined.tif')):join(dir,'smooth.png');
      return {file,warnings:[]};
    }
  };
}
function external(id){
  return {
    id,provider:'zprocess',
    available:({active})=>Array.isArray(active)&&(id!=='scunet'||active.some(x=>x.includes('denoise_models'))),
    async run({input,dir}){
      const report=await zProcess(input,dir,id);
      return {file:join(dir,report.tiff),warnings:report.warnings,
        denoise:{method:report.method,region:report.region,subjectConfirmed:report.region==='protect_subject'}};
    }
  };
}
const median={
  id:'median',provider:'local',available:()=>true,
  async run({input,dir}){
    const file=join(dir,'median.tif');
    await sharp(input).pipelineColourspace('rgb16').median(3).toColourspace('rgb16')
      .withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
    return {file,warnings:[]};
  }
};
const registry=[smooth('local'),smooth('refine'),median,external('guided'),external('scunet'),smooth('waifu2x')];
export const engines=['original',...registry.map(a=>a.id)];
export const localTrials=registry.filter(a=>a.provider==='local').map(a=>a.id);
export function capabilities(active,model=process.env.RETOUCH_MODEL){
  return registry.map(({id,provider,available})=>({id,provider,available:available({model,active})}));
}
export async function runEngine(id,input,dir){
  const adapter=registry.find(a=>a.id===id);
  if(!adapter)throw Error('Unknown engine');
  const model=process.env.RETOUCH_MODEL;
  if(adapter.provider==='waifu2x'&&!adapter.available({model}))throw Error('请先配置 RETOUCH_MODEL');
  // Z Process rechecks recipe and model availability immediately before rendering.
  const result=await adapter.run({input,dir,model});
  const [source,output]=await Promise.all([sharp(input).metadata(),sharp(result.file).metadata()]);
  if(output.width!==source.width||output.height!==source.height||output.depth!=='ushort'||
    output.channels!==3||output.space!=='rgb16'||(output.pages??1)!==1)
    throw Error('Expected a full-resolution 16-bit RGB image');
  return result;
}
