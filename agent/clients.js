import { mkdir, realpath, writeFile, lstat } from 'node:fs/promises';
import { dirname, join, resolve, isAbsolute, relative, sep } from 'node:path';

export const base = dirname(import.meta.dirname);
const plugin = '.agents/plugins/raw-retouch/';
export const clients = {
  codex: '.codex/config.toml',
  antigravity: plugin+'mcp_config.json',
  claude: '.mcp.json',
  cursor: '.cursor/mcp.json',
  vscode: '.vscode/mcp.json',
  gemini: '.gemini/settings.json',
  opencode: 'opencode.json',
  desktop: 'claude_desktop_config.json',
  generic: 'mcp_config.json'
};

export async function servers(root, lightroom) {
  const photos = resolve(root || join(base,'work','photos'));
  await mkdir(photos,{recursive:true});
  const env = {RETOUCH_ROOT:await realpath(photos)};
  if (process.env.RETOUCH_STUDIO === '1') {
    env.RETOUCH_STUDIO = '1';
    if (process.env.RETOUCH_STUDIO_DIR) env.RETOUCH_STUDIO_DIR = await realpath(process.env.RETOUCH_STUDIO_DIR);
  }
  if (process.env.RETOUCH_MODEL) env.RETOUCH_MODEL = await realpath(process.env.RETOUCH_MODEL);
  if (process.env.RETOUCH_PHOTOSHOP === '1') env.RETOUCH_PHOTOSHOP = '1';
  if (process.env.RETOUCH_ZPROCESS === '1') {
    env.RETOUCH_ZPROCESS = '1';
    if (process.env.ZPROCESS_DATA_ROOT) env.ZPROCESS_DATA_ROOT = await realpath(process.env.ZPROCESS_DATA_ROOT);
  }
  const result = {
    raw_retouch: {command:process.execPath,args:[join(base,'agent','server.js')],env}
  };
  if (lightroom) result.lightroom = {
    command:await realpath(resolve(lightroom)),args:['stdio'],env:{LIGHTROOM_MCP_TOOLSETS:'all'}
  };
  return result;
}

export function config(client, services) {
  const pairs = Object.entries(services);
  if (client === 'codex') return pairs.map(([key,server]) => [
    '[mcp_servers.'+key+']',
    'command = '+JSON.stringify(server.command),
    'args = '+JSON.stringify(server.args),
    '[mcp_servers.'+key+'.env]',
    ...Object.entries(server.env).map(([k,v]) => k+' = '+JSON.stringify(v))
  ].join('\n')).join('\n\n')+'\n';
  const map = fn => Object.fromEntries(pairs.map(([name,s])=>[name,fn(s)]));
  let obj = {mcpServers:services};
  if (client === 'vscode') obj = {servers:map(s=>({type:'stdio',...s}))};
  if (client === 'opencode') obj = {mcp:map(s=>({
    type:'local', command:[s.command,...s.args], environment:s.env, enabled:true
  }))};
  return JSON.stringify(obj,null,2)+'\n';
}

export async function publish(folder,client,services,install=false) {
  if (!Object.hasOwn(clients,client)) throw Error('Unsupported client');
  const files = [[clients[client],config(client,services)]];
  if (client==='antigravity') files.push([plugin+'plugin.json',
    JSON.stringify({name:'raw-retouch',description:'Local RAW photo workflow'},null,2)+'\n']);
  if (install && ['desktop','generic'].includes(client))
    throw Error('仅生成独立片段，请在客户端中合并');
  for (const [name] of files) {
    const target = join(folder,name);
    if (install && await lstat(target).catch(e=>{if(e.code!=='ENOENT')throw e;}))
      throw Error('配置已存在，未覆盖。请合并生成的片段 '+target);
    await mkdir(dirname(target),{recursive:true});
    const sub = relative(await realpath(folder),await realpath(dirname(target)));
    if (isAbsolute(sub) || sub==='..' || sub.startsWith('..'+sep)) throw Error('配置目录越界');
  }
  for (const [name,body] of files)
    await writeFile(join(folder,name),body,{flag:install?'wx':'w'});
}
