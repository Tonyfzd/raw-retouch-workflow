import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { toXmp, fromXmp, toSidecarXmp, mergeSidecarXmp } from '../studio/ui/xmp.js';
import { ProfileStore } from '../studio/profile.js';
import { planLightroomSync, exportSidecarBundle } from '../studio/sidecar.js';
import {
  photoshopEnabled,
  findMacPhotoshop,
  photoshopFinishArgs,
  handoffPhotoshop
} from '../studio/photoshop.js';
import { handleStudio, operations } from '../studio/bridge.js';
import { serve } from '../studio/server.js';
import { hash } from '../studio/process.js';

async function make16BitTiff(file, w = 96, h = 64, rgb = [110, 125, 140]) {
  const buf = Buffer.alloc(w * h * 6);
  for (let i = 0; i < w * h; i++) {
    buf.writeUInt16LE(rgb[0] * 257, i * 6);
    buf.writeUInt16LE(rgb[1] * 257, i * 6 + 2);
    buf.writeUInt16LE(rgb[2] * 257, i * 6 + 4);
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3, depth: 'ushort' } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
  return file;
}

test('toSidecarXmp and mergeSidecarXmp preserve unrelated Lightroom metadata, report conflicts and reject DTD', () => {
  const sha = 'a'.repeat(64);
  const xml = toSidecarXmp(
    { exposure: 45, contrast: 12, curveShadows: 8, fade: 14, shadowHue: 215, shadowSat: 16, hueBlue: -10, blue: 15, lumBlue: -8 },
    { rating: 4, label: 'Green', mark: 'edit', version: 'grade-0123456789abcdef', sourceSha256: sha }
  );
  assert.match(xml, /xmp:Rating="4"/);
  assert.match(xml, /xmp:Label="Green"/);
  assert.match(xml, /shiba:mark="edit"/);
  assert.match(xml, new RegExp(`shiba:sourceSha256="${sha}"`));
  const parsed = fromXmp(xml);
  assert.equal(parsed.params.exposure, 45);
  assert.equal(parsed.params.curveShadows, 8);
  assert.equal(parsed.params.fade, 14);
  assert.equal(parsed.params.hueBlue, -10);

  const existing = [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about=""',
    '    xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
    '    xmlns:dc="http://purl.org/dc/elements/1.1/"',
    '    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
    '    xmp:Rating="2"',
    '    crs:Exposure2012="+0.10"',
    '    crs:LensProfileEnable="1">',
    '   <dc:subject><rdf:Bag><rdf:li>Tokyo</rdf:li><rdf:li>Night</rdf:li></rdf:Bag></dc:subject>',
    '  </rdf:Description>',
    ' </rdf:RDF>',
    '</x:xmpmeta>'
  ].join('\n');

  const merged = mergeSidecarXmp(existing, { exposure: 55, fade: 12 }, { rating: 5, label: 'Green', mark: 'edit' });
  assert.match(merged.xml, /<rdf:li>Tokyo<\/rdf:li>/);
  assert.match(merged.xml, /crs:LensProfileEnable="1"/);
  assert.match(merged.xml, /xmp:Rating="5"/);
  assert.match(merged.xml, /crs:Exposure2012="\+0\.55"/);
  assert.match(merged.xml, /<crs:ToneCurvePV2012>/);
  assert.deepEqual(merged.conflicts.map(c => c.key).sort(), ['crs:Exposure2012', 'xmp:Rating']);

  assert.throws(
    () => mergeSidecarXmp('<!DOCTYPE x [<!ENTITY a "b">]><rdf:Description/>', { exposure: 10 }),
    /DTD/
  );
});

