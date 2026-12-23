import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
