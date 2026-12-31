// Run with the packaged Electron executable in Node mode, before publishing installers.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(process.resourcesPath ?? '', 'app');
assert.ok(process.versions.electron && process.resourcesPath, 'Use ELECTRON_RUN_AS_NODE=1 with the packaged executable');
const load = createRequire(join(root, 'package.json'));
const pkg = load('./package.json');
assert.equal(pkg.version, JSON.parse(await readFile(new URL('../desktop/package.json',import.meta.url))).version);
for (const file of ['main.js','preload.cjs','studio/server.js','studio/worker.js','studio/agent-grade.js','studio/agy-vision.js','studio/region-segment.js','studio/region-assist.js','studio/region-agent.js','studio/region-burst.js','studio/region-handoff.js','studio/ui/assistant.js','studio/ui/preference.js','studio/ui/regions.js','studio/ui/region-safety.js','studio/ui/region-detail.js','studio/ui/region-burst.js','studio/ui/region-burst-panel.js','studio/ui/region-handoff-panel.js','studio/ui/region-editor.js','studio/ui/region-review.js','studio/adaptive.js','studio/edge-lift.js','studio/xmp-structure.js','studio/onnx-child.js','studio/onnx-runner.js','denoise/onnx-phases.js','agent/grades.json','scripts/setup-subject.js','scripts/setup-denoise.js']) {
  assert.ok((await readFile(join(root,file))).length, file);
}
for (const lib of ['sharp','onnxruntime-node','onnxruntime-web']) {
  assert.ok(load.resolve(lib).startsWith(resolve(root,'node_modules')+sep), 'Missing packaged dependency '+lib);
  const runtime = load(lib);
  if (lib.startsWith('onnxruntime-')) {
    const backend = lib.slice('onnxruntime-'.length);
    const expected = pkg.dependencies[lib];
    assert.equal(runtime.env.versions[backend], expected, lib + ' version mismatch');
    assert.equal(runtime.env.versions.common, expected, lib + ' loaded incompatible onnxruntime-common');
  }
}

