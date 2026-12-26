import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  BUILTIN_WORKFLOWS,
  WorkflowStore,
  validateWorkflow,
  planWorkflow,
  executeWorkflow,
  detectAnomalies
} from '../studio/workflow.js';
import { planConsistencyAlignment, applyConsistencyAlignment } from '../studio/consistency.js';
import { planLightroomSync, exportSidecarBundle } from '../studio/sidecar.js';
import { Book } from '../studio/book.js';
import { ProfileStore } from '../studio/profile.js';
import { WatermarkStore } from '../studio/watermark.js';
import { findReclaimableVersions } from '../studio/cache.js';
import { toXmp } from '../studio/ui/xmp.js';
import { serve } from '../studio/server.js';
import { hash } from '../studio/process.js';

async function waitIdle(book, project, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (project.jobs.some(j => j.status === 'queued' || j.status === 'running') && Date.now() < deadline) {
    if (!book.busy) await book.drain();
    else await new Promise(r => setTimeout(r, 40));
  }
  await book.drain();
}

async function makeColorJpeg(file, rgb, w = 160, h = 120) {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = rgb[0];
    buf[i * 3 + 1] = rgb[1];
    buf[i * 3 + 2] = rgb[2];
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toFile(file);
  return file;
}

test('WorkflowStore validates presets, persists custom workflows atomically and protects builtins', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v15-wf-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const store = new WorkflowStore(root);
  assert.equal(store.list().length, BUILTIN_WORKFLOWS.length);
  assert.throws(() => store.remove('builtin-natural'), /内置/);
  assert.throws(() => validateWorkflow({ name: 'Bad', denoise: { engines: ['evil_exec'] } }), /不支持/);

  const saved = store.save({
    name: 'Commercial Airshow',
    genre: 'airshow',
    cull: { enabled: true, minScore: 62, keepBestBurst: true, onlyHold: true },
    denoise: { engines: ['chroma', 'local'], adaptiveLevel: 'light' },
    grade: { mode: 'params', params: { exposure: 15, contrast: 8 } },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 2 }
  });
  assert.equal(saved.builtin, false);
  assert.deepEqual(saved.denoise.engines, ['chroma', 'local']);

  const reloaded = new WorkflowStore(root);
  assert.equal(reloaded.get(saved.id).name, 'Commercial Airshow');
  reloaded.remove(saved.id);
  assert.equal(reloaded.list().length, BUILTIN_WORKFLOWS.length);
});

