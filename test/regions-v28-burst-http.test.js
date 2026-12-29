import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { serve } from '../studio/server.js';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';
import { readSrgb16Raw } from '../src/icc16.js';
import { renderBurstDialogHtml } from '../studio/ui/region-burst-panel.js';
import { setLang, dict } from '../studio/ui/i18n.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

async function writeFrame16(file, w, h, painter) {
  const px = new Uint16Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = painter(x, y, w, h);
      const i = (y * w + x) * 3;
      px[i] = Math.max(0, Math.min(65535, Math.round(r)));
      px[i + 1] = Math.max(0, Math.min(65535, Math.round(g)));
      px[i + 2] = Math.max(0, Math.min(65535, Math.round(b)));
    }
  }
  await sharp(px, { raw: { width: w, height: h, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
  return px;
}

function makeAirshowPainter({ planes, hasLock = true, warmScene = false, empty = false }) {
  return (x, y) => {
    if (warmScene) {
      // Distinct warm sunset/indoor foreign scene
      return [54000, 32000 + ((x * 40) % 6000), 12000 + ((y * 30) % 4000)];
    }
    if (!empty) {
      for (const pl of planes) {
        if (x >= pl.x0 && x < pl.x1 && y >= pl.y0 && y < pl.y1) {
          if (hasLock && pl.lock) {
            const lk = pl.lock;
            if (x >= lk.x0 && x < lk.x1 && y >= lk.y0 && y < lk.y1) {
              return [60000, 12000, 12000]; // Crisp red stencil ID inside dark fuselage
            }
          }
          // Dark blue-grey aircraft fuselage
          return [14000, 15500, 17500];
        }
      }
    }
    // Cool overcast sky
    return [44000, 46000, 49500];
  };
}

test('v2.8 burst UI renders 3 columns, XSS-safe badges, pilot gate, and zh/en parity', () => {
  const zhKeys = Object.keys(dict.zh);
  const enKeys = Object.keys(dict.en);
  assert.equal(zhKeys.length, enKeys.length);
  for (const k of zhKeys) assert.ok(Object.hasOwn(dict.en, k), `Missing en key: ${k}`);

  setLang('zh');
  const baseBatch = {
    schema: 'shibaraw-region-burst/1',
    id: 'b1',
    templateId: 't1',
    templateVersion: 1,
    templateName: '<script>tpl()</script>',
    anchorFrameId: 1,
    model: 'local-cc-v1',
    pilotConfirmed: false,
    pilotFrameIds: [2],
    representativeFrameIds: [2, 3, 4],
    frames: [
      {
        frameId: 2, frameName: '<b>f2.tif</b>', status: 'matched', confidence: 0.91,
        maskSource: 'perceptual-cc', reasons: [], elapsedMs: 12, applied: true,
        previewPolygons: [{ id: 1, name: 'Plane', locked: false, polygons: [box(0.2, 0.2, 0.6, 0.7)] }, { id: 2, name: 'ID', locked: true, polygons: [box(0.3, 0.3, 0.4, 0.4)] }]
      },
      {
        frameId: 3, frameName: 'f3.tif', status: 'review', confidence: 0.54,
        maskSource: 'perceptual-cc', reasons: ['ambiguous_targets'], elapsedMs: 15
      },
      {
        frameId: 4, frameName: 'f4.tif', status: 'unmatched', confidence: 0.2,
        maskSource: 'perceptual-cc', reasons: ['lock_missing'], elapsedMs: 10, userSkipped: true,
        failed: true, error: '<img src=x onerror=alert(1)>'
      }
    ]
  };

  const html = renderBurstDialogHtml({
    templates: [{ id: 't1', name: '<script>tpl()</script>', templateVersion: 1, objects: [{ id: 1 }, { id: 2 }] }],
    selectedTemplateId: 't1',
    activeBatch: baseBatch,
    frames: [{ id: 1, name: 'f1.tif' }, { id: 2, name: 'f2.tif' }, { id: 3, name: 'f3.tif' }, { id: 4, name: 'f4.tif' }],
    anchorFrameId: 1,
    selectedFrameIds: [2, 3, 4],
    projectId: 'p1'
  });

  assert.ok(!html.includes('<script>tpl()'), 'template name must be escaped');
  assert.ok(!html.includes('<b>f2.tif</b>'), 'frame name must be escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'error text must be escaped');
  assert.match(html, /data-burst-col="matched"/);
  assert.match(html, /data-burst-col="review"/);
  assert.match(html, /data-burst-col="unmatched"/);
  assert.match(html, /stroke-dasharray="3 2"/, 'locked polygon must use dashed stroke');
  assert.match(html, /data-burst-do="remaining" disabled/, 'remaining must stay disabled before pilotConfirmed');
  assert.match(html, /data-applied="1"/);
  assert.match(html, /data-skipped="1"/);
  assert.match(html, /data-failed="1"/);

  const confirmedHtml = renderBurstDialogHtml({
    templates: [{ id: 't1', name: 'Airshow', templateVersion: 1, objects: [{ id: 1 }] }],
    selectedTemplateId: 't1',
    activeBatch: { ...baseBatch, pilotConfirmed: true },
    frames: [{ id: 1, name: 'f1.tif' }, { id: 2, name: 'f2.tif' }],
    anchorFrameId: 1,
    selectedFrameIds: [2],
    projectId: 'p1'
  });
  assert.match(confirmedHtml, /data-burst-do="remaining"(?! disabled)/, 'remaining enabled after pilotConfirmed');

  setLang('en');
  assert.match(renderBurstDialogHtml({ templates: [], frames: [] }), /Burst Group Local Region Reuse/);
  setLang('zh');
});

test('v2.8 end-to-end HTTP burst reuse: privacy template, 3-col plan, pilot-3 gate, mismatch skip, lock=0, restart idempotency, single-frame fix & rollback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-v28-e2e-'));
  let server;
  try {
    const w = 240, h = 160;
    const planeSpec = (x0, y0, s = 1) => {
      const pw = Math.round(72 * s), ph = Math.round(52 * s);
      const lx0 = x0 + Math.round(pw * 0.25), ly0 = y0 + Math.round(ph * 0.25);
      return { x0, y0, x1: x0 + pw, y1: y0 + ph, lock: { x0: lx0, y0: ly0, x1: lx0 + Math.round(18 * s), y1: ly0 + Math.round(14 * s) } };
    };
    const specs = [
      { id: 1, name: '01_anchor.tif', opts: { planes: [planeSpec(40, 48, 1.0)] } },
      { id: 2, name: '02_shift_scale.tif', opts: { planes: [planeSpec(105, 58, 1.12)] } },
      { id: 3, name: '03_left.tif', opts: { planes: [planeSpec(20, 42, 0.95)] } },
      { id: 4, name: '04_down.tif', opts: { planes: [planeSpec(75, 76, 1.0)] } },
      { id: 5, name: '05_extra.tif', opts: { planes: [planeSpec(128, 36, 0.92)] } },
      { id: 6, name: '06_two_similar.tif', opts: { planes: [planeSpec(24, 52, 0.9), planeSpec(138, 52, 0.9)] } },
      { id: 7, name: '07_foreign.tif', opts: { planes: [], warmScene: true } },
      { id: 8, name: '08_empty.tif', opts: { planes: [], empty: true } },
      { id: 9, name: '09_lock_lost.tif', opts: { planes: [planeSpec(64, 54, 1.0)], hasLock: false } }
    ];

    const files = new Map();
    const hashes = new Map();
    const stats = new Map();
    for (const sp of specs) {
      const fpath = join(dir, sp.name);
      await writeFrame16(fpath, w, h, makeAirshowPainter(sp.opts));
      files.set(sp.id, fpath);
      hashes.set(sp.id, await hash(fpath));
      stats.set(sp.id, await stat(fpath));
    }

    const studioRoot = join(dir, 'studio');
    const started = await serve(studioRoot, { port: 0, open: false });
    server = started.server;

    // 1. Static JS allowlist serves new v2.8 browser modules
    for (const route of ['/region-burst.js', '/region-burst-panel.js']) {
      const r = await fetch(started.url + route);
      assert.equal(r.status, 200, route);
      assert.match(r.headers.get('content-type') || '', /javascript/);
    }

    // 2. Register synthetic frames in Book
    const proj = started.book.create('v28-burst');
    proj.genre = 'airshow';
    const baseQa = {
      width: w, height: h, warnings: [],
      shadow: { mean: 64, noise: 1.5, chroma: 1.0, edge: 0.1 },
      detail: { mean: 64, noise: 1.5, chroma: 1.0, edge: 1.2 }
    };
    for (const sp of specs) {
      const fp = files.get(sp.id), st = stats.get(sp.id);
      proj.items.push({
        id: sp.id, name: sp.name, source: fp, size: st.size, time: st.mtimeMs,
        mark: sp.id <= 5 ? 'edit' : 'hold', choice: 'original', group: 1, similar: specs.length,
        analysis: { width: w, height: h, focus: 80, score: 80, detail: [0.3, 0.5], shadow: [0.1, 0.1] },
        versions: { original: { file: fp, qa: { ...baseQa } } }
      });
    }
    started.book.save();

    const p1 = specs[0].opts.planes[0];
    const anchorRegions = [
      {
        id: 1, name: 'Plane',
        polygons: [box(p1.x0 / w, p1.y0 / h, p1.x1 / w, p1.y1 / h)],
        notes: [{ type: 'adjust', text: 'PRIVATE NOTE DO NOT COPY TO TEMPLATE' }],
        params: { exposure: 35, contrast: 10 }, feather: 0, enabled: true
      },
      {
        id: 2, name: 'Stencil ID',
        polygons: [box(p1.lock.x0 / w, p1.lock.y0 / h, p1.lock.x1 / w, p1.lock.y1 / h)],
        notes: [{ type: 'lock', text: 'secret tail number' }],
        params: {}, feather: 0, enabled: true
      }
    ];

    // 3. Security: cross-site and invalid payload rejected with 400
    const cross = await fetch(started.url + '/region-burst-plan?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', 'X-Studio': 'local' },
      body: JSON.stringify({ templateId: 'x', anchorFrame: 1, targetFrames: [2] })
    });
    assert.equal(cross.status, 400);

    const badTpl = await fetch(started.url + '/region-burst-plan?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ templateId: 'missing', anchorFrame: 1, anchorVersion: 'original', targetFrames: [2] })
    });
    assert.equal(badTpl.status, 400);

    // 4. Save privacy-safe burst template
    const tplRes = await fetch(started.url + '/region-burst-template?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ frame: 1, version: 'original', name: 'Airshow Plane', objects: anchorRegions, genre: 'airshow' })
    });
    assert.equal(tplRes.status, 200);
    const { template } = await tplRes.json();
    const tplStr = JSON.stringify(template);
    assert.equal(template.schema, 'shibaraw-region-template/1');
    assert.ok(!tplStr.includes('PRIVATE NOTE'), 'default template must omit personal note text');
    assert.ok(!tplStr.includes('secret tail number'), 'default template must omit lock note text');
    assert.ok(!tplStr.includes('polygons'), 'template must never copy absolute polygons');
    assert.ok(!tplStr.includes('baseSha256'), 'template must never leak hashes');
    assert.ok(!tplStr.includes(dir), 'template must never leak paths');

    // Save anchor draft so server plan picks it up cleanly
    started.book.action(proj, { op: 'saveRegions', frame: 1, baseVersion: 'original', objects: anchorRegions });

    // 5. Plan burst sequence across frames 2..9 (with duplicate id 2 to verify deduplication)
    const planRes = await fetch(started.url + '/region-burst-plan?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ templateId: template.id, anchorFrame: 1, anchorVersion: 'original', targetFrames: [2, 2, 3, 4, 5, 6, 7, 8, 9] })
    });
    assert.equal(planRes.status, 200);
    const { batch } = await planRes.json();
    assert.equal(batch.frames.length, 8, 'duplicate targetFrames must be deduplicated');
    const byId = new Map(batch.frames.map(fr => [fr.frameId, fr]));
    assert.equal(byId.get(2).frameName, '02_shift_scale.tif', 'frameName must be preserved');
    assert.equal(byId.get(2).sourceSha256, hashes.get(2), 'sourceSha256 must be preserved for stale-base guard');

    for (const id of [2, 3, 4, 5]) assert.equal(byId.get(id).status, 'matched', `frame ${id} should match`);
    assert.equal(byId.get(6).status, 'review', 'two similar targets must pause in review');
    assert.equal(byId.get(6).flags.ambiguous, true);
    assert.equal(byId.get(7).status, 'unmatched', 'foreign scene must be unmatched');
    assert.equal(byId.get(7).flags.sceneMismatch, true);
    assert.equal(byId.get(8).status, 'unmatched', 'empty frame must be unmatched');
    assert.equal(byId.get(8).flags.subjectMissing, true);
    assert.equal(byId.get(9).status, 'unmatched', 'missing lock must be unmatched');
    assert.equal(byId.get(9).flags.lockLost, true);
    assert.equal(batch.representativeFrameIds.length, 3);

    // 6. Remaining MUST be blocked before pilot confirmation
    const blockedRem = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'remaining', batchId: batch.id })
    });
    assert.equal(blockedRem.status, 400);

    // 7. Run pilot (max 3), confirm pilot, then apply remaining
    const pilotRes = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'pilot', batchId: batch.id })
    });
    assert.equal(pilotRes.status, 200);
    const pilotOut = await pilotRes.json();
    assert.equal(pilotOut.batch.pilotFrameIds.length, 3);

    const confRes = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'confirmPilot', batchId: batch.id })
    });
    assert.equal(confRes.status, 200);

    const remRes = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'remaining', batchId: batch.id })
    });
    assert.equal(remRes.status, 200);
    const remOut = await remRes.json();
    assert.equal(remOut.batch.summary.applied, 4, 'only the 4 matched frames may be applied');
    for (const badId of [6, 7, 8, 9]) {
      assert.equal(proj.items.find(x => x.id === badId).regions, undefined, `mismatched frame ${badId} must NOT receive regions`);
    }

    while (started.book.busy || proj.jobs.some(j => j.status === 'queued' || j.status === 'running')) {
      await started.book.drain();
      await new Promise(r => setTimeout(r, 20));
    }

    // Verify 16-bit lock pixel invariance on matched translated+scaled frame 2
    const f2 = proj.items.find(x => x.id === 2);
    const g2Key = Object.keys(f2.versions).find(k => k.startsWith('grade-'));
    assert.ok(g2Key, 'matched frame 2 must render 16-bit grade');
    const orig2 = await readSrgb16Raw(files.get(2));
    const grad2 = await readSrgb16Raw(f2.versions[g2Key].file);
    const lk2 = specs[1].opts.planes[0].lock;
    let lockMaxDiff = 0;
    for (let y = lk2.y0 + 2; y < lk2.y1 - 2; y++) {
      for (let x = lk2.x0 + 2; x < lk2.x1 - 2; x++) {
        const idx = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) {
          lockMaxDiff = Math.max(lockMaxDiff, Math.abs(grad2.pixels[idx + c] - orig2.pixels[idx + c]));
        }
      }
    }
    assert.equal(lockMaxDiff, 0, 'Locked stencil on burst frame 2 must remain bit-for-bit identical');

    // 8. Re-running remaining after reload is strictly idempotent (zero duplicate jobs)
    const jobCountBefore = proj.jobs.length;
    const restarted = new Book(studioRoot);
    const reloadedProj = restarted.project(proj.id);
    assert.equal(reloadedProj.regionTemplates.length, 1);
    assert.equal(reloadedProj.burstBatches.length, 1);
    restarted.action(reloadedProj, { op: 'burstOp', burstOp: 'remaining', batchId: batch.id });
    assert.equal(reloadedProj.jobs.length, jobCountBefore, 'resuming batch must never enqueue duplicate jobs');

    // Verify /state view strips previousDraft
    const view = started.book.view(proj);
    assert.ok(!JSON.stringify(view.burstBatches).includes('previousDraft'));

    // 9. Single-frame correction on frame 6 leaves all other frames untouched
    const f2RegsBefore = JSON.stringify(proj.items.find(x => x.id === 2).regions);
    const fixRes = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({
        op: 'correctFrame', batchId: batch.id, frameId: 6,
        objects: [{ id: 1, name: 'Plane', polygons: [box(0.1, 0.3, 0.4, 0.7)], notes: [{ type: 'adjust', text: 'manual fix' }], params: { exposure: 20 }, feather: 0, enabled: true }]
      })
    });
    assert.equal(fixRes.status, 200);
    const fixOut = await fixRes.json();
    assert.equal(fixOut.batch.frames.find(fr => fr.frameId === 6).corrected, true);
    assert.equal(JSON.stringify(proj.items.find(x => x.id === 2).regions), f2RegsBefore, 'single-frame fix must not mutate sibling frames');

    // 10. Whole-batch rollback restores clean drafts and preserves manual edits with conflict count
    // Simulate manual edit on frame 3 after burst apply
    started.book.action(proj, { op: 'saveRegions', frame: 3, baseVersion: 'original', objects: anchorRegions });
    const rbRes = await fetch(started.url + '/region-burst-apply?id=' + encodeURIComponent(proj.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
      body: JSON.stringify({ op: 'rollback', batchId: batch.id })
    });
    assert.equal(rbRes.status, 200);
    const rbOut = await rbRes.json();
    assert.equal(rbOut.conflictCount, 1, 'manually edited frame 3 must be reported as conflict, not clobbered');
    assert.equal(rbOut.restoredCount, 3, 'frames 2, 4, 5 must be counted as restored');
    assert.equal(proj.items.find(x => x.id === 2).regions, undefined, 'frame 2 draft must revert cleanly');
    assert.ok(proj.items.find(x => x.id === 3).regions?.objects?.length, 'manual edit on frame 3 must be preserved');
    assert.equal(rbOut.batch.summary.applied, 0);

    // P1 regression: stale-base / missing binding / preview-only / baseVersion mismatch must fail closed
    const badApply = started.book.applyBurstFrameEntry(proj, batch, {
      ...byId.get(2), applied: false, touchedByBatch: false, sourceSha256: '0'.repeat(64)
    }, { projectId: proj.id, frameId: 2, baseVersion: 'original', baseSha256: hashes.get(2), orientation: 1, canvas: { width: w, height: h } });
    assert.equal(badApply.failed, true, 'mismatched sourceSha256 must fail closed');
    assert.equal(proj.items.find(x => x.id === 2).regions, undefined, 'stale apply must not write regions');

    const noSha = started.book.applyBurstFrameEntry(proj, batch, {
      ...byId.get(2), applied: false, touchedByBatch: false, sourceSha256: null
    }, { projectId: proj.id, frameId: 2, baseVersion: 'original', baseSha256: hashes.get(2), orientation: 1, canvas: { width: w, height: h } });
    assert.equal(noSha.failed, true, 'preview-only plan without sourceSha256 must fail closed');

    const badVer = started.book.applyBurstFrameEntry(proj, batch, {
      ...byId.get(2), applied: false, touchedByBatch: false
    }, { projectId: proj.id, frameId: 2, baseVersion: 'drunet', baseSha256: hashes.get(2), orientation: 1, canvas: { width: w, height: h } });
    assert.equal(badVer.failed, true, 'mismatched binding.baseVersion must fail closed');

    const noBind = started.book.applyBurstFrameEntry(proj, batch, {
      ...byId.get(2), applied: false, touchedByBatch: false
    }, null, 'binding read failed');
    assert.equal(noBind.failed, true, 'missing/failed binding must fail closed instead of writing binding: null');
    assert.equal(proj.items.find(x => x.id === 2).regions, undefined);

    // P1 regression: generic POST /action rejects internal burst ops
    for (const forbiddenOp of ['saveBurstBatch', 'burstOp', 'saveRegionTemplate']) {
      const denyRes = await fetch(started.url + '/action?id=' + encodeURIComponent(proj.id), {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.url, 'X-Studio': 'local' },
        body: JSON.stringify({ op: forbiddenOp })
      });
      assert.equal(denyRes.status, 400, `/action must reject ${forbiddenOp}`);
    }

    // P1 regression: confirmPilot rejects when zero pilot frames applied/corrected
    const fakeEmptyBatch = {
      schema: 'shibaraw-region-burst/1', id: 'empty-pilot', templateId: template.id,
      templateVersion: 1, templateName: 'Empty', anchorFrameId: 1, model: 'local-cc-v1',
      pilotConfirmed: false, pilotFrameIds: [8], representativeFrameIds: [8],
      frames: [{ ...byId.get(8), applied: false, failed: true, corrected: false }]
    };
    started.book.action(proj, { op: 'saveBurstBatch', batch: fakeEmptyBatch });
    assert.throws(() => started.book.action(proj, { op: 'burstOp', burstOp: 'confirmPilot', batchId: 'empty-pilot' }), /No pilot frame succeeded/);

    // P1 regression: rollback must NOT cancel pre-existing queued job not created by batch
    const preJob = { id: 'pre-existing-job', type: 'version', engine: 'grade-pre', frame: 4, status: 'queued', attempt: 0 };
    proj.jobs.push(preJob);
    const rbOwnBatch = {
      schema: 'shibaraw-region-burst/1', id: 'rb-own', templateId: template.id,
      templateVersion: 1, templateName: 'RB', anchorFrameId: 1, model: 'local-cc-v1',
      pilotConfirmed: true, pilotFrameIds: [4], representativeFrameIds: [4],
      frames: [{ ...byId.get(4), applied: true, appliedGradeEngine: 'grade-pre', createdJobIds: [], touchedByBatch: false }]
    };
    started.book.action(proj, { op: 'saveBurstBatch', batch: rbOwnBatch });
    started.book.action(proj, { op: 'burstOp', burstOp: 'rollback', batchId: 'rb-own' });
    assert.equal(preJob.status, 'queued', 'rollback must not cancel pre-existing user job');

    // P1 regression: draft edited since planning skips overwrite; saveRegions marks frame userCorrected
    const editDrift = started.book.applyBurstFrameEntry(proj, batch, {
      ...byId.get(3), applied: false, touchedByBatch: false, planDraftRev: 0
    }, { projectId: proj.id, frameId: 3, baseVersion: 'original', baseSha256: hashes.get(3), orientation: 1, canvas: { width: w, height: h } });
    assert.equal(editDrift.failed, true, 'draftRev changed since planning must block automatic overwrite');

    // Original source files completely untouched
    for (const sp of specs) {
      assert.equal(await hash(files.get(sp.id)), hashes.get(sp.id), `source ${sp.name} mutated`);
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