const dir = await mkdtemp(join(tmpdir(),'shibaraw-package-'));
process.env.SHIBA_MODELS_DIR = join(dir,'models');
let server;
try {
  const {serve} = await import(pathToFileURL(join(root,'studio/server.js')));
  const started = await serve(join(dir,'studio'),{port:0, open:false});
  server = started.server;
  const response = await fetch(started.url+'/models');
  assert.equal(response.status,200);
  const env = await response.json();
  assert.equal(env.appVersion,pkg.version);
  assert.equal(env.models.length,3);
  assert.ok(env.models.every(m=>m.runtimeReady && !m.filePresent));
  assert.equal((await fetch(started.url+'/app.js')).status,200);
  const source = await fetch(started.url+'/source.js');
  assert.equal(source.status,200);
  assert.match(source.headers.get('content-type'), /javascript/);
  assert.match(await source.text(), /export function renderSourceMeta/);
  assert.equal((await fetch(started.url+'/cull-preview.js')).status,200);
  const assistant = await fetch(started.url+'/assistant.js');
  assert.equal(assistant.status,200);
  assert.match(assistant.headers.get('content-type'), /javascript/);
  const preference = await fetch(started.url+'/preference.js');
  assert.equal(preference.status,200);
  assert.match(preference.headers.get('content-type'), /javascript/);
  const regions = await fetch(started.url+'/regions.js');
  assert.equal(regions.status,200);
  assert.match(regions.headers.get('content-type'), /javascript/);
  const regionSafety = await fetch(started.url+'/region-safety.js');
  assert.equal(regionSafety.status,200);
  assert.match(regionSafety.headers.get('content-type'), /javascript/);
  const regionDetail = await fetch(started.url+'/region-detail.js');
  assert.equal(regionDetail.status,200);
  assert.match(regionDetail.headers.get('content-type'), /javascript/);
  const adaptive = await fetch(started.url+'/adaptive.js');
  assert.equal(adaptive.status,200);
  assert.match(adaptive.headers.get('content-type'), /javascript/);
  const edgeLift = await fetch(started.url+'/edge-lift.js');
  assert.equal(edgeLift.status,200);
  assert.match(edgeLift.headers.get('content-type'), /javascript/);
  const regionBurst = await fetch(started.url+'/region-burst.js');
  assert.equal(regionBurst.status,200);
  assert.match(regionBurst.headers.get('content-type'), /javascript/);
  const regionBurstPanel = await fetch(started.url+'/region-burst-panel.js');
  assert.equal(regionBurstPanel.status,200);
  assert.match(regionBurstPanel.headers.get('content-type'), /javascript/);
  const regionHandoffPanel = await fetch(started.url+'/region-handoff-panel.js');
  assert.equal(regionHandoffPanel.status,200);
  assert.match(regionHandoffPanel.headers.get('content-type'), /javascript/);
  const regionEditor = await fetch(started.url+'/region-editor.js');
  assert.equal(regionEditor.status,200);
  assert.match(regionEditor.headers.get('content-type'), /javascript/);
  const regionReview = await fetch(started.url+'/region-review.js');
  assert.equal(regionReview.status,200);
  assert.match(regionReview.headers.get('content-type'), /javascript/);
  // Real /region-binding smoke test (no false positive from a missing project lookup).
  const sharp = load('sharp');
  const sampleFile = join(dir, 'smoke.tif');
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#446688' } })
    .toColourspace('rgb16').tiff().toFile(sampleFile);
  const proj = started.book.create('package-smoke');
  proj.items.push({
    id: 1, name: 'smoke.tif', source: sampleFile, mark: 'edit', choice: 'original',
    versions: { original: { file: sampleFile, qa: { width: 16, height: 16 } } }
  });
  started.book.save();
  const regionBinding = await fetch(started.url+`/region-binding?id=${encodeURIComponent(proj.id)}&f=1&v=original`);
  assert.equal(regionBinding.status,200);
  assert.match(regionBinding.headers.get('content-type'), /application\/json/);
  const bindPayload = await regionBinding.json();
  assert.equal(bindPayload.binding?.baseVersion, 'original');
  assert.deepEqual(bindPayload.binding?.canvas, { width: 16, height: 16 });
  assert.match(bindPayload.binding?.baseSha256 || '', /^[a-f0-9]{64}$/);
  const badBinding = await fetch(started.url+`/region-binding?id=${encodeURIComponent(proj.id)}&f=1&v=nonexistent`);
  assert.equal(badBinding.status,400);
  const badJson = await badBinding.json();
  assert.match(badJson.error || '', /Invalid base version|无效/);
  const badDet = await fetch(started.url+`/region-detail-analyze?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({frame:1,version:'original',detailEngine:'invalid_engine',objects:[]})
  });
  assert.equal(badDet.status,400);
  const okDet = await fetch(started.url+`/region-detail-analyze?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({frame:1,version:'original',detailEngine:'chroma',objects:[]})
  });
  assert.equal(okDet.status,200);
  const detPayload = await okDet.json();
  assert.equal(detPayload.cleanEngine,'chroma');
  const badBurst = await fetch(started.url+`/region-burst-plan?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({templateId:'nonexistent',anchorFrame:1,anchorVersion:'original',targetFrames:[1]})
  });
  assert.equal(badBurst.status,400);
  const badBurstTpl = await fetch(started.url+`/region-burst-template?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({frame:1,version:'original',name:'x',objects:[]})
  });
  assert.equal(badBurstTpl.status,400);
  const badBurstApply = await fetch(started.url+`/region-burst-apply?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({op:'invalid_op',batchId:'missing'})
  });
  assert.equal(badBurstApply.status,400);
  const badHandoffPlan = await fetch(started.url+`/region-handoff-plan?id=${encodeURIComponent(proj.id)}&f=999&v=original`);
  assert.equal(badHandoffPlan.status,400);
  const badHandoffVerify = await fetch(started.url+`/region-handoff-verify?id=${encodeURIComponent(proj.id)}`,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:started.url,'X-Studio':'local'},
    body:JSON.stringify({archiveId:'nonexistent'})
  });
  assert.equal(badHandoffVerify.status,400);
  const icon = await fetch(started.url+'/shibaraw.svg');
  assert.equal(icon.status,200);
  assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);
  console.log('Packaged Studio and ONNX runtimes ready',pkg.version);
} finally {
  if (server) {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
  }
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