test('planLightroomSync and exportSidecarBundle write verified non-destructive sidecars without mutating originals', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v14-sidecar-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const srcDir = join(root, 'camera');
  await mkdir(srcDir);
  const raw1 = await make16BitTiff(join(srcDir, 'DSC_0001.tif'));
  const raw2 = await make16BitTiff(join(srcDir, 'DSC_0002.tif'));
  const existingXmpPath = join(srcDir, 'DSC_0001.xmp');
  const existingXmp = [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmp:Rating="1" crs:Exposure2012="-0.25">',
    '   <dc:subject xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Bag><rdf:li>KeepTag</rdf:li></rdf:Bag></dc:subject>',
    '  </rdf:Description>',
    ' </rdf:RDF>',
    '</x:xmpmeta>'
  ].join('\n');
  await writeFile(existingXmpPath, existingXmp, 'utf8');
  const existingBefore = await hash(existingXmpPath);

  const project = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Airshow Session',
    genre: 'airshow',
    items: [
      {
        id: 1, name: 'DSC_0001.tif', source: raw1, mark: 'edit', stars: 4, choice: 'grade-0123456789abcdef',
        versions: {
          'grade-0123456789abcdef': { qa: { grade: { base: 'original', params: { exposure: 35, contrast: 10 } } } }
        }
      },
      { id: 2, name: 'DSC_0002.tif', source: raw2, mark: 'hold', stars: 2, choice: 'original', versions: {} }
    ]
  };

  const plan = await planLightroomSync(project, { mark: 'edit', includeLabel: true, mergeExisting: true });
  assert.equal(plan.total, 1);
  assert.equal(plan.withGrade, 1);
  assert.equal(plan.withRating, 1);
  assert.equal(plan.existingCount, 1);
  assert.equal(plan.conflictCount, 2);
  assert.equal(JSON.stringify(plan).includes(srcDir), false);

  const outDir = join(root, 'bundle');
  const exported = await exportSidecarBundle(project, outDir, { mark: 'edit', includeLabel: true, mergeExisting: true });
  assert.equal(exported.count, 1);
  assert.equal(exported.conflictCount, 2);
  assert.equal(await hash(existingXmpPath), existingBefore);

  const writtenXmp = await readFile(join(outDir, 'DSC_0001.xmp'), 'utf8');
  assert.match(writtenXmp, /KeepTag/);
  assert.match(writtenXmp, /xmp:Rating="4"/);
  assert.match(writtenXmp, /xmp:Label="Green"/);
  assert.match(writtenXmp, /crs:Exposure2012="\+0\.35"/);

  const manifest = JSON.parse(await readFile(join(outDir, 'sidecar-manifest.json'), 'utf8'));
  assert.equal(manifest.format, 'ShibaRAW-sidecar-sync');
  assert.equal(manifest.items[0].xmpSha256, await hash(join(outDir, 'DSC_0001.xmp')));
  assert.equal(manifest.items[0].sourceSha256, await hash(raw1));
  assert.equal(JSON.stringify(manifest).includes(root), false);

  // Duplicate stems must be rejected rather than silently overwriting sidecars.
  await assert.rejects(
    planLightroomSync({
      ...project,
      items: [
        project.items[0],
        { id: 3, name: 'DSC_0001.NEF', source: raw2, mark: 'edit', stars: 5, choice: 'original', versions: {} }
      ]
    }),
    /同主名冲突/
  );
});

