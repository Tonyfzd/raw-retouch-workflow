import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { checkTiff } from './prepare.js';

export const recipes = ['guided', 'scunet', 'overcast'];

const samePath = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = resolve(a), y = resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

async function connect() {
  const root = process.env.ZPROCESS_DATA_ROOT || (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(),'AppData','Local'), 'ZProcessWorkstation-win-preview')
    : join(homedir(), 'Library/Application Support/ZProcessWorkstation-preview'));
  if (!isAbsolute(root)) throw Error('ZPROCESS_DATA_ROOT must be absolute');
  let ep;
  try {
    ep = JSON.parse(await readFile(join(root, 'AI', 'endpoint.json'), 'utf8'));
  } catch {
    throw Error('Start Z Process and check ZPROCESS_DATA_ROOT');
  }
  if (typeof ep?.url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(ep.url) ||
      typeof ep.token !== 'string' || !ep.token.trim()) throw Error('Invalid Z Process endpoint');
  return async (tool, args = {}) => {
    const response = await fetch(ep.url + '/api/tools/run', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(1_800_000),
      headers:{'Content-Type':'application/json', 'X-Session-Token':ep.token},
      body:JSON.stringify({tool, args})
    }).catch(() => { throw Error('Z Process unreachable or timed out. Check the job folder before retrying.'); });
    if (!response.ok) throw Error('Z Process ' + tool + ' HTTP ' + response.status);
    return response.json();
  };
}

async function checkedRecipe(id) {
  if (!recipes.includes(id)) throw Error('Unknown Z Process recipe');
  const workflow = JSON.parse(await readFile(new URL('../workflows/zprocess/' + id + '.json',import.meta.url),'utf8'));
  const call = await connect();
  const { modules } = await call('modules.list');
  const active = modules.filter(m => m.enabled && !m.broken).map(m => m.id);
  if (id === 'scunet' && process.platform === 'win32' && !active.includes('ai_denoise_models_win'))
    throw Error('Enable the Windows AI denoise model pack and restart Z Process');
  const check = await call('workflow.check', {workflow});
  if (check.ok !== true) throw Error('Recipe rejected: ' + JSON.stringify(check.problems));
  return {call, workflow, active};
}

export async function checkZProcess(recipe) {
  const { active } = await checkedRecipe(recipe);
  return {recipe, active, ok:true};
}

// The workstation chooses filenames. Only trust regular files inside this new job.
async function jobFile(folder, file) {
  if (typeof file !== 'string' || !isAbsolute(file) || !samePath(dirname(file), folder) ||
      !(await lstat(file)).isFile() || !samePath(dirname(await realpath(file)), folder))
    throw Error('Unexpected Z Process output path');
  return file;
}

export async function zProcess(file, out, recipe) {
  const size = await checkTiff(file);
  const {call, workflow} = await checkedRecipe(recipe);
  const folder = await realpath(out);
  const result = await call('workflow.run', {
    workflow, inputs:[file], output_folder:folder, background:false
  });
  if (result.failures?.length || result.outputs?.length !== 1)
    throw Error('Z Process failed to export one frame. Inspect the job folder.');
  const output = await jobFile(folder, result.outputs[0]);
  const receipt = await jobFile(folder, result.receipt);
  const log = JSON.parse(await readFile(receipt,'utf8'));
  const row = log.results?.[0];
  if (log.originals_unchanged !== true || log.results?.length !== 1 || row.bits !== 16 ||
      !samePath(row.source, file) || !samePath(row.output, output))
    throw Error('Z Process receipt mismatch');
  const {width, height} = await checkTiff(output);
  if (size.width !== width || size.height !== height) throw Error('Z Process changed image dimensions');
  const requested = workflow.steps.find(s => s.step === 'core.denoise')?.args;
  const method = row.stats?.denoise_method ?? null;
  if (requested && (method !== requested.denoise_method || !(row.stats.denoise > 0)))
    throw Error('Requested denoiser was not confirmed in the receipt');
  const region = row.stats?.denoise_region ?? null;
  const report = {
    recipe, tiff:basename(output), receipt:basename(receipt), width, height, bits:16,
    method:requested ? method : null, region:requested ? region : null,
    warnings:requested && region !== requested.denoise_region
      ? ['Subject protection unconfirmed. Check fine edges at 100%.'] : []
  };
  await writeFile(join(folder,'zprocess.json'),JSON.stringify(report,null,2),{flag:'wx'});
  return report;
}
