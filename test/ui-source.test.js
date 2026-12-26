import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyRawDecoder,
  describeSource,
  summarizeSources,
  renderSourceMeta,
  renderQueueSourceSummary
} from '../studio/ui/source.js';

import { t, setLang } from '../studio/ui/i18n.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serve } from '../studio/server.js';
setLang('en');

test('the Studio HTTP entry point serves its source module with JavaScript MIME type', async ctx => {
  const dir = await mkdtemp(join(tmpdir(),'shiba-source-'));
  ctx.after(() => rm(dir,{recursive:true,force:true,maxRetries:4}));
  const {server,url} = await serve(dir,{port:0,open:false});
  try {
    const app = await fetch(url+'/app.js');
    assert.match(await app.text(), /from ['"]\.\/source\.js['"]/);
    const source = await fetch(url+'/source.js');
    assert.equal(source.status,200);
    assert.match(source.headers.get('content-type'), /javascript/);
    assert.match(await source.text(), /export function renderSourceMeta/);
    assert.equal((await fetch(url+'/cull-preview.js')).status,200);
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
});

test('classifies RAW decoders without falsely marking unknown or recovered as native', () => {
  assert.equal(classifyRawDecoder({ raw: true, versions: {} }), 'none');
  assert.equal(classifyRawDecoder({ raw: true, versions: { original: { decoder: 'libraw-wasm' } } }), 'native');
  assert.equal(classifyRawDecoder({ raw: true, versions: { original: { decoder: 'libraw-cli' } } }), 'native');
  assert.equal(classifyRawDecoder({ raw: true, versions: { original: { decoder: 'adobe-dng+libraw-wasm' } } }), 'dng-bridge');
  assert.equal(classifyRawDecoder({ raw: true, recovery: 'dng', versions: { original: { decoder: 'libraw-wasm' } } }), 'recovered');
  assert.equal(classifyRawDecoder({ raw: true, versions: { original: {} } }), 'unknown');
  assert.equal(classifyRawDecoder({ raw: true, versions: { original: { decoder: 'mystery-decoder' } } }), 'unknown');
  assert.equal(classifyRawDecoder({ raw: false, kind: 'jpeg', versions: { original: {} } }), null);
});

test('describes RAW embedded preview vs developed baseline and separates scan vs baseline dimensions', () => {
  const preview = describeSource({
    raw: true, kind: 'embedded', camera: 'Nikon Z8',
    rawCompression: { label: 'HE*' }, width: 2000, height: 1333,
    sensor: { width: 8256, height: 5504 }, versions: {}
  });
  assert.equal(preview.developed, false);
  assert.equal(preview.stateKey, 'sourceRawEmbeddedPreview');
  assert.deepEqual(preview.dims, [
    { role: 'preview', width: 2000, height: 1333 },
    { role: 'sensor', width: 8256, height: 5504 }
  ]);

  const bridged = describeSource({
    raw: true, kind: 'embedded', width: 2000, height: 1333,
    versions: { original: { decoder: 'adobe-dng+libraw-wasm', width: 8256, height: 5504 } }
  });
  assert.equal(bridged.rawDecode, 'dng-bridge');
  assert.equal(bridged.stateKey, 'sourceRawDngBridge');
  assert.deepEqual(bridged.dims, [
    { role: 'baseline', width: 8256, height: 5504 },
    { role: 'preview', width: 2000, height: 1333 }
  ]);

  const unknownDev = describeSource({
    raw: true, kind: 'sensor', width: 2000, height: 1333,
    versions: { original: {} }
  });
  assert.equal(unknownDev.rawDecode, 'unknown');
  assert.equal(unknownDev.stateKey, 'sourceRawUnknownDecoder');
  assert.equal(unknownDev.tone, 'warn');
  assert.deepEqual(unknownDev.dims, [
    { role: 'baselineUnknown' },
    { role: 'preview', width: 2000, height: 1333 }
  ]);
});

test('distinguishes JPEG FINE, JPEG unknown quality, and TIFF', () => {
  const jpegFine = renderSourceMeta({
    raw: false, kind: 'jpeg', jpegQuality: 'FINE', width: 6000, height: 4000, versions: {}
  }, t);
  assert.match(jpegFine, /JPEG FINE/);
  assert.match(jpegFine, /Source 6000 × 4000/);

  const jpegUnknown = renderSourceMeta({
    raw: false, kind: 'jpeg', width: 4000, height: 3000,
    versions: { original: { width: 4000, height: 3000 } }
  }, t);
  assert.match(jpegUnknown, /JPEG · Quality unknown/);
  assert.match(jpegUnknown, /Full-size Baseline/);
  assert.match(jpegUnknown, /Baseline 4000 × 3000/);
  assert.doesNotMatch(jpegUnknown, /Source 4000 × 3000/);

  const tiff = renderSourceMeta({
    raw: false, kind: 'tiff', width: 5000, height: 3333, versions: {}
  }, t);
  assert.match(tiff, />TIFF</);
  assert.match(tiff, /Scan Preview · No baseline/);
});

test('queue summary fixes unknown-counted-as-native bug and never exposes file paths', () => {
  const items = [
    { raw: true, kind: 'embedded', source: 'D:\\private\\a.nef', versions: { original: { decoder: 'libraw-wasm' } } },
    { raw: true, kind: 'embedded', source: 'D:\\private\\b.nef', versions: { original: { decoder: 'adobe-dng+libraw-wasm' } } },
    { raw: true, kind: 'embedded', source: 'D:\\private\\c.nef', recovery: 'external-tiff', versions: { original: {} } },
    { raw: true, kind: 'embedded', source: 'D:\\private\\d.nef', versions: { original: {} } },
    { raw: true, kind: 'embedded', source: 'D:\\private\\e.nef', versions: {} },
    { raw: false, kind: 'jpeg', jpegQuality: 'FINE', source: 'D:\\private\\f.jpg', versions: { original: {} } },
    { raw: false, kind: 'tiff', source: 'D:\\private\\g.tif', versions: {} }
  ];
  const s = summarizeSources(items);
  assert.deepEqual(s.raw, {
    total: 5, previewOnly: 1, developed: 4,
    native: 1, dngBridge: 1, recovered: 1, bridged: 2, unknown: 1
  });
  assert.deepEqual(s.nonRaw, {
    total: 2, previewOnly: 1, developed: 1, jpeg: 1, tiff: 1, other: 0
  });

  const html = renderQueueSourceSummary(items, t);
  assert.match(html, /Native 1/);
  assert.match(html, /DNG Bridge 1/);
  assert.match(html, /Recovered 1/);
  assert.match(html, /Decoder unknown 1/);
  assert.match(html, /Preview only 1/);
  assert.match(html, /JPEG 1/);
  assert.match(html, /TIFF 1/);
  assert.match(html, /Baselines 1\/2/);
  assert.doesNotMatch(html, /private|D:|\\|\.nef|\.jpg|\.tif/i);

  const metaHtml = renderSourceMeta({
    raw: true, kind: 'embedded', source: 'D:\\secret\\shoot\\IMG_0001.CR3',
    camera: '<Canon R5>', width: 2000, height: 1333, versions: {}
  }, t);
  assert.doesNotMatch(metaHtml, /secret|CR3|D:/i);
  assert.match(metaHtml, /&lt;Canon R5&gt;/);
});

test('maps actual recovery methods and does not infer a decoder from arbitrary substrings', () => {
  const mode = (decoder, recovery) => classifyRawDecoder({raw:true, recovery, versions:{original:{decoder}}});
  assert.equal(mode('libraw-cli', 'libraw-cli'), 'native');
  for (const m of ['manual','adobe','auto-adobe']) assert.equal(mode('libraw-wasm', m), 'dng-bridge');
  assert.equal(mode('unknown-dng-reader'), 'unknown');
  assert.equal(describeSource({kind:'jpeg',width:4000,height:3000,versions:{original:{width:800,height:600}}}).stateKey,'sourceBaselineUnverified');
  setLang('zh');
  assert.match(renderSourceMeta({kind:'jpeg'}, t), /画质未知/);
  setLang('en');
});
