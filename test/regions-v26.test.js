import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createRegionAgent } from '../studio/region-agent.js';
import {
  mergeRegionReviews, acceptObjectReview, rejectObjectReview,
  previewRegionsWithPending, renderObjectReviewCard
} from '../studio/ui/region-review.js';
import { Book } from '../studio/book.js';
import { serve } from '../studio/server.js';
import { readSrgb16Raw } from '../src/icc16.js';
import { settings } from '../studio/ui/color.js';
import { setLang, dict } from '../studio/ui/i18n.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const btn = (op, label, cls = '', extra = '') => `<button class="${cls}" data-do="${op}" ${extra}>${label}</button>`;

async function makeFourRegionScene(file, w = 240, h = 160) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Neutral dark-mid background
      let r = 64, g = 78, b = 96;
      // Obj 1 (bottom-left red boat in shadow)
      if (x >= 20 && x < 96 && y >= 96 && y < 144) { r = 110; g = 46; b = 38; }
      // Obj 2 (top-right bright sun - locked)
      if (x >= 168 && x < 220 && y >= 16 && y < 60) { r = 248; g = 240; b = 205; }
      // Obj 3 (top-left patch - failure test)
      if (x >= 18 && x < 92 && y >= 16 && y < 64) { r = 95; g = 115; b = 135; }
      // Obj 4 (bottom-right forest shadow)
      if (x >= 144 && x < 224 && y >= 96 && y < 146) { r = 42; g = 74; b = 52; }
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile('srgb').png().toFile(file);
}

