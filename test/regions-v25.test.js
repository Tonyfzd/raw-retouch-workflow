import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { segmentClickRegion, SEGMENT_CONFIDENCE_THRESHOLD } from '../studio/region-segment.js';
import { assistRegions, parseNoteIntents, validateLocalVisionUrl, ASSIST_CONFIDENCE_THRESHOLD } from '../studio/region-assist.js';
import { applyRegionEdits, rasterizeRegionMask } from '../studio/ui/regions.js';
import { SUBJECT_UNCERTAIN } from '../subject/model.js';
import { serve } from '../studio/server.js';

const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

async function makeDistinctScene(file, w = 240, h = 160) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Clear high-contrast regions: cool dark-blue lake, bright crimson boat, bright sun
      let r = 34, g = 68, b = 104;
      if (y < h * 0.45) { r = 135; g = 170; b = 205; }
      if (x >= 48 && x < 116 && y >= 92 && y < 134) { r = 202; g = 46; b = 38; }
      if (Math.hypot(x - 190, y - 34) <= 16) { r = 255; g = 248; b = 220; }
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile('srgb').png().toFile(file);
}

async function makeFlatLowContrastScene(file, w = 180, h = 120) {
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      // Smooth low-contrast gradient across whole frame (no clear object boundary)
      const v = 115 + Math.round((x / w) * 14) + Math.round((y / h) * 10);
      buf[i] = v; buf[i + 1] = v; buf[i + 2] = v + 2;
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile('srgb').png().toFile(file);
}

