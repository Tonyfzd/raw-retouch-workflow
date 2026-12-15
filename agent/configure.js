import { mkdir, writeFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const base = dirname(import.meta.dirname);
const folder = join(base,'work','config');
const photos = join(base,'work','photos');
await mkdir(folder,{recursive:true});
await mkdir(photos,{recursive:true});
const env = {RETOUCH_ROOT:photos};
if (process.env.RETOUCH_MODEL) env.RETOUCH_MODEL = await realpath(process.env.RETOUCH_MODEL);
if (process.env.RETOUCH_PHOTOSHOP === '1') env.RETOUCH_PHOTOSHOP = '1';
const mcpServers = {
  raw_retouch: {command:process.execPath,args:[join(base,'agent','server.js')],env}
};
if (process.argv[2]) {
  mcpServers.lightroom = {
    command:await realpath(resolve(process.argv[2])),args:['stdio'],
    env:{LIGHTROOM_MCP_TOOLSETS:'all'}
  };
}
const toml = Object.entries(mcpServers).map(([key,server]) => [
  '[mcp_servers.'+key+']',
  'command = '+JSON.stringify(server.command),
  'args = '+JSON.stringify(server.args),
  '[mcp_servers.'+key+'.env]',
  ...Object.entries(server.env).map(([k,v]) => k+' = '+JSON.stringify(v))
].join('\n')).join('\n\n');
await writeFile(join(folder,'config.toml'),toml+'\n');
await writeFile(join(folder,'mcp_config.json'),JSON.stringify({mcpServers},null,2)+'\n');
console.log(folder);
