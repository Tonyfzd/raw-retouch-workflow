import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Script } from 'node:vm';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { peaks } from '../src/review.js';
import { run } from '../cli.js';
import { dng } from './fixtures/dng.js';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(),'retouch-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
async function fixture(dir) {
  const file = join(dir,'sample.tif');
  await sharp({create:{width:300,height:160,channels:3,background:'#617597'}})
    .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(file);
  return file;
}

test('peak thresholds and flat-field baseline', () => {
  const data = Buffer.alloc(106*106,40);
  data[545] += 5;
  data[606] += 12;
  assert.deepEqual(peaks(data),{mean:40,bright:2,strong:1});
});

test('16-bit round trip, frozen source, output conflicts and depth rejection',async t => {
  const dir = await temp(t), f = await fixture(dir), out = join(dir,'job');
  const original = await readFile(f);
  await run(['prepare',f,out]);
  for (const name of ['smooth.png','edges.png']) {
    const m = await sharp(join(out,name)).metadata();
    assert.deepEqual([m.width,m.height,m.depth],[300,160,'ushort']);
  }
  assert.deepEqual(await readFile(f),original);
  await assert.rejects(run(['prepare',f,out]),/EEXIST/);
  await assert.rejects(run(['prepare',join(out,'input.png'),join(dir,'bad')]),/TIFF/);
});

test('contact sheet escapes names, rejects duplicate stems, checks page syntax',async t => {
  const dir = await temp(t), f = await fixture(dir), folder = join(dir,'in');
  await mkdir(folder);
  const file = join(folder,'A & B $&.png');
  await sharp(f).png().toFile(file);
  const out = await run(['cull',folder,join(dir,'cull')]);
  const html = await readFile(join(out,'index.html'),'utf8');
  assert.ok(html.includes('A & B $&'));
  new Script(html.split('<script>')[1].split('</script>')[0]);
  await copyFile(file,join(folder,'A & B $&.jpg'));
  await assert.rejects(run(['cull',folder,join(dir,'other')]),/重复/);
});

test('MCP stdio: handshake, local tools, no traversal, no external executable', async t => {
  const root = await temp(t);
  await fixture(root);
  const client = new Client({name:'test',version:'1'});
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[join(import.meta.dirname,'..','agent','server.js')],
    env:{RETOUCH_ROOT:root,RETOUCH_PHOTOSHOP:'0',RETOUCH_MODEL:''}
  }));
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(client.getServerVersion()?.version, pkg.version);
    const names = (await client.listTools()).tools.map(o=>o.name);
    assert.equal(names.length,7);
    assert.ok(names.includes('develop_raw'));
    assert.ok(names.includes('raw_contact_sheet'));
    const start=await client.getPrompt({name:'retouch_start',arguments:{client:'codex'}});
    assert.match(start.messages[0].content.text,/AGENTS.md/);
    assert.ok(names.includes('get_grade'));
    const query = args => client.callTool({name:'get_grade',arguments:args});
    const menu = JSON.parse((await query({})).content[0].text);
    assert.ok(menu.looks.some(item => item.id === 'airshow'));
    const result = await query({look:'航展背光',issues:['白点','涂抹']});
    assert.equal(JSON.parse(result.content[0].text).fixes.length,2);
    assert.ok((await query({look:'未知'})).isError);
    await writeFile(join(root,'choice.json'), JSON.stringify([
      {stem:'test 01',status:'要修'}, {stem:'test 02',status:'待定'}, {stem:'test 03',status:'跳过'}
    ]));
    const selected = await client.callTool({name:'read_selection',arguments:{file:'choice.json'}});
    assert.deepEqual(JSON.parse(selected.content[0].text),{stems:['test 01']});
    const call = (name,args) => client.callTool({name,arguments:args});
    await mkdir(join(root,'raw'));
    await writeFile(join(root,'raw','test.Dng'),dng());
    const sheet = await call('raw_contact_sheet',{folder:'raw',output:'raw01'});
    assert.equal(JSON.parse(sheet.content[0].text).ready,1);
    const dev = await call('develop_raw',{file:'raw/test.Dng',output:'dev01'});
    assert.equal(JSON.parse(dev.content[0].text).tiff,'dev01/frame.tif');
    const args = {file:'sample.tif',output:'job'};
    assert.ok((await call('prepare_tiff',{...args,file:'../escape.tif'})).isError);
    assert.ok((await call('prepare_tiff',{...args,output:'CON'})).isError);
    assert.ok((await call('prepare_tiff',{...args,output:'nul'})).isError);
    assert.ok((await call('prepare_tiff',{...args,ai:true})).isError);
    const [prep, concurrentGrade] = await Promise.all([
      call('prepare_tiff',args),
      query({look:'natural'})
    ]);
    assert.ok(!prep.isError);
    assert.ok(!concurrentGrade.isError);
    assert.ok(!(await call('make_contact_sheet',{folder:'job',output:'sheet'})).isError);
    const cmp = {before:args.file,after:'job/smooth.png',output:'report',x:4,y:4};
    assert.ok(!(await call('compare_photos',cmp)).isError);
    const html = await readFile(join(root,'report','index.html'),'utf8');
    new Script(html.split('<script>')[1].split('</script>')[0]);
    await assert.rejects(run(['compare',join(root,args.file),join(root,args.file),
      join(root,'outside'),'0','0']),/越界/);
  } finally { await client.close(); }
});
