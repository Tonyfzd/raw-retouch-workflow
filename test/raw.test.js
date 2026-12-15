import {test} from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,mkdir,readFile,writeFile,readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { dng } from './fixtures/dng.js';
import { run } from '../cli.js';
import { isRaw } from '../src/raw.js';
import { clients, config, publish, servers } from '../agent/clients.js';

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(),'raw-test-'));
  t.after(()=>rm(path,{recursive:true,force:true}));
  return path;
}

test('raw sheet isolates ambiguous names and damaged files',async t=>{
  const root = await fixture(t), input = join(root,'卡一');
  await mkdir(input);
  for(const file of ['a.NEF','A.ArW','bad.cr3','notes.txt']) await writeFile(join(input,file),'invalid');
  await writeFile(join(input,'样片.dNG'),dng());
  for(const ext of ['raf','crw','srw','3fr','orf','RW2','PEF','iiq']) assert.ok(isRaw('test.'+ext));
  assert.ok(!isRaw('file.CR3.jpg'));
  const out = await run(['raw-sheet',input,join(root,'sheet')]);
  const m = JSON.parse(await readFile(join(out,'manifest.json'),'utf8'));
  assert.equal(m.total,4);
  assert.equal(m.ready,1);
  assert.equal(m.cards[0].kind,'sensor');
  assert.equal(m.skipped.flatMap(g=>g.files).length,3);
  await assert.rejects(run(['develop',join(input,'bad.cr3'),join(root,'bad')]));
  assert.deepEqual(await readdir(join(root,'bad')),[]);
});

test('decoded synthetic DNG is full size and accepted by the 16-bit workflow',async t=>{
  const root=await fixture(t);
  const f=join(root,'frame.DNG');
  await writeFile(f,dng());
  const out=await run(['develop',f,join(root,'edit')]);
  const tif=join(out,'frame.tif');
  const m=await sharp(tif).metadata();
  assert.deepEqual([m.width,m.height,m.channels,m.depth],[240,160,3,'ushort']);
  await run(['prepare',tif,join(root,'layers')]);
  assert.deepEqual(await readFile(f),dng());
});

test('client formats and prompts match, no overwrite for project install',async t=>{
  const root=await fixture(t);
  const services=await servers(join(root,'photos'));
  const prompts=JSON.parse(await readFile(new URL('../agent/prompts.json',import.meta.url),'utf8'));
  assert.deepEqual(Object.keys(prompts).sort(),Object.keys(clients).sort());
  for(const id of Object.keys(clients)) {
    const s=config(id,services);
    if (id==='codex') assert.match(s,/mcp_servers\.raw_retouch/);
    else {
      const obj=JSON.parse(s);
      if (id==='vscode') assert.equal(obj.servers.raw_retouch.type,'stdio');
      else if (id==='opencode') assert.equal(obj.mcp.raw_retouch.command[0],process.execPath);
      else assert.equal(obj.mcpServers.raw_retouch.command,process.execPath);
    }
  }
  await publish(root,'antigravity',services,true);
  await assert.rejects(publish(root,'antigravity',services,true),/未覆盖/);
  await assert.rejects(publish(root,'desktop',services,true),/片段/);
});
