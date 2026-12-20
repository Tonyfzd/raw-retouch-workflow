import http from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, realpath, readFile, statfs } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { execFile } from 'node:child_process';
import sharp from 'sharp';
import { startBridge, clearBridge, matchToken, handleStudio } from './bridge.js';
import { renderJpeg } from './frame.js';
import { WATERMARK_POSITIONS } from './delivery.js';
import { BRAND_IDS, cleanLabel } from './ui/brands.js';
import { canConvert } from './recovery.js';
import { capabilities } from './engines.js';
import { installed } from '../subject/model.js';
import { Book, supported } from './book.js';
import { ProfileStore } from './profile.js';
import { samples } from './demo.js';
import { inspectPatch } from './vision.js';
import { checkZProcess } from '../src/zprocess.js';

function openBrowser(url){
  const [bin,args]=process.platform==='win32'?['rundll32.exe',['url.dll,FileProtocolHandler',url]]:
    [process.platform==='darwin'?'open':'xdg-open',[url]];
  execFile(bin,args,{windowsHide:true},()=>{});
}

const ui=join(import.meta.dirname,'ui');
async function body(req){
  let text='';
  req.setEncoding('utf8');
  for await(const chunk of req){
    text+=chunk;
    if(text.length>2_000_000)throw Error('请求过大');
  }
  return JSON.parse(text);
}
async function rawBody(req,limit=4*1024*1024){
  const chunks=[]; let total=0;
  for await(const chunk of req){
    total+=chunk.length;
    if(total>limit)throw Error('文件过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const send=(res,value)=>{res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(value));};

export async function serve(root,{port=4317,source,open=false,agent=false}={}){
  if(source)source=await realpath(source);
  let book,profiles,host,token;
  const uploads = new Map();
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    try{
      if(!host||req.headers.host!==host||req.headers.origin&&req.headers.origin!=='http://'+host||
        req.headers['sec-fetch-site']==='cross-site')throw Error('Local requests only');
      const url=new URL(req.url,'http://'+host), path=url.pathname;
      const q=key=>url.searchParams.get(key);
      if(req.method==='GET'&&['/','/app.js','/style.css','/color.js','/editor.js','/i18n.js','/reference.js','/genres.js','/recovery.js','/delivery.js','/brands.js','/xmp.js'].includes(path)){
        res.setHeader('Content-Type',({'/':'text/html','/app.js':'text/javascript','/color.js':'text/javascript','/editor.js':'text/javascript','/i18n.js':'text/javascript','/reference.js':'text/javascript','/genres.js':'text/javascript','/recovery.js':'text/javascript','/delivery.js':'text/javascript','/brands.js':'text/javascript','/xmp.js':'text/javascript','/style.css':'text/css'})[path]+'; charset=utf-8');
        return res.end(await readFile(join(ui,path==='/'?'index.htm':path.slice(1))));
      }
      const p=q('id')?book.project(q('id')):book.data.projects[0];
      if(req.method==='GET'){
        if(path==='/ping')return send(res,{app:'raw-retouch-studio'});
        if(path==='/profiles')return send(res,{profiles:profiles.list()});
        if(path==='/state'){
          if(q('rev')===String(book.data.rev)&&p?.id===q('id'))return send(res,{unchanged:true});
          return send(res,{...book.view(p),subject:installed(),converter:canConvert(),photoshop:book.photoshopAllowed,profiles:profiles.list(),watermarks:book.watermarks.list(),engines:capabilities(null),source:source&&basename(source),waifu:!!process.env.RETOUCH_MODEL});
        }
        if(path==='/cache'){
          if(!p)throw Error('请先选择项目');
          return send(res,book.cacheStats(p));
        }
        if(path==='/health'){
          const disk=await statfs(root);
          const active=await checkZProcess('guided').then(r=>r.active).catch(()=>null);
          return send(res,{active,engines:capabilities(active),free:Math.floor(disk.bavail*disk.bsize/2**30)});
        }
        if(path==='/selection'||path==='/inventory'){
          res.setHeader('Content-Disposition','attachment; filename="'+path.slice(1)+'.json"');
          return send(res,path==='/selection'?book.selection(p):book.inventory(p));
        }
        if(path==='/qa'){
          if(!p)throw Error('请先选择项目');
          const f=p.items.find(x=>x.id===Number(q('f')));
          const v=f&&Object.hasOwn(f.versions,q('v'))?f.versions[q('v')]:null;
          const base=f?.versions.original;
          if(!v||!base)throw Error('无此版本');
          if(!q('x')?.trim()||!q('y')?.trim())throw Error('样区坐标无效');
          return send(res,await inspectPatch(v.file,[Number(q('x')),Number(q('y'))],base.file));
        }
        if(path==='/delivery-preview'){
          const frame=p?.items.find(x=>x.id===Number(q('f')));
          if(!frame||!frame.delivery||frame.mark!=='edit'||frame.delivery.sha256!==q('v')||
            !book.inventory(p).some(r=>r.id===frame.id&&r.ready))throw Error('Export this pick first');
          const border=q('border')==='1', info=border&&q('info')==='1';
          const rawIcon=q('brandIcon')||'auto';
          const brandIcon=info&&BRAND_IDS.includes(rawIcon)?rawIcon:'auto';
          const cameraLabel=info?cleanLabel(q('cameraLabel')||'',64):'';
          let watermark=null;
          const wmId=q('wm');
          if(wmId){
            const asset=book.watermarks.get(wmId);
            const rawPos=q('wmPos')||'bottom-right';
            const position=WATERMARK_POSITIONS.includes(rawPos)?rawPos:'bottom-right';
            const scale=Math.min(40,Math.max(6,Math.round(Number(q('wmScale')||18))));
            const opacity=Math.min(100,Math.max(10,Math.round(Number(q('wmOpacity')||80))));
            watermark={file:asset.file,position,scale,opacity};
          }
          const bytes=await renderJpeg(frame.delivery.file,null,frame,{longEdge:960,border,info,brandIcon,cameraLabel,watermark});
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=120');
          return res.end(bytes);
        }
        if(path==='/photo'){
          const f=p.items.find(x=>x.id===Number(q('f')));
          const mode=q('type'),v=Object.hasOwn(f.versions,q('v'))?f.versions[q('v')]:null;
          if(mode==='candidate'&&f.candidate&&q('v')===f.candidate.info.id){
            res.setHeader('Content-Type','image/jpeg');
            return await pipeline(createReadStream(f.candidate.version.preview),res);
          }
          if(mode==='mask'&&v?.qa.subject){
            res.setHeader('Content-Type','image/png');
            res.setHeader('Cache-Control','no-store');
            return await pipeline(createReadStream(join(dirname(v.file),'subject.png')),res);
          }
          if(mode==='master'&&v?.qa.grade){
            res.setHeader('Content-Type','image/tiff');
            res.setHeader('Content-Disposition','attachment; filename="ShibaRAW-'+f.id+'-'+q('v')+'.tif"');
            return await pipeline(createReadStream(v.file),res);
          }
          if(mode==='crop'&&v){
            const {width,height}=v.qa;
            const w=Math.min(width,850),h=Math.min(height,650);
            const at=(key,total,size)=>Math.min(total-size,Math.max(0,Math.round(Number(q(key))*total-size/2)));
            const crop=await sharp(v.file).extract({width:w,height:h,left:at('x',width,w),top:at('y',height,h)}).png().toBuffer();
            res.setHeader('Content-Type','image/png');return res.end(crop);
          }
          const file=mode==='thumb'?f.thumb:mode==='view'?(v?.preview||f.preview):mode==='final'?f.delivery?.file:null;
          if(!file)throw Error('无此图像');
          if(mode==='final')res.setHeader('Content-Disposition','attachment; filename="image-'+f.id+'.jpg"');
          res.setHeader('Content-Type','image/jpeg');
          res.setHeader('Cache-Control','private, max-age=3600');
          return await pipeline(createReadStream(file),res);
        }
      }
      if(req.method!=='POST'||req.headers['x-studio']!=='local'||req.headers.origin!=='http://'+host)throw Error('Invalid local action');
      if(path==='/agent'){
        if(!token||!matchToken(req.headers['x-studio-session'],token))throw Error('Studio bridge disabled or session expired');
        return send(res,handleStudio(book,await body(req)));
      }
      if(path==='/recover'){
        if(!p||!q('id'))throw Error('Select a project');
        const op=q('op');
        const candidate=await book.recover(p,q('job'),op,q('candidate'),op==='manual'?req:null);
        void book.drain();
        return send(res,{candidate});
      }
      if(path==='/watermark'){
        const name=q('name')||'watermark.png';
        const buf=await rawBody(req,4*1024*1024);
        const watermark=await book.watermarks.save(name,buf);
        book.save();
        return send(res,{watermark,watermarks:book.watermarks.list()});
      }
      if(path==='/file'){
        const name=q('name'),size=Number(req.headers['content-length']);
        if(!p||!name||name.length>255||/[\\\/:\x00-\x1f]/.test(name)||!supported(name)||!size||size>2**30)
          throw Error('仅支持 1 GiB 以内的单张照片');
        book.assertEditable(p);
        const file=join(root,p.id,randomUUID()+extname(name));
        uploads.set(p,(uploads.get(p)??0)+1);
        try{
          await pipeline(req,createWriteStream(file,{flags:'wx'}));
          book.add(p,[{file,name}]);void book.drain();return send(res,{ok:true});
        }finally{
          const remaining=uploads.get(p)-1;
          if(remaining)uploads.set(p,remaining);
          else uploads.delete(p);
        }
      }
      if(path!=='/action')throw Error('Unknown route');
      const a=await body(req);
      let project=p;
      if(a.op==='create'){
        project=book.create(a.name);
      }else if(a.op==='demo'){
        project=book.create('山间暮色 · 合成练习');
        book.add(project,await samples(join(root,project.id,'samples')));
      }else if(a.op==='source'&&source){
        const files=(await readdir(source,{withFileTypes:true})).filter(e=>e.isFile()&&supported(e.name))
          .map(e=>({name:e.name,file:join(source,e.name)})).sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
        if(!files.length)throw Error('指定文件夹内没有支持的照片');
        project=book.create(basename(source));book.add(project,files);
      }else if(a.op==='saveProfile'){
        const saved=profiles.save(a.profile||a);
        book.save();
        return send(res,{id:project?.id||'',profile:saved});
      }else if(a.op==='deleteProfile'){
        profiles.remove(a.profileId);
        book.save();
        return send(res,{id:project?.id||''});
      }else if(a.op==='deleteWatermark'){
        book.watermarks.remove(a.watermarkId);
        book.save();
        return send(res,{id:project?.id||''});
      }else if(a.op==='deleteProject'){
        if(!a.target)throw Error('请先选择项目');
        if(uploads.has(book.project(a.target)))throw Error('请等待项目文件上传完成');
        const next=await book.deleteProject(a.target);
        void book.drain();
        return send(res,{id:next});
      }else if(a.op==='clearCache'){
        if(!p)throw Error('请先选择项目');
        if(uploads.has(p))throw Error('请等待项目文件上传完成');
        const cleaned=await book.clearCache(p);
        return send(res,{id:p.id,...cleaned});
      }else if(a.op==='reveal'&&process.platform==='win32'){
        const dir=p.batches[0]?.dir;
        if(!dir)throw Error('请先完成交付');
        execFile('explorer.exe',[dir],{windowsHide:true},()=>{});
      }else if(a.op==='revealPs'&&process.platform==='win32'){
        const frame=p?.items.find(x=>x.id===Number(a.frame));
        const selected=frame?.versions?.[a.version];
        const base=selected?.qa?.grade ? frame.versions[selected.qa.grade.base] : selected;
        const dir=base?.qa?.psReturn ? dirname(base.file) : frame?.photoshop?.dir;
        if(!dir)throw Error('请先生成 Photoshop 分层文件');
        execFile('explorer.exe',[dir],{windowsHide:true},()=>{});
      }else {
        if(!q('id'))throw Error('请先选择项目');
        book.action(p,a);
      }
      void book.drain();
      send(res,{id:project.id});
    }catch(e){
      if(res.headersSent)return res.destroy();
      res.statusCode=400;send(res,{error:e.message});
    }
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(port,'127.0.0.1',ok));
  try{
    book=new Book(root);
    profiles=new ProfileStore(root);
    if(agent)token=await startBridge(server,root);
    else await clearBridge(root);
    host='127.0.0.1:'+server.address().port;
    void book.drain();
    const url='http://'+host;
    if(open)openBrowser(url);
    return {server,book,profiles,url};
  }catch(e){server.close();throw e;}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const {values}=parseArgs({options:{source:{type:'string'},open:{type:'boolean'},agent:{type:'boolean'}}});
  const root=resolve(import.meta.dirname,'../work/studio');
  serve(root,values).then(({server,url})=>{
    console.log('ShibaRAW — AI Photography Workflow  ·  '+url+'  ·  Ctrl+C 停止服务');
    for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>server.close());
  })
    .catch(async e=>{
      if(values.open&&!values.agent&&!values.source&&e.code==='EADDRINUSE'){
        const url='http://127.0.0.1:4317';
        const info=await fetch(url+'/ping',{redirect:'error',signal:AbortSignal.timeout(2000)})
          .then(res=>res.json()).catch(()=>null);
        if(info?.app==='raw-retouch-studio')return openBrowser(url);
      }
      console.error(e.code==='EADDRINUSE'?'端口 4317 已被占用，请检查已运行的工作台':e.message);process.exitCode=1;});
}