test('v2.6 local per-object AI produces per-note traceability and strictly isolates failures from siblings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v26-local-'));
  try {
    const scene = join(dir, 'scene.png');
    await makeFourRegionScene(scene);

    const objects = [
      {
        id: 1, name: '红色小舟',
        polygons: [box(0.08, 0.60, 0.40, 0.90)],
        notes: [
          { type: 'adjust', text: '提亮阴影，红色保持自然' },
          { type: 'preserve', text: '保留船沿纹理' }
        ],
        params: {}, feather: 4
      },
      {
        id: 2, name: '太阳高光',
        polygons: [box(0.70, 0.10, 0.92, 0.38)],
        notes: [{ type: 'lock', text: '锁定太阳高光' }],
        params: {}, feather: 0
      },
      {
        id: 3, name: '模糊与冲突区',
        polygons: [box(0.08, 0.10, 0.38, 0.40)],
        notes: [
          { type: 'adjust', text: '整体提亮一点' },
          { type: 'adjust', text: '整体压暗一点' }
        ],
        params: { contrast: 5 }, feather: 4
      },
      {
        id: 4, name: '右下树林',
        polygons: [box(0.60, 0.60, 0.93, 0.91)],
        notes: [{ type: 'adjust', text: '轻提暗部细节，稍微暖一点' }],
        params: {}, feather: 4
      }
    ];

    const runAgent = createRegionAgent();
    const out = await runAgent(scene, objects, { editor: 'local', reviewer: 'local', rounds: 2, genre: 'landscape', lang: 'zh' });
    assert.equal(out.results.length, 4);
    const byId = Object.fromEntries(out.results.map(r => [r.id, r]));

    // Obj 1: succeeded, pending user accept, 0 outside drift, every note traced
    assert.equal(byId[1].status, 'pending');
    assert.equal(byId[1].outsideMaxDiff, 0);
    assert.ok(byId[1].proposedParams.shadows > 0);
    assert.equal(byId[1].noteTrace.length, 2);
    assert.equal(byId[1].noteTrace[0].status, 'fulfilled');
    assert.equal(byId[1].noteTrace[1].status, 'guarded');
    assert.ok(Object.keys(byId[1].noteTrace[0].appliedParams).length > 0);

    // Obj 2: locked, untouched
    assert.equal(byId[2].status, 'locked');
    assert.deepEqual(byId[2].proposedParams, {});
    assert.equal(byId[2].outsideMaxDiff, 0);
    assert.equal(byId[2].noteTrace[0].status, 'locked');

    // Obj 3: failed due to contradiction; original params preserved, did NOT pollute siblings
    assert.equal(byId[3].status, 'failed');
    assert.equal(byId[3].conflict, true);
    assert.deepEqual(byId[3].proposedParams, {});
    assert.deepEqual(byId[3].beforeParams, { contrast: 5 });

    // Obj 4 (after failing Obj 3): still succeeded cleanly with 0 outside drift!
    assert.equal(byId[4].status, 'pending');
    assert.equal(byId[4].outsideMaxDiff, 0);
    assert.ok(byId[4].proposedParams.shadows > 0);
    assert.ok(byId[4].proposedParams.temperature > 0);
    assert.equal(byId[4].noteTrace[0].status, 'fulfilled');

    // Independent Accept / Reject / Preview / Revert / Redo state machine
    let reviewMap = mergeRegionReviews({}, out.results, out.engine);

    // Non-destructive preview of Obj 4 does NOT mutate committed objects
    const previewed = previewRegionsWithPending(objects, reviewMap, 4);
    assert.deepEqual(objects[3].params, {});
    assert.ok(previewed[3].params.shadows > 0);
    assert.deepEqual(previewed[0].params, {});

    // Accept ONLY Obj 1 -> siblings byte-identical
    const afterAccept1 = acceptObjectReview(objects, reviewMap, 1);
    assert.equal(afterAccept1.changed, true);
    assert.equal(afterAccept1.reviewMap[1].status, 'accepted');
    assert.deepEqual(afterAccept1.regions[0].params, byId[1].proposedParams);
    assert.deepEqual(afterAccept1.regions[1], objects[1]);
    assert.deepEqual(afterAccept1.regions[2], objects[2]);
    assert.deepEqual(afterAccept1.regions[3], objects[3]);

    // Reject Obj 4 -> Obj 1 remains accepted and untouched
    const afterReject4 = rejectObjectReview(afterAccept1.regions, afterAccept1.reviewMap, 4);
    assert.equal(afterReject4.changed, true);
    assert.equal(afterReject4.reviewMap[4].status, 'rejected');
    assert.deepEqual(afterReject4.regions[3].params, {});
    assert.deepEqual(afterReject4.regions[0].params, byId[1].proposedParams);

    // Render 16-bit TIFF with accepted Obj 1 & rejected Obj 4: verify Obj 1 changed, Obj 4 & Locked Obj 2 untouched
    const book = new Book(join(dir, 'studio'));
    const p = book.create('V26 16bit');
    book.add(p, [{ file: scene, name: 'scene.png' }]);
    await book.drain();
    book.action(p, { op: 'grade', frame: 1, base: 'original', params: settings(), regions: afterReject4.regions });
    await book.drain();
    const gk = Object.keys(p.items[0].versions).find(k => k.startsWith('grade-'));
    const origRaw = await readSrgb16Raw(p.items[0].versions.original.file);
    const gradRaw = await readSrgb16Raw(p.items[0].versions[gk].file);
    let boatDelta = 0, lockMaxDiff = 0, rejectedMaxDiff = 0;
    for (let y = 0; y < 160; y++) {
      for (let x = 0; x < 240; x++) {
        const i = (y * 240 + x) * 3;
        if (x >= 30 && x < 84 && y >= 106 && y < 134) boatDelta += Math.abs(gradRaw.pixels[i] - origRaw.pixels[i]);
        if (x >= 174 && x < 214 && y >= 22 && y < 54) {
          for (let c = 0; c < 3; c++) lockMaxDiff = Math.max(lockMaxDiff, Math.abs(gradRaw.pixels[i + c] - origRaw.pixels[i + c]));
        }
        if (x >= 154 && x < 214 && y >= 106 && y < 136) {
          for (let c = 0; c < 3; c++) rejectedMaxDiff = Math.max(rejectedMaxDiff, Math.abs(gradRaw.pixels[i + c] - origRaw.pixels[i + c]));
        }
      }
    }
    assert.ok(boatDelta > 50_000, 'Accepted Obj 1 must visibly update in 16-bit TIFF');
    assert.equal(lockMaxDiff, 0, 'Locked Obj 2 must have 0-bit drift');
    assert.equal(rejectedMaxDiff, 0, 'Rejected Obj 4 must have 0-bit drift');

    // Revert accepted Obj 1 restores exact beforeParams
    const afterRevert1 = rejectObjectReview(afterReject4.regions, afterReject4.reviewMap, 1);
    assert.equal(afterRevert1.reviewMap[1].status, 'rejected');
    assert.deepEqual(afterRevert1.regions[0].params, {});

    // Redo ONLY Obj 1 (attempt 2) runs cleanly from beforeParams without compounding
    const redoOut = await runAgent(scene, afterRevert1.regions, {
      objectId: 1, editor: 'local', reviewer: 'local', rounds: 2, attempt: 2,
      beforeParamsById: { 1: {} }
    });
    assert.equal(redoOut.results.length, 1);
    assert.equal(redoOut.results[0].attempt, 2);
    assert.equal(redoOut.results[0].status, 'pending');
    assert.ok(redoOut.results[0].proposedParams.shadows > 0);
    assert.ok(redoOut.results[0].proposedParams.shadows <= byId[1].proposedParams.shadows, 'Attempt 2 explores gentler pass rather than compounding');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.6 external providers require consent, isolate per-object CLI failures, and never send images to agy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v26-ext-'));
  try {
    const scene = join(dir, 'scene.png');
    await makeFourRegionScene(scene);

    const objects = [
      { id: 1, name: 'Obj1', polygons: [box(0.08, 0.60, 0.40, 0.90)], notes: [{ type: 'adjust', text: '提亮阴影' }], params: {}, feather: 4 },
      { id: 2, name: 'SunLock', polygons: [box(0.70, 0.10, 0.92, 0.38)], notes: [{ type: 'lock', text: '锁定' }], params: {}, feather: 0 },
      { id: 3, name: 'FailingObj', polygons: [box(0.08, 0.10, 0.38, 0.40)], notes: [{ type: 'adjust', text: '压暗高光' }], params: { contrast: 4 }, feather: 4 },
      { id: 4, name: 'AfterFailObj', polygons: [box(0.60, 0.60, 0.93, 0.91)], notes: [{ type: 'adjust', text: '提亮暗部' }], params: {}, feather: 4 }
    ];

    const calls = [];
    const mockExternal = async (provider, prompt, imageBuf) => {
      calls.push({ provider, hasImage: imageBuf != null, prompt });
      if (provider === 'agy') assert.equal(imageBuf, null, 'agy stats-only must never receive images');
      if (prompt.includes('压暗高光')) {
        // Simulate external CLI returning corrupt/out-of-bounds response for Obj 3 ONLY
        return JSON.stringify({ delta: { exposure: 999 }, reason: 'invalid overflow' });
      }
      if (prompt.includes('Compare candidate ROI')) {
        return JSON.stringify({ preferCandidate: true, score: 86, delta: {}, reason: 'Clean local improvement' });
      }
      return JSON.stringify({ delta: { shadows: 14, temperature: 4 }, reason: 'Lift shadows gently' });
    };

    const runAgent = createRegionAgent(mockExternal);

    // Consent gate enforced
    await assert.rejects(
      () => runAgent(scene, objects, { editor: 'agy', reviewer: 'codex', rounds: 1, consent: false }),
      /Explicit consent required/
    );

    // Run with consent: Obj 3 fails cleanly, Obj 2 (lock) never calls CLI, Obj 1 & Obj 4 succeed!
    const out = await runAgent(scene, objects, { editor: 'agy', reviewer: 'codex', rounds: 1, consent: true });
    const byId = Object.fromEntries(out.results.map(r => [r.id, r]));
    assert.equal(byId[1].status, 'pending');
    assert.equal(byId[1].proposedParams.shadows, 14);
    assert.equal(byId[2].status, 'locked');
    assert.equal(byId[3].status, 'failed');
    assert.deepEqual(byId[3].proposedParams, {});
    assert.equal(byId[4].status, 'pending');
    assert.equal(byId[4].proposedParams.shadows, 14);
    // Verify locked SunLock never triggered an external call
    assert.ok(!calls.some(c => c.prompt.includes('锁定')));
    // Verify codex reviewer received bounded JPEG images while agy received null
    assert.ok(calls.some(c => c.provider === 'codex' && c.hasImage));
    assert.ok(calls.filter(c => c.provider === 'agy').every(c => !c.hasImage));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.6 review UI card escapes XSS, displays per-note traceability, and HTTP route works end-to-end', async () => {
  // Verify zh/en i18n parity for all v2.6 keys
  for (const k of Object.keys(dict.zh).filter(x => x.startsWith('regRev') || x.startsWith('regTrace_'))) {
    assert.ok(Object.hasOwn(dict.en, k), `Missing en key: ${k}`);
  }

  setLang('zh');
  const html = renderObjectReviewCard({
    id: 7,
    name: 'Boat',
    status: 'pending',
    attempt: 2,
    engine: { editor: 'local', reviewer: 'local', rounds: 2 },
    outsideMaxDiff: 0,
    keptRound: 1,
    roundsRun: 1,
    reason: '<img src=x onerror=alert(1)>',
    proposedParams: { shadows: 18, exposure: 15 },
    noteTrace: [
      {
        noteIndex: 0, type: 'adjust', text: '<script>xss()</script>',
        status: 'fulfilled', appliedParams: { shadows: 18 }, evidence: '<b>safe</b>'
      }
    ],
    history: ['第 1 轮：采用 (84)']
  }, btn, esc, false);

  assert.ok(!html.includes('<script>xss()'), 'Note text must be HTML escaped');
  assert.ok(!html.includes('<img src=x'), 'Reason must be HTML escaped');
  assert.ok(!html.includes('<b>safe</b>'), 'Evidence must be HTML escaped');
  assert.match(html, /data-note-index="0"/);
  assert.match(html, /\+0\.15 EV/);
  assert.match(html, /data-do="reg-acceptRev" data-value="7"/);
  assert.match(html, /data-do="reg-rejectRev" data-value="7"/);
  assert.match(html, /data-do="reg-redoRev" data-value="7"/);

  // HTTP route test
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v26-http-'));
  let srv;
  try {
    const scene = join(dir, 'scene.png');
    await makeFourRegionScene(scene);
    const started = await serve(join(dir, 'studio'), { port: 0, open: false });
    srv = started.server;
    const { url, book } = started;

    const modRes = await fetch(url + '/region-review.js');
    assert.equal(modRes.status, 200);
    assert.match(modRes.headers.get('content-type'), /javascript/);

    const p = book.create('HTTP V26');
    book.add(p, [{ file: scene, name: 'scene.png' }]);
    await book.drain();
    book.action(p, { op: 'trial', frame: 1, engines: ['original'] });
    await book.drain();

    // Cross-origin rejected
    const bad = await fetch(url + '/region-grade-agent?id=' + p.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ frame: 1, objects: [] })
    });
    assert.equal(bad.status, 400);

    // Valid local per-object AI call
    const ok = await fetch(url + '/region-grade-agent?id=' + p.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio': 'local', Origin: url },
      body: JSON.stringify({
        frame: 1,
        version: 'original',
        editor: 'local',
        reviewer: 'local',
        rounds: 2,
        objects: [
          { id: 1, name: 'Boat', polygons: [box(0.08, 0.60, 0.40, 0.90)], notes: [{ type: 'adjust', text: '提亮阴影' }], params: {}, feather: 4 },
          { id: 2, name: 'LockSun', polygons: [box(0.70, 0.10, 0.92, 0.38)], notes: [{ type: 'lock', text: '锁定' }], params: {}, feather: 0 }
        ]
      })
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.results.length, 2);
    assert.equal(data.results[0].status, 'pending');
    assert.equal(data.results[0].outsideMaxDiff, 0);
    assert.equal(data.results[1].status, 'locked');
  } finally {
    if (srv) {
      srv.closeAllConnections();
      await new Promise(done => srv.close(done));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
