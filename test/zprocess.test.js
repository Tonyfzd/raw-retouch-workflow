import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, copyFile } from 'node:fs/promises';
import sharp from 'sharp';
import { run } from '../cli.js';
import { servers } from '../agent/clients.js';

async function fixture(t, url = 'http://127.0.0.1:42222') {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'retouch-zp-')));
  const previous = {...process.env};
  t.after(async () => {
    for (const key of ['ZPROCESS_DATA_ROOT','RETOUCH_ZPROCESS']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(dir,{recursive:true,force:true});
  });
  process.env.ZPROCESS_DATA_ROOT = dir;
  await mkdir(join(dir,'AI'));
  await writeFile(join(dir,'AI','endpoint.json'), JSON.stringify({url,token:'fixture-token'}));
  return dir;
}

test('Z Process setup is opt-in and rejects external endpoints and unlisted recipes', async t => {
  const dir = await fixture(t,'https://example.org');
  delete process.env.RETOUCH_ZPROCESS;
  assert.equal((await servers(dir)).raw_retouch.env.ZPROCESS_DATA_ROOT, undefined);
  process.env.RETOUCH_ZPROCESS = '1';
  assert.equal((await servers(dir)).raw_retouch.env.ZPROCESS_DATA_ROOT, dir);
  const request = t.mock.method(globalThis,'fetch', () => assert.fail('unexpected request'));
  await assert.rejects(run(['zprocess-check','guided']), /endpoint/);
  await assert.rejects(run(['zprocess-check','../../other']), /recipe/);
  assert.equal(request.mock.callCount(),0);
});

test('Z Process validates 16-bit handoff, reports fallback, rejects failures and reused jobs', async t => {
  const dir = await fixture(t);
  const input = join(dir,'样图.tif');
  await sharp({create:{width:80,height:60,channels:3,background:'#617597'}})
    .toColourspace('rgb16').withIccProfile('srgb').tiff({compression:'lzw'}).toFile(input);
  const before = await readFile(input);
  let failure = '';
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    assert.equal(url,'http://127.0.0.1:42222/api/tools/run');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers['X-Session-Token'],'fixture-token');
    const {tool,args} = JSON.parse(opts.body);
    if (tool === 'modules.list') return Response.json({modules:[{id:'ai_denoise_models_win',enabled:true}]});
    assert.deepEqual(args.workflow.steps.at(-1),{step:'core.export',args:{format:'tif',bits:16}});
    if (tool === 'workflow.check') return Response.json({ok:failure !== 'check'});
    assert.equal(tool,'workflow.run');
    assert.deepEqual(args.inputs,[input]);
    assert.equal(args.background,false);
    const output = join(args.output_folder,'test.tif');
    const receipt = join(args.output_folder,'result.json');
    if (failure === 'outside') return Response.json({outputs:[input],receipt});
    await copyFile(input,output);
    const stats = {denoise_method:'guided',denoise:0.2,denoise_region:'image'};
    const varyCase = p => process.platform === 'win32'
      ? (p[0] === p[0].toLowerCase() ? p[0].toUpperCase() : p[0].toLowerCase()) + p.slice(1)
      : p;
    const reportedOutput = failure === 'case' ? varyCase(output) : output;
    const reportedSource = failure === 'case' ? varyCase(input) : input;
    await writeFile(receipt,JSON.stringify({originals_unchanged:true,results:[
      {source:reportedSource,output:reportedOutput,bits:16,stats}
    ]}));
    return Response.json({outputs:[reportedOutput],receipt,failures:[]});
  });
  for (const id of ['overcast','scunet','guided'])
    assert.equal((await run(['zprocess-check',id])).ok,true);
  const args = ['zprocess',input,join(dir,'fresh'),'guided'];
  const report = await run(args);
  assert.equal(report.warnings.length,1);
  assert.equal(report.region,'image');
  assert.deepEqual(JSON.parse(await readFile(join(dir,'fresh','zprocess.json'))),report);
  failure='case';
  const cased = await run(['zprocess',input,join(dir,'cased'),'guided']);
  assert.equal(cased.tiff,'test.tif');
  failure='';
  await assert.rejects(run(args),/EEXIST/);
  await assert.rejects(run(['zprocess',input,join(dir,'wrong-method'),'scunet']),/denoiser/);
  failure='outside';
  await assert.rejects(run(['zprocess',input,join(dir,'outside'),'guided']),/output path/);
  failure='check';
  await assert.rejects(run(['zprocess-check','overcast']),/rejected/);
  assert.deepEqual(await readFile(input),before);
});