test('ProfileStore.importXmpBatch deduplicates, updates, isolates malformed XML and tracks SHA-256 provenance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v14-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const store = new ProfileStore(root);

  const xmp1 = toXmp({ exposure: 25, contrast: 15, temperature: 8 }, { name: 'Warm Film' });
  const xmp2 = toXmp({ shadows: 30, highlights: -20, vibrance: 12 }, { name: 'Soft Airshow' });
  const badXmp = '<!DOCTYPE foo [<!ENTITY x "y">]><x:xmpmeta/>';

  const first = store.importXmpBatch([
    { filename: 'warm.xmp', content: xmp1 },
    { filename: 'airshow.xmp', content: xmp2 },
    { filename: 'malicious.xmp', content: badXmp }
  ], { genre: 'airshow' });

  assert.equal(first.importedCount, 2);
  assert.equal(first.updatedCount, 0);
  assert.equal(first.skippedCount, 0);
  assert.equal(first.failedCount, 1);

  const reloaded = new ProfileStore(root);
  const warm = reloaded.list().find(p => p.name === 'Warm Film');
  assert.equal(warm.genre, 'airshow');
  assert.equal(warm.source.type, 'lightroom-xmp');
  assert.match(warm.source.sha256, /^[0-9a-f]{64}$/);

  // Re-importing identical xmp1 skips as duplicate; modified xmp2 updates in place.
  const xmp2Updated = toXmp({ shadows: 40, highlights: -25, vibrance: 18 }, { name: 'Soft Airshow' });
  const second = reloaded.importXmpBatch([
    { filename: 'warm.xmp', content: xmp1 },
    { filename: 'airshow-v2.xmp', content: xmp2Updated }
  ]);
  assert.equal(second.importedCount, 0);
  assert.equal(second.skippedCount, 1);
  assert.equal(second.updatedCount, 1);
  assert.equal(second.failedCount, 0);
  assert.equal(reloaded.list().find(p => p.name === 'Soft Airshow').params.shadows, 40);
});

test('Photoshop cross-platform helpers support Windows and macOS, pack subject mask and record SHA-256 provenance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v14-ps-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));

  assert.equal(photoshopEnabled('win32', { RETOUCH_PHOTOSHOP: '1' }), true);
  assert.equal(photoshopEnabled('darwin', { RETOUCH_PHOTOSHOP: '1' }), true);
  assert.equal(photoshopEnabled('darwin', {}), false);
  assert.equal(photoshopEnabled('linux', { RETOUCH_PHOTOSHOP: '1' }), false);

  const fakeApps = join(root, 'Applications');
  const ps2025 = join(fakeApps, 'Adobe Photoshop 2025', 'Adobe Photoshop 2025.app');
  const ps2026 = join(fakeApps, 'Adobe Photoshop 2026', 'Adobe Photoshop 2026.app');
  await mkdir(ps2025, { recursive: true });
  await mkdir(ps2026, { recursive: true });
  assert.equal(findMacPhotoshop(fakeApps, {}), ps2026);
  assert.equal(findMacPhotoshop(fakeApps, { RETOUCH_PHOTOSHOP_APP: ps2025 }), ps2025);

  const winArgs = photoshopFinishArgs('C:\\job', { mix: 0, edges: 25, lift: true, returnTiff: true, hasMask: true }, 'win32');
  assert.ok(winArgs.includes('-HasMask') && winArgs.includes('-ReturnTiff') && winArgs.includes('-Lift'));
  const macArgs = photoshopFinishArgs('/tmp/job', { mix: 0, edges: 25, lift: false, returnTiff: true, hasMask: true }, 'darwin', ps2026);
  assert.equal(macArgs[0], '-l');
  assert.equal(macArgs[1], 'JavaScript');
  assert.match(macArgs[2], /finish\.macos\.js$/);
  assert.equal(macArgs[8], '1'); // hasMask
  assert.equal(macArgs[9], ps2026);

  // Handoff with matching-dimension AI subject mask produces subject-mask.png + provenance.json.
  const src = await make16BitTiff(join(root, 'frame.tif'), 80, 60);
  const maskFile = join(root, 'subject.png');
  const maskRaw = Buffer.alloc(80 * 60, 0);
  for (let y = 15; y < 45; y++) for (let x = 20; x < 60; x++) maskRaw[y * 80 + x] = 255;
  await sharp(maskRaw, { raw: { width: 80, height: 60, channels: 1 } }).png().toFile(maskFile);

  const jobDir = join(root, 'ps-job');
  let capturedOpts = null;
  const out = await handoffPhotoshop(
    src,
    jobDir,
    { isDenoised: true, maskFile, provenance: { version: 'protect-abc', base: 'local' } },
    async (dir, opts) => {
      capturedOpts = opts;
      await writeFile(join(dir, 'natural.psd'), Buffer.from('8BPS-mock'));
      await writeFile(join(dir, 'natural.jpg'), Buffer.from('FFD8-mock'));
      await make16BitTiff(join(dir, 'natural.tif'), 80, 60, [112, 126, 141]);
    }
  );
  assert.equal(capturedOpts.hasMask, true);
  assert.equal(out.hasSubjectMask, true);
  assert.equal(existsSync(join(jobDir, 'subject-mask.png')), true);
  const maskMeta = await sharp(join(jobDir, 'subject-mask.png')).metadata();
  assert.deepEqual([maskMeta.width, maskMeta.height, maskMeta.channels, maskMeta.depth], [80, 60, 4, 'ushort']);

  const prov = JSON.parse(await readFile(join(jobDir, 'provenance.json'), 'utf8'));
  assert.equal(prov.sourceSha256, await hash(src));
  assert.equal(prov.hasSubjectMask, true);
  assert.match(prov.maskSha256, /^[0-9a-f]{64}$/);
  assert.match(prov.tiffSha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(prov).includes(root), false);
});

