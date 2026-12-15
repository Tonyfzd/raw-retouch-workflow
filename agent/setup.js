import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { base, clients, publish, servers } from './clients.js';

const {positionals,values} = parseArgs({
  allowPositionals:true,
  options:{install:{type:'boolean'},root:{type:'string'},lightroom:{type:'string'}}
});
const id = positionals[0] ?? 'all';
if (positionals.length>1 || (id!=='all' && !Object.hasOwn(clients,id)))
  throw Error('支持的客户端：all, '+Object.keys(clients).join(', '));
if (id==='all' && values.install) throw Error('--install 需要指定一个客户端');
if (process.env.npm_execpath && !existsSync(join(base,'node_modules'))) {
  execFileSync(process.execPath,[process.env.npm_execpath,'ci','--no-audit','--no-fund'],
    {cwd:base,stdio:'inherit'});
}
const services = await servers(values.root,values.lightroom);
const prompts = JSON.parse(await readFile(join(base,'agent','prompts.json'),'utf8'));
for (const name of id === 'all' ? Object.keys(clients) : [id]) {
  const dir = join(base,'work','clients',name);
  await publish(dir,name,services);
  await writeFile(join(dir,'PROMPT.md'),prompts.generic+'\n\n'+
    (name==='generic'?'':prompts[name]+'\n'));
  console.log(name,join(dir,clients[name]));
}
execFileSync(process.execPath,[join(base,'agent','doctor.js'),services.raw_retouch.env.RETOUCH_ROOT],{cwd:base,stdio:'inherit'});
if (values.install) {
  await publish(base,id,services,true);
  console.log('项目配置已写入',clients[id]);
} else console.log('仅生成配置和提示词，未修改客户端设置。');
