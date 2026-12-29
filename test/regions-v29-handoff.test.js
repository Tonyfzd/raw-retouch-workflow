import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, cp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { serve } from '../studio/server.js';
import { hash } from '../studio/process.js';
import {
  REGION_HANDOFF_SCHEMA, REGION_ARCHIVE_SCHEMA,
  planRegionHandoff, buildRegionLayersJsx,
  preparePhotoshopRegionBundle, exportRegionDeliveryArchive, verifyAndRestoreRegionArchive
} from '../studio/region-handoff.js';
import { handoffRegionPhotoshop } from '../studio/photoshop.js';
import { planLightroomSync, exportSidecarBundle } from '../studio/sidecar.js';
import { renderHandoffDialogHtml } from '../studio/ui/region-handoff-panel.js';
import { setLang, dict } from '../studio/ui/i18n.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

async function makeTiff16(file, w = 120, h = 80, bg = { r: 60, g: 80, b: 100 }) {
  await sharp({ create: { width: w, height: h, channels: 3, background: bg } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
  return file;
}

test('v2.9 UI renders PS layers, LR non-transferable ledger, XSS escaping, archive badges, and zh/en parity', () => {
  const zhKeys = Object.keys(dict.zh);
  const enKeys = Object.keys(dict.en);
  assert.equal(zhKeys.length, enKeys.length);
  for (const k of zhKeys) assert.ok(Object.hasOwn(dict.en, k), `Missing en key: ${k}`);

  setLang('zh');
  const plan = {
    schema: REGION_HANDOFF_SCHEMA,
    fromDraft: false,
    objectCount: 2,
    photoshop: {
      layers: [
        { id: 1, name: '<script>x()</script>', groupName: '01 | <script>x()</script>', locked: false, deliveryMode: 'rendered_layer', maskFile: 'masks/obj-01-mask.png', mappedAdjustments: { exposure: 25 }, renderedFallback: ['local_denoise', 'curve'] },
        { id: 2, name: 'Stencil', groupName: '02 | Stencil [LOCKED]', locked: true, deliveryMode: 'locked_layer', maskFile: 'masks/obj-02-mask.png', mappedAdjustments: {}, renderedFallback: [] }
      ]
    },
    lightroom: {
      recommendedDelivery: 'standalone_tiff_with_xmp_meta',
      standaloneTiffRequired: true,
      objects: [
        { id: 1, name: '<b>Plane</b>', transferable: ['rating', 'globalToneOnly'], nonTransferable: ['local_polygon_mask', 'local_denoise_detail'], requiresStandaloneTiff: true }
      ]
    }
  };
  const html = renderHandoffDialogHtml({
    plan,
    psEnabled: false,
    archiveResult: { archiveId: 'arch-123', count: 1, maskCount: 2, manifestSha256: 'abcdef1234567890fedcba' },
    verifyResult: { ok: false, missingFiles: [], hashMismatches: ['m1'], corruptMasks: ['masks/f0001-obj01.png'] },
    error: '<img src=x onerror=alert(1)>'
  });

  assert.ok(!html.includes('<script>x()'), 'layer groupName must be escaped');
  assert.ok(!html.includes('<b>Plane</b>'), 'LR object name must be escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'error banner must be escaped');
  assert.match(html, /data-handoff-do="psLaunch"[^>]*disabled/, 'psLaunch disabled when psEnabled=false');
  assert.match(html, /data-handoff-do="psBundle"(?![^>]*disabled)/, 'offline bundle stays enabled');
  assert.match(html, /abcdef123456/, 'short manifest hash displayed');
  assert.match(html, /reg-handoff-verify|校验存在异常|corrupt/i);

  setLang('en');
  assert.match(renderHandoffDialogHtml({ plan, psEnabled: true }), /Photoshop Layered/);
  setLang('zh');
});

test('v2.9 end-to-end PS bundle, LR global-only XMP + standalone TIFF, privacy archive & 4 recovery scenarios', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-v29-e2e-'));
  let server;
  try {
    const w = 120, h = 80;
    const baseTiff = await makeTiff16(join(dir, 'base.tif'), w, h, { r: 64, g: 72, b: 84 });
    const gradedTiff = await makeTiff16(join(dir, 'graded.tif'), w, h, { r: 90, g: 96, b: 108 });
    const origSha = await hash(baseTiff);
    const gradedSha = await hash(gradedTiff);
    const st = await stat(baseTiff);

    const regions = [
      {
        id: 1, name: 'Plane/"Bad\nName', polygons: [box(0.1, 0.2, 0.55, 0.8)],
        notes: [{ type: 'adjust', text: 'SUPER SECRET PERSONAL NOTE ' + dir }, { type: 'preserve', text: 'keep rivets' }],
        params: { exposure: 40, curveShadows: 15, red: 10 }, feather: 4, enabled: true,
        detail: { mode: 'standard', denoiseMix: 65, textureProtect: 55, edgeLift: 1, overlapPolicy: 'priority', overlapOrder: 0, flatSample: [0.2, 0.4], detailSample: [0.4, 0.5] }
      },
      {
        id: 2, name: 'Stencil ID', polygons: [box(0.65, 0.15, 0.9, 0.45)],
        notes: [{ type: 'lock', text: 'secret tail number' }],
        params: {}, feather: 0, enabled: true
      },
      {
        id: 3, name: 'Smoke', polygons: [box(0.1, 0.02, 0.4, 0.16)],
        notes: [{ type: 'check', text: 'check highlights' }],
        params: {}, feather: 0, enabled: true
      }
    ];

    const studioRoot = join(dir, 'studio');
    const started = await serve(studioRoot, { port: 0, open: false });
    server = started.server;

    // 1. Static JS route serves panel module
    const panelRes = await fetch(started.url + '/region-handoff-panel.js');
    assert.equal(panelRes.status, 200);
    assert.match(panelRes.headers.get('content-type') || '', /javascript/);

    const proj = started.book.create('v29-proj');
    proj.items.push({
      id: 1, name: 'airshow_01.tif', source: baseTiff, size: st.size, time: st.mtimeMs,
      mark: 'edit', stars: 4, choice: 'grade-1',
      analysis: { width: w, height: h, focus: 85, score: 85, detail: [0.3, 0.5], shadow: [0.1, 0.1] },
      regions: { schema: 'shibaraw-region-draft/1', draftRev: 2, objects: regions },
      regionReviews: { 1: { status: 'accepted', noteTrace: ['SECRET PROMPT'] } },
      regionAssistResult: { notice: 'SECRET MODEL LOG' },
      versions: {
        original: { file: baseTiff, qa: { width: w, height: h, warnings: [] } },
        'grade-1': {
          file: gradedTiff,
          qa: {
            width: w, height: h, warnings: [],
            grade: { base: 'original', params: { exposure: 12 }, regions }
          }
        }
      }
    });
    started.book.save();

    // 2. Plan ledger verification (PS + LR)
    const planRes = await fetch(started.url + `/region-handoff-plan?id=${encodeURIComponent(proj.id)}&f=1&v=grade-1`);
    assert.equal(planRes.status, 200);
    const { plan } = await planRes.json();
    const planStr = JSON.stringify(plan);
    assert.equal(plan.schema, REGION_HANDOFF_SCHEMA);
    assert.equal(plan.fromDraft, false);
    assert.ok(!planStr.includes('SUPER SECRET'), 'plan must omit free-text notes');
    assert.ok(!planStr.includes(dir), 'plan must omit local paths');
    assert.equal(plan.photoshop.layers[0].deliveryMode, 'rendered_layer');
    assert.ok(plan.photoshop.layers[0].renderedFallback.includes('local_denoise'));
    assert.ok(plan.photoshop.layers[0].renderedFallback.includes('curve'));
    assert.equal(plan.photoshop.layers[1].deliveryMode, 'locked_layer');
    assert.equal(plan.photoshop.layers[1].immutable, true);
    assert.equal(plan.photoshop.layers[2].deliveryMode, 'check_only');
    assert.equal(plan.lightroom.standaloneTiffRequired, true);
    assert.equal(plan.lightroom.recommendedDelivery, 'standalone_tiff_with_xmp_meta');

    // Verify ExtendScript JSX preserves 16-bit, ICC, safe quoting & layer groups
    const jsx = buildRegionLayersJsx(plan);
    assert.match(jsx, /BitsPerChannelType\.SIXTEEN/);
    assert.match(jsx, /DocumentMode\.RGB/);
    assert.match(jsx, /srgb/i);
    assert.match(jsx, /\[LOCKED\]/);
    assert.match(jsx, /natural-regions\.psd/);

    // 3. Lightroom XMP global-only invariant + opt-in standalone 16-bit TIFF export
    const lrPlan = await planLightroomSync(proj, { mark: 'edit' });
    assert.equal(lrPlan.items[0].regionHandoff.standaloneTiffRequired, true);
    const xmpOutDir = join(dir, 'lr-bundle');
    const lrBundle = await exportSidecarBundle(proj, xmpOutDir, { mark: 'edit', includeRegionTiffs: true });
    const xmpText = await readFile(join(xmpOutDir, lrBundle.manifest.items[0].sidecarName), 'utf8');
    assert.match(xmpText, /Exposure2012="\+0\.12"/, 'global exposure must remain intact');
    assert.ok(!xmpText.includes('0.40') && !xmpText.includes('curveShadows'), 'local region params must NOT leak into global XMP');
    assert.ok(lrBundle.manifest.items[0].standaloneTiff?.sha256 === gradedSha, 'standalone 16-bit TIFF must verify SHA-256');
    const readme = await readFile(join(xmpOutDir, 'README-handoff.txt'), 'utf8');
    assert.ok(!readme.includes(dir) && !readme.includes('SUPER SECRET'));

    // 4. Recovery Scenario A: Disabled Photoshop plugin returns PS_DISABLED cleanly
    const psDisabledRes = await fetch(started.url + '/region-handoff-ps?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'grade-1', launch: true })
    });
    assert.equal(psDisabledRes.status, 400);
    const psDisErr = await psDisabledRes.json();
    assert.match(psDisErr.error || '', /Photoshop|RETOUCH_PHOTOSHOP/);

    await assert.rejects(
      () => handoffRegionPhotoshop(baseTiff, join(dir, 'ps-dis'), regions, { launch: true, env: {} }),
      err => err.code === 'PS_DISABLED'
    );

    // 5. Recovery Scenario B: Cancel handoff via AbortSignal returns PS_CANCELLED with zero mutation
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => handoffRegionPhotoshop(baseTiff, join(dir, 'ps-cancel'), regions, { launch: false, signal: ac.signal }),
      err => err.code === 'PS_CANCELLED'
    );

    // 6. Offline PS layered bundle (launch: false) succeeds & produces 16-bit masks + JSX + manifest
    const psBundleRes = await fetch(started.url + '/region-handoff-ps?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'grade-1', launch: false })
    });
    assert.equal(psBundleRes.status, 200);
    const psBundleJson = await psBundleRes.json();
    assert.equal(psBundleJson.launched, false);
    assert.equal(psBundleJson.bundle.maskCount, 3);
    assert.match(psBundleJson.bundle.manifestSha256, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(psBundleJson).includes(dir), 'HTTP response must not leak local paths');

    // Direct preparePhotoshopRegionBundle check for 16-bit mask dimensions
    const psDirect = await preparePhotoshopRegionBundle(baseTiff, join(dir, 'ps-direct'), regions, { renderedFile: gradedTiff, version: 'grade-1', frameId: 1 });
    const mMeta = await sharp(join(psDirect.dir, psDirect.masks[0].file)).metadata();
    assert.equal(mMeta.width, w);
    assert.equal(mMeta.height, h);
    assert.equal(mMeta.depth, 'ushort');

    // 7. Security: reject generic /action bypass & cross-site POST
    const denyAct = await fetch(started.url + '/action?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'recordRegionArchive', archive: {} })
    });
    assert.equal(denyAct.status, 400);

    const cross = await fetch(started.url + '/region-handoff-archive?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'X-Studio': 'local' },
      body: JSON.stringify({})
    });
    assert.equal(cross.status, 400);

    // 8. Privacy-safe delivery archive + verify + relocation (Scenario C) + corrupt mask (Scenario D)
    const archRes = await fetch(started.url + '/region-handoff-archive?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({})
    });
    assert.equal(archRes.status, 200);
    const { archive } = await archRes.json();
    assert.equal(archive.count, 1);
    assert.equal(archive.maskCount, 3);

    const verRes = await fetch(started.url + '/region-handoff-verify?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ archiveId: archive.archiveId })
    });
    assert.equal(verRes.status, 200);
    const { verify } = await verRes.json();
    assert.equal(verify.ok, true);
    assert.equal(verify.schema, REGION_ARCHIVE_SCHEMA);

    // Export standalone archive for relocation & corruption checks + privacy audit
    const archDir = join(dir, 'arch-orig');
    await exportRegionDeliveryArchive(proj, archDir);
    const archDataText = await readFile(join(archDir, 'archive-data.json'), 'utf8');
    const archManText = await readFile(join(archDir, 'archive-manifest.json'), 'utf8');
    for (const secret of ['SUPER SECRET', 'secret tail number', 'SECRET PROMPT', 'SECRET MODEL LOG', 'airshow_01.tif', dir]) {
      assert.ok(!archDataText.includes(secret), `archive-data leaked ${secret}`);
      assert.ok(!archManText.includes(secret), `archive-manifest leaked ${secret}`);
    }

    // Relocate directory -> verify still passes 100%
    const movedDir = join(dir, 'arch-moved');
    await cp(archDir, movedDir, { recursive: true });
    const relocatedVerify = await verifyAndRestoreRegionArchive(movedDir, { corruptTolerance: true });
    assert.equal(relocatedVerify.ok, true);
    assert.equal(relocatedVerify.relocatedSafe, true);

    // Corrupt a mask PNG -> verify flags corruptMasks cleanly without crashing
    const man = JSON.parse(archManText);
    const maskEntry = man.files.find(fl => fl.path.endsWith('.png'));
    await writeFile(join(movedDir, maskEntry.path), Buffer.from('not-a-valid-png'));
    const corruptVerify = await verifyAndRestoreRegionArchive(movedDir, { corruptTolerance: true });
    assert.equal(corruptVerify.ok, false);
    assert.ok(corruptVerify.corruptMasks.length >= 1, 'corrupt mask must be detected');
    assert.ok(corruptVerify.hashMismatches.length >= 1, 'corrupt mask hash mismatch must be detected');

    // P1 regression: missing natural.psd rejected when requirePsd: true
    await assert.rejects(
      () => handoffRegionPhotoshop(baseTiff, join(dir, 'ps-nopsd'), regions, { launch: true, requirePsd: true }, async () => {}),
      /natural-regions\.psd/
    );

    // P1 regression: archive missing archive-data.json from manifest.files flagged invalid
    const tamperedDir = join(dir, 'arch-tampered');
    await cp(archDir, tamperedDir, { recursive: true });
    const tMan = JSON.parse(archManText);
    tMan.files = tMan.files.filter(fl => fl.path !== 'archive-data.json');
    await writeFile(join(tamperedDir, 'archive-manifest.json'), JSON.stringify(tMan));
    const tamperedVerify = await verifyAndRestoreRegionArchive(tamperedDir, { corruptTolerance: true });
    assert.equal(tamperedVerify.ok, false);
    assert.ok(tamperedVerify.hashMismatches.some(m => m.path === 'archive-data.json'));

    // P1 regression: NTFS ADS ':' traversal rejected
    tMan.files = [{ path: 'masks/a.png:stream', sha256: 'a'.repeat(64), bytes: 1 }];
    await writeFile(join(tamperedDir, 'archive-manifest.json'), JSON.stringify(tMan));
    await assert.rejects(() => verifyAndRestoreRegionArchive(tamperedDir), err => err.code === 'PATH_TRAVERSAL');

    // Original base and graded TIFF untouched
    assert.equal(await hash(baseTiff), origSha);
    assert.equal(await hash(gradedTiff), gradedSha);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