test('Studio HTTP endpoints and MCP studio_sidecar_plan support batch XMP import and isolated sidecar sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v14-http-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const { server, book, url } = await serve(root, { port: 0 });
  t.after(() => server.close());

  const post = (path, body) => fetch(url + path, {
    method: 'POST',
    headers: { origin: url, 'X-Studio': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  // 1. Batch import XMP presets over HTTP
  const batchRes = await post('/action', {
    op: 'importProfilesXmp',
    genre: 'landscape',
    files: [
      { filename: 'sunset.xmp', content: toXmp({ exposure: 20, temperature: 18, highlights: -35 }, { name: 'Sunset Gold' }) },
      { filename: 'bad.xmp', content: '<not-xmp/>' }
    ]
  });
  assert.equal(batchRes.status, 200);
  const batchBody = await batchRes.json();
  assert.equal(batchBody.importedCount, 1);
  assert.equal(batchBody.failedCount, 1);
  assert.equal(batchBody.profiles.some(p => p.name === 'Sunset Gold'), true);

  // 2. Create demo project, wait for all background scan jobs to finish, mark pick + stars, dry-run sidecar plan via HTTP and MCP, export sidecar bundle
  const demoRes = await post('/action', { op: 'demo' });
  const { id } = await demoRes.json();
  const p = book.project(id);
  const deadline = Date.now() + 15000;
  while (p.jobs.some(j => j.status === 'queued' || j.status === 'running') && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 40));
  }
  await book.drain();
  const f1 = p.items[0];
  const markRes = await post(`/action?id=${id}`, { op: 'mark', frame: f1.id, mark: 'edit', stars: 5 });
  assert.equal(markRes.status, 200);

  const planRes = await fetch(`${url}/sidecar-plan?id=${id}&mark=edit&includeLabel=1`);
  assert.equal(planRes.status, 200);
  const plan = await planRes.json();
  assert.equal(plan.total, 1);
  assert.equal(plan.items[0].stars, 5);
  assert.equal(plan.items[0].label, 'Green');

  // Verify MCP read-only sidecar_plan contract
  assert.ok(operations.sidecar_plan);
  const mcpPlan = await handleStudio(book, { op: 'sidecar_plan', args: { project: id, mark: 'edit', includeLabel: true } });
  assert.equal(mcpPlan.total, 1);
  assert.equal(mcpPlan.items[0].pickFlag, 'pick');
  assert.equal(JSON.stringify(mcpPlan).includes(root), false);

  const exportRes = await post(`/action?id=${id}`, { op: 'exportSidecar', mark: 'edit', includeLabel: true, mergeExisting: true });
  assert.equal(exportRes.status, 200);
  const exported = await exportRes.json();
  assert.equal(exported.count, 1);
  assert.equal(existsSync(join(exported.dir, 'sidecar-manifest.json')), true);

  // Cache cleanup must preserve exported sidecar bundle
  await book.clearCache(p);
  assert.equal(existsSync(join(exported.dir, 'sidecar-manifest.json')), true);
});
