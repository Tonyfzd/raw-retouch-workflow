import { join } from 'node:path';
import { mkdir,writeFile } from 'node:fs/promises';
import { base, config, servers } from './clients.js';

// Preserve the original two-file interface.
const services = await servers(undefined,process.argv[2]);
const folder = join(base,'work','config');
await mkdir(folder,{recursive:true});
await writeFile(join(folder,'config.toml'),config('codex',services));
await writeFile(join(folder,'mcp_config.json'),config('generic',services));
console.log(folder);