test('Automated workflow pipeline dry-runs, preserves manual picks, queues denoise/grade and flags anomalies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v15-run-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const { server, book, profiles, url } = await serve(root, { port: 0 });
  t.after(() => server.close());

  const post = (p, body) => fetch(url + p, {
    method: 'POST',
    headers: { origin: url, 'X-Studio': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const { id } = await (await post('/action', { op: 'demo' })).json();
  const project = book.project(id);
  await waitIdle(book, project);

  // Manually mark frame 1 as skip and frame 2 as edit; onlyHold must preserve both.
  project.items[0].mark = 'skip';
  project.items[1].mark = 'edit';
  project.items[2].exif = { iso: 12800 }; // triggers high_iso anomaly flag
  book.save();

  const wf = {
    id: 'custom-test',
    name: 'Test Pipeline',
    genre: 'overcast',
    cull: { enabled: true, minScore: 0, keepBestBurst: false, onlyHold: true },
    denoise: { engines: ['local'], adaptiveLevel: 'off' },
    grade: { mode: 'params', params: { exposure: 18, contrast: 10 } },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 3 }
  };

  const plan = planWorkflow(book, project, wf, profiles.list());
  assert.equal(plan.totalFrames, project.items.length);
  assert.ok(plan.willPromoteCount >= 1);
  assert.ok(plan.anomalyCount >= 1);
  assert.equal(project.items[0].mark, 'skip'); // dry-run must not mutate

  const run = executeWorkflow(book, project, wf, profiles.list());
  assert.equal(project.items[0].mark, 'skip'); // manual skip preserved
  assert.equal(project.items[1].mark, 'edit'); // manual edit preserved
  assert.ok(run.queuedDenoise > 0);
  assert.ok(run.queuedGrade > 0);
  assert.ok(run.cullUndoRows.length > 0);
  assert.ok(detectAnomalies(project).some(a => a.frame === project.items[2].id && a.reasons.some(r => r.code === 'high_iso')));

  // Verify HTTP workflow-plan endpoint
  const httpPlan = await (await fetch(`${url}/workflow-plan?id=${id}&workflowId=builtin-natural`)).json();
  assert.equal(httpPlan.workflowId, 'builtin-natural');
  await waitIdle(book, project);
});

test('Multi-camera consistency alignment matches exposure and white balance with highlight guard and zero anchor drift', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v15-cons-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const { server, book, url } = await serve(root, { port: 0 });
  t.after(() => server.close());

  const p = book.create('Dual Camera Shoot');
  const f1Path = await makeColorJpeg(join(root, 'nikon-anchor.jpg'), [132, 130, 128]);
  const f2Path = await makeColorJpeg(join(root, 'sony-cool-dark.jpg'), [74, 82, 108]);
  const f3Path = await makeColorJpeg(join(root, 'fuji-bright-warm.jpg'), [242, 232, 212]);
  book.add(p, [
    { file: f1Path, name: 'nikon-anchor.jpg' },
    { file: f2Path, name: 'sony-cool-dark.jpg' },
    { file: f3Path, name: 'fuji-bright-warm.jpg' }
  ]);
  await waitIdle(book, p);

  p.items[0].camera = 'Nikon Z f'; p.items[0].mark = 'edit';
  p.items[1].camera = 'Sony ILCE-7RM4'; p.items[1].mark = 'edit';
  p.items[2].camera = 'FUJIFILM X-T4'; p.items[2].mark = 'edit';
  book.save();

  const plan = await planConsistencyAlignment(p, { anchorFrame: 1, strength: 0.9, mark: 'edit' });
  assert.equal(plan.cameraCount, 3);
  assert.equal(plan.anchor.frame, 1);

  const anchorItem = plan.items.find(x => x.frame === 1);
  const coolDark = plan.items.find(x => x.frame === 2);
  const brightWarm = plan.items.find(x => x.frame === 3);
  assert.equal(anchorItem.isAnchor, true);
  assert.equal(anchorItem.params.exposure, 0);
  assert.equal(anchorItem.params.temperature, 0);
  assert.ok(coolDark.params.exposure > 20, 'dark frame should get positive EV lift');
  assert.ok(coolDark.params.temperature > 5, 'cool frame should warm toward neutral anchor');
  assert.ok(brightWarm.params.exposure < -20, 'bright frame should pull exposure down toward anchor');
  assert.ok(brightWarm.params.temperature < -3, 'warm frame should cool toward neutral anchor');

  // Apply alignment and ensure 16-bit grade jobs complete cleanly without modifying originals or delivery choice.
  const applied = applyConsistencyAlignment(book, p, plan);
  assert.equal(applied.queued, 2);
  await waitIdle(book, p);
  assert.ok(Object.keys(p.items[1].versions).some(k => k.startsWith('grade-')));
  assert.equal(p.items[1].choice, 'original'); // never auto-overrides choice

  // Verify HTTP consistency-plan endpoint
  const httpRes = await fetch(`${url}/consistency-plan?id=${p.id}&anchor=1&mark=edit`);
  assert.equal(httpRes.status, 200);
  const httpPlan = await httpRes.json();
  assert.equal(httpPlan.cameraCount, 3);
});

