import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUpdateManifest, checkLocalInstaller, sha256File, MAX_MANIFEST_BYTES } from '../desktop/updater.js';

const host={platform:'win32',arch:'x64'};
const current='2.0.0-beta.2';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'shiba-offline-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const filename='ShibaRAW-Setup-2.0.0-beta.2-x64.exe';
  const file=join(dir,filename);
  const json=join(dir,'update-manifest.json');
  await writeFile(file,'synthetic package');
  const artifact={...host,filename,format:'nsis-exe',...await sha256File(file)};
  const manifest=buildUpdateManifest({version:current,channel:'beta',artifacts:[artifact]});
  const save=fields=>writeFile(json,JSON.stringify({...manifest,...fields}));
  await save({});
  return {file,json,save};
}

test('Desktop check verifies matching releases and requests fresh opt-in for each rollback',async t=>{
  const {file,save}=await fixture(t);
  assert.equal((await checkLocalInstaller(file,'2.0.0-beta.1',host)).status,'update-available');
  const same=await checkLocalInstaller(file,current,host);
  assert.ok(same.verified);
  assert.equal(same.status,'up-to-date');
  const previous=()=>checkLocalInstaller(file,'2.0.0',host);
  assert.deepEqual(await previous(),{verified:false,status:'downgrade-blocked'});
  const options={...host,allowRollback:true};
  assert.equal((await checkLocalInstaller(file,'2.0.0',options)).status,'rollback-available');
  assert.equal((await previous()).verified,false);
  await save({rollbackSupported:false});
  assert.equal((await checkLocalInstaller(file,'2.0.0',options)).verified,false);
});

test('Desktop check rejects an unrelated release, wrong filename or architecture and modified bytes',async t=>{
  const {file,save}=await fixture(t);
  await assert.rejects(checkLocalInstaller(file,current,{...host,arch:'arm64'}),/matching/);
  await assert.rejects(checkLocalInstaller(file+'.bak',current,host),/matching/);
  await writeFile(file,'synthetic packagE');
  await assert.rejects(checkLocalInstaller(file,current,host),/校验失败|checksum/i);
  await save({app:'Other'});
  await assert.rejects(checkLocalInstaller(file,current,host),/ShibaRAW/);
});

test('Desktop check requires a bounded manifest alongside the selected package',async t=>{
  const {file,json}=await fixture(t);
  await writeFile(json,Buffer.alloc(MAX_MANIFEST_BYTES+1));
  await assert.rejects(checkLocalInstaller(file,current,host),/update-manifest/);
  await rm(json);
  await assert.rejects(checkLocalInstaller(file,current,host),{code:'ENOENT'});
});