test('v2.5 click-to-select works without models, fuses optional U2-NetP, and gates low confidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v25-seg-'));
  try {
    const scene = join(dir, 'scene.png');
    const flat = join(dir, 'flat.png');
    await makeDistinctScene(scene);
    await makeFlatLowContrastScene(flat);

    // 1. No model installed: local edge-aware click cleanly segments the red boat
    const boatClick = await segmentClickRegion(scene, [82 / 240, 113 / 160], {
      tolerance: 26,
      isInstalledFn: () => false
    });
    assert.equal(boatClick.modelAvailable, false);
    assert.equal(boatClick.modelUsed, false);
    assert.equal(boatClick.mask.source, 'click-local');
    assert.equal(boatClick.lowConfidence, false);
    assert.equal(boatClick.autoApply, true);
    assert.ok(boatClick.confidence >= SEGMENT_CONFIDENCE_THRESHOLD);
    // Boat covers (68 * 42) / (240 * 160) ≈ 7.4% of frame
    assert.ok(boatClick.coverage > 5 && boatClick.coverage < 11, `Expected boat coverage ~7.4%, got ${boatClick.coverage}%`);

    // 2. With mock U2-NetP saliency prior agreeing with the boat
    const salBytes = Buffer.alloc(320 * 320);
    for (let y = 0; y < 320; y++) {
      for (let x = 0; x < 320; x++) {
        const u = x / 320, v = y / 320;
        if (u >= 48 / 240 && u < 116 / 240 && v >= 92 / 160 && v < 134 / 160) {
          salBytes[y * 320 + x] = 255;
        }
      }
    }
    const boatWithModel = await segmentClickRegion(scene, [82 / 240, 113 / 160], {
      tolerance: 26,
      isInstalledFn: () => true,
      detectSubjectFn: async () => ({ bytes: salBytes, coverage: 7.4 })
    });
    assert.equal(boatWithModel.modelUsed, true);
    assert.equal(boatWithModel.mask.source, 'click-u2net');
    assert.equal(boatWithModel.lowConfidence, false);
    assert.ok(boatWithModel.confidence >= boatClick.confidence);

    // 3. When U2-NetP reports SUBJECT_UNCERTAIN, degrades gracefully and flags low confidence
    const uncertainModel = await segmentClickRegion(scene, [82 / 240, 113 / 160], {
      tolerance: 26,
      isInstalledFn: () => true,
      detectSubjectFn: async () => { throw Object.assign(Error('Uncertain'), { code: SUBJECT_UNCERTAIN }); }
    });
    assert.equal(uncertainModel.modelUncertain, true);
    assert.equal(uncertainModel.lowConfidence, true);
    assert.equal(uncertainModel.autoApply, false);

    // 4. Flat low-contrast image leaks across whole frame -> low confidence, autoApply=false
    const flatClick = await segmentClickRegion(flat, [0.5, 0.5], {
      tolerance: 30,
      isInstalledFn: () => false
    });
    assert.equal(flatClick.lowConfidence, true);
    assert.equal(flatClick.autoApply, false);
    assert.equal(flatClick.fallbackManual, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.5 mask refinement (add/subtract brush strokes) fixes mis-selection in 16-bit rendering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v25-ref-'));
  try {
    const scene = join(dir, 'scene.png');
    await makeDistinctScene(scene, 240, 160);
    const click = await segmentClickRegion(scene, [82 / 240, 113 / 160], { isInstalledFn: () => false });

    // Refine the clicked object: subtract right half of boat, add a manual patch in the lake
    const obj = {
      id: 1,
      name: 'Refined Boat',
      polygons: [],
      clickMask: click.mask,
      strokes: [
        { center: [104 / 240, 113 / 160], radius: 0.1, op: 'subtract' },
        { center: [160 / 240, 113 / 160], radius: 0.08, op: 'add' }
      ],
      notes: [{ type: 'adjust', text: '提亮' }],
      params: { exposure: 70 },
      feather: 0
    };

    const mask = rasterizeRegionMask(obj, 240, 160);
    const sample = (px, py) => {
      const lx = px - mask.left, ly = py - mask.top;
      if (lx < 0 || ly < 0 || lx >= mask.w || ly >= mask.h) return 0;
      return mask.alpha[ly * mask.w + lx];
    };
    assert.ok(sample(62, 113) >= 240, 'Left half of clicked boat stays selected');
    assert.equal(sample(104, 113), 0, 'Subtracted mis-selected area must be erased');
    assert.ok(sample(160, 113) >= 240, 'Added brush patch must be included');

    // Verify 16-bit pixels reflect the exact refined mask
    const base = new Uint16Array(240 * 160 * 3).fill(20000);
    const out = new Uint16Array(base);
    applyRegionEdits(out, 240, 160, 3, [obj]);
    const at = (x, y) => out[(y * 240 + x) * 3];
    assert.ok(at(62, 113) > 24500, `Kept clicked region brightened (got ${at(62, 113)})`);
    assert.equal(at(104, 113), 20000, 'Erased region unchanged');
    assert.ok(at(160, 113) > 24500, `Brush-added region brightened (got ${at(160, 113)})`);
    assert.equal(at(62, 113), at(160, 113), 'Full-alpha click and brush-added pixels transform identically');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.5 local note assistance enforces low-confidence and conflict gates + loopback-only local vision', async () => {
  // Loopback URL security checks
  assert.equal(validateLocalVisionUrl('http://127.0.0.1:11434/api/chat'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(validateLocalVisionUrl('http://localhost:8080/v1/chat/completions'), 'http://localhost:8080/v1/chat/completions');
  assert.throws(() => validateLocalVisionUrl('https://api.openai.com/v1/chat/completions'), /http:\/\//);
  assert.throws(() => validateLocalVisionUrl('http://192.168.1.50:11434/api/chat'), /Non-loopback/);
  assert.throws(() => validateLocalVisionUrl('http://user:secret@127.0.0.1:11434/api/chat'), /Credentials forbidden/);

  // Intent parser checks
  const p1 = parseNoteIntents('轻提暗部细节，红色保持自然');
  assert.equal(p1.understood, true);
  assert.ok(p1.effects.shadows > 0 && p1.effects.red < 0);
  const pConflict = parseNoteIntents('整体提亮一点，同时整体压暗一点');
  assert.ok(pConflict.contradictions.length > 0);
  const pVague = parseNoteIntents('弄得高级一点吧');
  assert.equal(pVague.understood, false);

  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v25-assist-'));
  try {
    const scene = join(dir, 'scene.png');
    await makeDistinctScene(scene);

    const objects = [
      {
        id: 1, name: '红色小舟',
        polygons: [box(0.2, 0.58, 0.48, 0.84)],
        notes: [
          { type: 'adjust', text: '提亮阴影，红色保持自然' },
          { type: 'preserve', text: '保留纹理' }
        ],
        params: {}, feather: 6
      },
      {
        id: 2, name: '太阳高光',
        polygons: [box(0.72, 0.1, 0.88, 0.35)],
        notes: [{ type: 'lock', text: '锁定太阳高光' }],
        params: {}, feather: 0
      },
      {
        id: 3, name: '模糊要求对象',
        polygons: [box(0.05, 0.05, 0.3, 0.3)],
        notes: [{ type: 'adjust', text: '感觉不太对，弄好看些' }],
        params: {}, feather: 6
      },
      {
        id: 4, name: '锁定冲突对象',
        polygons: [box(0.35, 0.05, 0.6, 0.3)],
        notes: [
          { type: 'lock', text: '锁定不改' },
          { type: 'adjust', text: '提亮天空' }
        ],
        params: {}, feather: 6
      },
      {
        id: 5, name: '低置信点选对象',
        polygons: [box(0.55, 0.6, 0.85, 0.9)],
        clickMask: {
          width: 16, height: 16,
          bytesB64: Buffer.alloc(256, 255).toString('base64'),
          seed: [0.7, 0.75],
          source: 'click-local',
          confidence: 0.41,
          coverage: 9
        },
        notes: [{ type: 'adjust', text: '稍微暖一点' }],
        params: {}, feather: 6
      }
    ];

    const res = await assistRegions(scene, objects, { genre: 'landscape', isInstalledFn: () => false });
    assert.equal(res.threshold, ASSIST_CONFIDENCE_THRESHOLD);
    const byId = Object.fromEntries(res.objects.map(o => [o.id, o]));

    // Object 1: clear note -> autoApply = true
    assert.equal(byId[1].action, 'apply');
    assert.equal(byId[1].autoApply, true);
    assert.equal(byId[1].lowConfidence, false);
    assert.ok(byId[1].suggestedParams.shadows > 0);
    assert.ok(byId[1].roiStats.coveragePct > 0);

    // Object 2: clean lock -> never edits
    assert.equal(byId[2].action, 'lock');
    assert.equal(byId[2].autoApply, false);
    assert.deepEqual(byId[2].suggestedParams, {});

    // Object 3: ambiguous note -> lowConfidence=true, autoApply=false!
    assert.equal(byId[3].lowConfidence, true);
    assert.equal(byId[3].autoApply, false);

    // Object 4: lock + adjust conflict -> conflict=true, lock wins, autoApply=false!
    assert.equal(byId[4].action, 'lock');
    assert.equal(byId[4].conflict, true);
    assert.equal(byId[4].autoApply, false);
    assert.deepEqual(byId[4].suggestedParams, {});

    // Object 5: low-confidence click mask blocks autoApply even with clear text!
    assert.equal(byId[5].lowConfidence, true);
    assert.equal(byId[5].autoApply, false);

    // Optional loopback local-vision mode with mocked local endpoint still respects lock & conflict gates
    const visionRes = await assistRegions(scene, objects.slice(0, 2), {
      genre: 'landscape',
      mode: 'local-vision',
      isInstalledFn: () => false,
      env: { SHIBARAW_LOCAL_VISION_URL: 'http://127.0.0.1:11434/api/chat', SHIBARAW_LOCAL_VISION_MODEL: 'qwen2.5vl' },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          message: {
            content: JSON.stringify({
              objects: [
                { id: 1, confidence: 0.88, params: { shadows: 20, temperature: 8 }, reason: 'Warm shadows gently' },
                { id: 2, confidence: 0.99, params: { exposure: -50 }, reason: 'Tried to edit locked sun' }
              ]
            })
          }
        })
      })
    });
    assert.equal(visionRes.engine, 'local-vision');
    assert.equal(visionRes.objects[0].autoApply, true);
    assert.equal(visionRes.objects[0].suggestedParams.temperature, 8);
    // Locked object 2 STILL cannot be modified by local vision!
    assert.equal(visionRes.objects[1].action, 'lock');
    assert.deepEqual(visionRes.objects[1].suggestedParams, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v2.5 Studio HTTP routes enforce local origin and serve click-segment & note-assist end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shibaraw-v25-http-'));
  let srv;
  try {
    const scene = join(dir, 'scene.png');
    await makeDistinctScene(scene);
    const started = await serve(join(dir, 'studio'), { port: 0, open: false });
    srv = started.server;
    const { url, book } = started;

    // Static modules served cleanly
    for (const mod of ['/regions.js', '/region-editor.js']) {
      const r = await fetch(url + mod);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /javascript/);
    }

    const p = book.create('HTTP V25');
    book.add(p, [{ file: scene, name: 'scene.png' }]);
    await book.drain();
    const f = p.items[0];
    book.action(p, { op: 'trial', frame: f.id, engines: ['original'] });
    await book.drain();

    // Cross-origin / missing header blocked
    const badRes = await fetch(url + '/region-segment?id=' + p.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ frame: f.id, point: [0.35, 0.7] })
    });
    assert.equal(badRes.status, 400);

    // Valid local click-segment request
    const segRes = await fetch(url + '/region-segment?id=' + p.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio': 'local', Origin: url },
      body: JSON.stringify({ frame: f.id, version: 'original', point: [82 / 240, 113 / 160], tolerance: 26, useModel: false })
    });
    assert.equal(segRes.status, 200);
    const seg = await segRes.json();
    assert.equal(seg.lowConfidence, false);
    assert.ok(seg.mask?.bytesB64?.length > 10);

    // Valid local note-assist request using the segmented click mask
    const assistRes = await fetch(url + '/region-assist?id=' + p.id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio': 'local', Origin: url },
      body: JSON.stringify({
        frame: f.id,
        version: 'original',
        genre: 'landscape',
        objects: [
          {
            id: 1, name: 'Boat', polygons: [seg.polygon], clickMask: seg.mask,
            notes: [{ type: 'adjust', text: '提亮阴影' }], params: {}, feather: 6
          },
          {
            id: 2, name: 'Unclear', polygons: [box(0.05, 0.05, 0.25, 0.25)],
            notes: [{ type: 'adjust', text: '随便改改' }], params: {}, feather: 6
          }
        ]
      })
    });
    assert.equal(assistRes.status, 200);
    const assist = await assistRes.json();
    assert.equal(assist.objects[0].autoApply, true);
    assert.equal(assist.objects[1].lowConfidence, true);
    assert.equal(assist.objects[1].autoApply, false);

    // State exposes regionAssist without leaking filesystem paths
    const stRes = await fetch(url + '/state?id=' + p.id);
    const st = await stRes.json();
    assert.equal(typeof st.regionAssist?.subjectModelInstalled, 'boolean');
    assert.ok(!JSON.stringify(st.regionAssist).includes(dir));
  } finally {
    if (srv) {
      srv.closeAllConnections();
      await new Promise(done => srv.close(done));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