test('Project catalog supports client/tag/status/camera/star filtering and verified cold-backup archiving', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v15-proj-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const { server, book, url } = await serve(root, { port: 0 });
  t.after(() => server.close());

  const post = (p, body) => fetch(url + p, {
    method: 'POST',
    headers: { origin: url, 'X-Studio': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const p1 = book.create('Zhuhai Airshow Day 1');
  const p2 = book.create('Kyoto Portrait Session');
  const jpg1 = await makeColorJpeg(join(root, 'a1.jpg'), [120, 125, 130]);
  const jpg2 = await makeColorJpeg(join(root, 'p1.jpg'), [140, 130, 120]);
  book.add(p1, [{ file: jpg1, name: 'a1.jpg' }]);
  book.add(p2, [{ file: jpg2, name: 'p1.jpg' }]);
  await waitIdle(book, p1);
  await waitIdle(book, p2);

  p1.items[0].camera = 'Nikon Z 8'; p1.items[0].mark = 'edit'; p1.items[0].stars = 5;
  p2.items[0].camera = 'Leica Q3'; p2.items[0].mark = 'edit'; p2.items[0].stars = 3;
  book.save();

  // Update metadata via HTTP
  const metaRes = await post(`/action?id=${p1.id}`, {
    op: 'updateProjectMeta',
    target: p1.id,
    meta: { client: 'Aviation Weekly', shootDate: '2026-11-12', tags: 'Airshow, Telephoto, Airshow', status: 'delivered', notes: 'VIP ramp pass' }
  });
  assert.equal(metaRes.status, 200);
  const metaBody = await metaRes.json();
  assert.deepEqual(metaBody.meta.tags, ['Airshow', 'Telephoto']);
  assert.equal(metaBody.meta.status, 'delivered');

  // Multi-dimensional search via GET /projects
  const byTag = await (await fetch(`${url}/projects?tag=Airshow`)).json();
  assert.equal(byTag.projects.length, 1);
  assert.equal(byTag.projects[0].id, p1.id);

  const byCam = await (await fetch(`${url}/projects?camera=Leica`)).json();
  assert.equal(byCam.projects.length, 1);
  assert.equal(byCam.projects[0].id, p2.id);

  const byStars = await (await fetch(`${url}/projects?minStars=5`)).json();
  assert.equal(byStars.projects.length, 1);
  assert.equal(byStars.projects[0].id, p1.id);
  assert.equal(byStars.summary.totalProjects, 2);

  // Archive project with cold-backup manifest & verify cache protection
  const archRes = await post(`/action?id=${p1.id}`, { op: 'archiveProject', target: p1.id, reclaimCache: false });
  assert.equal(archRes.status, 200);
  const arch = await archRes.json();
  assert.equal(p1.meta.status, 'archived');
  const manifestPath = join(arch.dir, 'archive-manifest.json');
  assert.equal(existsSync(manifestPath), true);
  assert.equal(arch.manifestSha256, await hash(manifestPath));
  const rawManifest = await readFile(manifestPath, 'utf8');
  assert.equal(rawManifest.includes(root), false); // zero local path leaks
  assert.equal(JSON.parse(rawManifest).meta.client, 'Aviation Weekly');

  // Cache cleanup must never delete archived cold-backup manifest
  await book.clearCache(p1);
  assert.equal(existsSync(manifestPath), true);
});

test('Studio UI prevents safe() TDZ startup crash and preserves detail preview & project row layout', async () => {
  const appJs = await readFile(new URL('../studio/ui/app.js', import.meta.url), 'utf8');
  const styleCss = await readFile(new URL('../studio/ui/style.css', import.meta.url), 'utf8');
  const safeDecl = appJs.indexOf('const safe=');
  const dialogChange = appJs.indexOf("dialog.addEventListener('change',safe(");
  assert.ok(safeDecl > 0 && dialogChange > safeDecl, 'dialog change listener must be registered after const safe initialization');
  assert.equal(appJs.includes('class="proj-actions"'), true, 'project action buttons must be grouped in .proj-actions');
  assert.equal(styleCss.includes('.preview img{'), false, '.preview img must not be position:absolute or .stage collapses to 0x0');
});

test('Regression: builtin-natural myStyle grading activates with saved taste, validates before mutating, wires adaptiveLevel and reports accurate counts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-reg-wf-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const book = new Book(root);
  const profiles = new ProfileStore(root);
  profiles.save({ name: 'Personal Film', genre: 'general', params: { exposure: 16, contrast: 12, shadows: 18 } });

  const p = book.create('Taste Test');
  const f1 = await makeColorJpeg(join(root, 't1.jpg'), [110, 115, 120]);
  const f2 = await makeColorJpeg(join(root, 't2.jpg'), [130, 125, 120]);
  book.add(p, [{ file: f1, name: 't1.jpg' }, { file: f2, name: 't2.jpg' }]);
  await waitIdle(book, p);

  // Missing profile must fail BEFORE mutating project.genre, marks or job queue.
  const prevGenre = p.genre;
  const prevMarks = p.items.map(f => f.mark);
  const prevJobs = p.jobs.length;
  assert.throws(() => executeWorkflow(book, p, {
    id: 'bad-prof',
    name: 'Missing Profile',
    genre: 'night',
    cull: { enabled: true, minScore: 0, keepBestBurst: false, onlyHold: true },
    denoise: { engines: ['local'], adaptiveLevel: 'off' },
    grade: { mode: 'profile', profileId: 'does-not-exist' }
  }, profiles.list()), /审美档案不存在/);
  assert.equal(p.genre, prevGenre);
  assert.deepEqual(p.items.map(f => f.mark), prevMarks);
  assert.equal(p.jobs.length, prevJobs);

  // builtin-natural uses grade.mode = 'myStyle' and must now detect taste.samples > 0.
  const naturalWf = BUILTIN_WORKFLOWS.find(w => w.id === 'builtin-natural');
  p.items[0].mark = 'edit'; // already edit: onlyHold=false must not overcount it in willPromoteCount
  const planNoHold = planWorkflow(book, p, {
    ...naturalWf,
    cull: { enabled: true, minScore: 0, keepBestBurst: false, onlyHold: false }
  }, profiles.list());
  assert.equal(planNoHold.willGrade, true);
  assert.equal(planNoHold.willPromoteCount, 1);

  const run1 = executeWorkflow(book, p, {
    ...naturalWf,
    cull: { enabled: true, minScore: 0, keepBestBurst: false, onlyHold: true },
    denoise: { engines: ['local'], adaptiveLevel: 'light' }
  }, profiles.list());
  assert.equal(run1.queuedGrade, 2);
  assert.equal(run1.queuedAdaptive, 2);
  assert.equal(run1.adaptiveLevel, 'light');
  await waitIdle(book, p);
  assert.ok(Object.keys(p.items[0].versions).some(k => k.startsWith('grade-')));
  assert.ok(Object.keys(p.items[0].versions).some(k => k.startsWith('protect-')));

  // Re-running with all versions already present must report 0 newly queued jobs.
  const run2 = executeWorkflow(book, p, {
    ...naturalWf,
    cull: { enabled: true, minScore: 0, keepBestBurst: false, onlyHold: true },
    denoise: { engines: ['local'], adaptiveLevel: 'light' }
  }, profiles.list());
  assert.equal(run2.queuedDenoise, 0);
  assert.equal(run2.queuedAdaptive, 0);
  assert.equal(run2.queuedGrade, 0);
});

test('Regression: consistency alignment guards NaN/anchor, avoids double-stacking and omits invalid masks without crashing mid-loop', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-reg-cons-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const book = new Book(root);
  const p = book.create('Consistency Guard');
  const f1 = await makeColorJpeg(join(root, 'c1.jpg'), [130, 130, 130]);
  const f2 = await makeColorJpeg(join(root, 'c2.jpg'), [75, 85, 110]);
  const f3 = await makeColorJpeg(join(root, 'c3.jpg'), [210, 200, 180]);
  book.add(p, [
    { file: f1, name: 'c1.jpg' },
    { file: f2, name: 'c2.jpg' },
    { file: f3, name: 'c3.jpg' }
  ]);
  await waitIdle(book, p);
  for (const item of p.items) item.mark = 'edit';
  book.save();

  // NaN / Infinity options fall back cleanly instead of propagating NaN.
  const nanPlan = await planConsistencyAlignment(p, { anchorFrame: 1, strength: Number.NaN, maxExposure: Number.POSITIVE_INFINITY });
  assert.equal(Number.isFinite(nanPlan.strength), true);
  assert.equal(Number.isFinite(nanPlan.items[1].params.exposure), true);

  // Invalid or unanalyzed anchorFrame is rejected cleanly.
  await assert.rejects(planConsistencyAlignment(p, { anchorFrame: 'not-a-num' }), /主参考帧/);
  const savedAnalysis = p.items[0].analysis;
  p.items[0].analysis = null;
  await assert.rejects(planConsistencyAlignment(p, { anchorFrame: 1 }), /主参考帧/);
  p.items[0].analysis = savedAnalysis;

  // First alignment pass.
  const plan = await planConsistencyAlignment(p, { anchorFrame: 1, strength: 0.9, mark: 'edit' });
  const first = applyConsistencyAlignment(book, p, plan);
  assert.equal(first.queued, 2);
  await waitIdle(book, p);

  // Pick the consistency-aligned grade on frame 2 and run consistency again -> must NOT double-stack.
  const alignedKey = Object.keys(p.items[1].versions).find(k => k.startsWith('grade-'));
  assert.ok(alignedKey);
  const firstExp = p.items[1].versions[alignedKey].qa.grade.params.exposure;
  p.items[1].choice = alignedKey;

  // Also attach a broken/missing mask reference on frame 3's chosen grade -> must omit mask instead of crashing mid-loop.
  const f3GradeKey = Object.keys(p.items[2].versions).find(k => k.startsWith('grade-'));
  p.items[2].versions[f3GradeKey].qa.grade.mask = { version: 'protect-missing00000000', scope: 'subject' };
  p.items[2].choice = f3GradeKey;

  const secondPlan = await planConsistencyAlignment(p, { anchorFrame: 1, strength: 0.9, mark: 'edit' });
  const second = applyConsistencyAlignment(book, p, secondPlan);
  // Frame 2 already has the exact same aligned grade (no double-stack); frame 3 omits invalid mask cleanly.
  assert.equal(second.maskOmitted, 1);
  assert.equal(p.items[1].versions[alignedKey].qa.grade.params.exposure, firstExp);
  const f2Grades = Object.keys(p.items[1].versions).filter(k => k.startsWith('grade-'));
  assert.equal(f2Grades.length, 1, 're-running consistency at same strength must not stack a second grade');
});

test('Regression: sidecar sanitizes Windows names, isolates bad XMP and keeps sourceSha256 consistent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-reg-sidecar-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const srcDir = join(root, 'src');
  await mkdir(srcDir);
  const f1 = await makeColorJpeg(join(srcDir, 'bad_xmp.jpg'), [120, 120, 120]);
  const f2 = await makeColorJpeg(join(srcDir, 'clean.jpg'), [140, 130, 120]);
  await writeFile(join(srcDir, 'bad_xmp.xmp'), '<not-valid-rdf-xmp/>', 'utf8');

  const project = {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Sidecar Fixes',
    genre: 'general',
    items: [
      {
        id: 1,
        name: 'CON.jpg',
        source: f1,
        mark: 'edit',
        stars: 4,
        choice: 'original',
        delivery: { engine: 'original', sourceSha256: 'f'.repeat(64) },
        versions: {}
      },
      {
        id: 2,
        name: 'shot<1>:clean?.jpg',
        source: f2,
        mark: 'edit',
        stars: 3,
        choice: 'original',
        versions: {}
      }
    ]
  };

  // mergeExisting: false must not call mergeSidecarXmp or fail on malformed adjacent XMP.
  const noMerge = await planLightroomSync(project, { mark: 'edit', mergeExisting: false });
  assert.equal(noMerge.items[0].sidecarName, '_CON.xmp');
  assert.equal(noMerge.items[1].sidecarName, 'shot_1__clean_.xmp');
  assert.equal(noMerge.items[0].warning, undefined);

  // mergeExisting: true isolates malformed adjacent XMP with a warning instead of aborting batch.
  const outDir = join(root, 'bundle');
  const exported = await exportSidecarBundle(project, outDir, { mark: 'edit', mergeExisting: true });
  assert.equal(exported.count, 2);
  assert.ok(exported.manifest.items[0].warning);
  assert.equal(existsSync(join(outDir, '_CON.xmp')), true);
  assert.equal(existsSync(join(outDir, 'shot_1__clean_.xmp')), true);
  // sourceSha256 must match original f.source, NOT delivery.sourceSha256 (rendered TIFF hash).
  assert.equal(exported.manifest.items[0].sourceSha256, await hash(f1));
  assert.equal(exported.manifest.items[0].versionSha256, 'f'.repeat(64));
});

test('Regression: JSON stores recover from .bak, Book/Profile/Cache quick wins and engineToggles forwarding', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-reg-stores-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));

  // 1. Book .bak recovery + meta status preservation + create/matchSelection input validation + engineToggles
  const seenToggles = [];
  const b1 = new Book(root, async (f, job, dir, toggles) => {
    seenToggles.push(toggles);
    return { analysis: { score: 80 }, width: 100, height: 100 };
  });
  const p = b1.create(null);
  assert.equal(p.name, '未命名项目');
  b1.updateProjectMeta(p, { client: 'Studio A', status: 'delivered' });
  b1.updateProjectMeta(p, { notes: 'partial patch', status: undefined });
  assert.equal(p.meta.status, 'delivered');
  b1.updateProjectMeta(p, { notes: 'empty status patch', status: '' });
  assert.equal(p.meta.status, 'delivered');
  assert.throws(() => b1.matchSelection(p, [null]), /选单/);
  assert.throws(() => b1.matchSelection(p, [{ stem: 123, status: '要修' }]), /选单/);
  b1.photoshopAllowed = false;
  assert.throws(() => b1.requirePhotoshop(), /macOS/);

  b1.setEngineToggle('waifu2x', false);
  const jpg = await makeColorJpeg(join(root, 'e1.jpg'), [120, 120, 120]);
  b1.add(p, [{ file: jpg, name: 'e1.jpg' }]);
  await b1.drain();
  assert.equal(seenToggles.length, 1);
  assert.equal(seenToggles[0].waifu2x, false);
  assert.equal(seenToggles[0].scunet_onnx, true);

  // Corrupt studio.json while studio.json.bak is valid -> Book recovers from .bak.
  await writeFile(join(root, 'studio.json'), '{corrupt json', 'utf8');
  const bRecovered = new Book(root);
  assert.equal(bRecovered.data.projects.length, 1);

  // 2. ProfileStore .bak recovery + preserve notes/qa on importXmpBatch update
  const ps = new ProfileStore(root);
  ps.save({ name: 'Warm Look', genre: 'portrait', notes: 'keep my notes', qa: { maxDelta: 3.5 }, params: { exposure: 10 } });
  ps.save({ name: 'Second Look', genre: 'general', params: { contrast: 10 } }); // writes .bak
  const upd = ps.importXmpBatch([{ filename: 'warm.xmp', content: toXmp({ exposure: 25, contrast: 8 }, { name: 'Warm Look' }) }]);
  assert.equal(upd.updatedCount, 1);
  const warmAfter = ps.list().find(x => x.name === 'Warm Look');
  assert.equal(warmAfter.notes, 'keep my notes');
  assert.equal(warmAfter.qa.maxDelta, 3.5);
  await writeFile(join(root, 'profiles.json'), '{broken', 'utf8');
  const psRecovered = new ProfileStore(root);
  assert.ok(psRecovered.list().length >= 1);

  // 3. WorkflowStore .bak recovery
  const ws = new WorkflowStore(root);
  ws.save({ name: 'WF1', genre: 'general', cull: { enabled: true }, denoise: { engines: ['local'] }, grade: { mode: 'none' } });
  ws.save({ name: 'WF2', genre: 'general', cull: { enabled: true }, denoise: { engines: ['local'] }, grade: { mode: 'none' } });
  await writeFile(join(root, 'workflows.json'), '{{{bad', 'utf8');
  const wsRecovered = new WorkflowStore(root);
  assert.ok(wsRecovered.list().some(w => w.name === 'WF1'));

  // 4. WatermarkStore .bak recovery
  const wm = new WatermarkStore(root);
  const svg1 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#fff"/></svg>');
  const svg2 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#000"/></svg>');
  await wm.save('mark1.svg', svg1);
  await wm.save('mark2.svg', svg2);
  await writeFile(join(root, 'watermarks', 'watermarks.json'), 'not-json!', 'utf8');
  const wmRecovered = new WatermarkStore(root);
  assert.ok(wmRecovered.list().length >= 1);

  // 5. Cache protects psReturn.base even when f.choice !== 'ps-*'
  const projId = '33333333-3333-4333-8333-333333333333';
  const projDir = join(root, projId);
  const dOrig = join(projDir, '44444444-4444-4444-8444-444444444441');
  const dLocal = join(projDir, '44444444-4444-4444-8444-444444444442');
  const dPs = join(projDir, '44444444-4444-4444-8444-444444444443');
  const dUnused = join(projDir, '44444444-4444-4444-8444-444444444444');
  for (const d of [dOrig, dLocal, dPs, dUnused]) {
    await mkdir(d, { recursive: true });
    await writeFile(join(d, 'out.tif'), Buffer.alloc(64, 1));
  }
  const cacheProj = {
    id: projId,
    items: [{
      id: 1,
      name: 'ps.dng',
      choice: 'original',
      versions: {
        original: { file: join(dOrig, 'out.tif'), qa: {} },
        local: { file: join(dLocal, 'out.tif'), qa: {} },
        'ps-55555555-5555-4555-8555-555555555555': { file: join(dPs, 'out.tif'), qa: { psReturn: { base: 'local' } } },
        refine: { file: join(dUnused, 'out.tif'), qa: {} }
      }
    }],
    jobs: [],
    batches: []
  };
  assert.deepEqual(findReclaimableVersions(root, cacheProj).map(x => x.key), ['refine']);
});
