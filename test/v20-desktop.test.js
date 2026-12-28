import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { serve } from '../studio/server.js';
import { detectAcceleration, inspectEnvironment, MANAGED_MODELS, removeManagedModel, verifyManagedModel } from '../studio/models.js';
import {
  buildUpdateManifest,
  compareSemver,
  createRollbackSnapshot,
  planUpdate,
  verifyOfflinePackage,
  verifyRollbackSnapshot,
  verifyUpdateManifest
} from '../desktop/updater.js';
import { resolveLauncherStrategy, shortcutSpec } from '../scripts/launch-desktop.js';

async function makeJpeg(file, rgb = [110, 125, 140]) {
  const w = 160, h = 120;
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = rgb[0];
    buf[i * 3 + 1] = rgb[1];
    buf[i * 3 + 2] = rgb[2];
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toFile(file);
  return file;
}

test('v2.0 studio/models detects acceleration backends, verifies integrity and safely removes pinned files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-v20-models-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));

  assert.equal(detectAcceleration({ platform: 'win32', native: true, web: true }).backend, 'directml');
  assert.equal(detectAcceleration({ platform: 'darwin', native: true, web: true }).backend, 'coreml');
  assert.equal(detectAcceleration({ platform: 'linux', native: true, web: true }).backend, 'cpu-native');
  assert.equal(detectAcceleration({ platform: 'linux', native: false, web: true }).backend, 'wasm');
  assert.equal(detectAcceleration({ platform: 'linux', native: false, web: false }).backend, 'none');

  const env = await inspectEnvironment({ root: dir, toggles: { scunet_onnx: true, waifu2x: false } });
  assert.equal(env.updatePolicy, 'offline-first');
  assert.equal(env.models.length, 3);
  assert.deepEqual(env.models.map(m => m.id), ['u2netp', 'drunet', 'scunet_onnx']);
  assert.ok(env.hardware.cpuCount >= 1);
  assert.ok(env.hardware.totalMemoryBytes > 0);

  // Tampered model file fails SHA-256 check
  const fake = join(dir, 'corrupt.onnx');
  await writeFile(fake, Buffer.from('not-valid-onnx-bytes'));
  await assert.rejects(() => verifyManagedModel('u2netp', { overrideFile: fake }), /校验失败|mismatch/i);
  await assert.rejects(() => verifyManagedModel('unknown_model'), /Unknown managed model/i);

  // Safe removal removes regular file and reports freed bytes
  const removed = await removeManagedModel('u2netp', { overrideFile: fake });
  assert.equal(removed.removed, true);
  assert.equal(removed.freedBytes, 20);
  assert.equal(existsSync(fake), false);

  // Removing already-absent model is idempotent
  const again = await removeManagedModel('u2netp', { overrideFile: fake });
  assert.equal(again.removed, false);
  assert.equal(again.freedBytes, 0);

  // Verify real installed model if present on this machine
  const u2 = env.models.find(m => m.id === 'u2netp');
  if (u2?.filePresent) {
    const ok = await verifyManagedModel('u2netp');
    assert.equal(ok.ok, true);
    assert.equal(ok.sha256, MANAGED_MODELS.u2netp.digest);
  }
});

test('v2.0 offline-first updater validates manifests, blocks HTTP/downgrades, verifies packages and rollback snapshots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-v20-updater-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));

  assert.equal(compareSemver('2.0.0', '1.5.0'), 1);
  assert.equal(compareSemver('2.0.0-alpha.1', '2.0.0'), -1);
  assert.equal(compareSemver('2.0.0-alpha.2', '2.0.0-alpha.1'), 1);
  assert.equal(compareSemver('2.0.0', 'v2.0.0'), 0);

  const pkgBytes = Buffer.from('ShibaRAW-v2.0.0-installer-payload');
  const pkgPath = join(dir, 'ShibaRAW-2.0.0-win-x64.exe');
  await writeFile(pkgPath, pkgBytes);
  const pkgHash = createHash('sha256').update(pkgBytes).digest('hex');

  const manifest = buildUpdateManifest({
    version: '2.0.0',
    previousVersion: '1.5.0',
    channel: 'stable',
    notes: 'Standalone desktop release',
    artifacts: [
      {
        platform: 'win32',
        arch: 'x64',
        format: 'nsis-exe',
        filename: 'ShibaRAW-2.0.0-win-x64.exe',
        size: pkgBytes.length,
        sha256: pkgHash,
        url: 'https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.0.0/ShibaRAW-2.0.0-win-x64.exe'
      }
    ]
  });
  assert.equal(verifyUpdateManifest(manifest), true);

  // Reject insecure HTTP URLs and path traversal filenames
  assert.throws(() => buildUpdateManifest({
    version: '2.0.0',
    artifacts: [{ ...manifest.artifacts[0], url: 'http://example.com/evil.exe' }]
  }), /HTTPS/i);
  assert.throws(() => buildUpdateManifest({
    version: '2.0.0',
    artifacts: [{ ...manifest.artifacts[0], filename: '../evil.exe' }]
  }), /Unsafe artifact filename/i);

  // Plan decisions: upgrade, up-to-date, downgrade blocked, explicit rollback allowed
  assert.equal(planUpdate({ currentVersion: '1.5.0', manifest, platform: 'win32', arch: 'x64' }).status, 'update-available');
  assert.equal(planUpdate({ currentVersion: '2.0.0', manifest, platform: 'win32', arch: 'x64' }).status, 'up-to-date');
  assert.equal(planUpdate({ currentVersion: '2.1.0', manifest, platform: 'win32', arch: 'x64' }).status, 'downgrade-blocked');
  assert.equal(planUpdate({ currentVersion: '2.1.0', manifest, platform: 'win32', arch: 'x64', allowRollback: true }).status, 'rollback-available');
  assert.equal(planUpdate({ currentVersion: '1.5.0', manifest, platform: 'darwin', arch: 'arm64' }).status, 'unsupported-platform');

  // Offline package SHA-256 verification succeeds for intact file and fails on tampering
  const verified = await verifyOfflinePackage(pkgPath, manifest, { platform: 'win32', arch: 'x64' });
  assert.equal(verified.verified, true);
  assert.equal(verified.sha256, pkgHash);

  const tamperedPath = join(dir, 'tampered.exe');
  await writeFile(tamperedPath, Buffer.from('ShibaRAW-v2.0.0-TAMPERED!!payload'));
  await assert.rejects(() => verifyOfflinePackage(tamperedPath, manifest, { platform: 'win32', arch: 'x64' }), /校验失败/);

  // Rollback snapshot creates zero-path-leak manifest and detects modifications
  const snap = await createRollbackSnapshot({
    targetDir: dir,
    version: '1.5.0',
    files: [{ path: pkgPath, role: 'installer' }]
  });
  const snapRaw = await readFile(snap.manifestPath, 'utf8');
  assert.equal(snapRaw.includes(dir), false, 'rollback manifest must never leak local absolute paths');
  const snapCheck = await verifyRollbackSnapshot(dir, dir);
  assert.equal(snapCheck.verified, true);
  assert.equal(snapCheck.files[0].sha256, pkgHash);

  // Symlink safety check (skipped if OS denies symlink privilege)
  try {
    const linkPath = join(dir, 'sym.onnx');
    await symlink(pkgPath, linkPath);
    await assert.rejects(() => removeManagedModel('u2netp', { overrideFile: linkPath }), /symlink|符号链接/i);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
});

test('v2.0 desktop launcher strategy, shortcut specs and Studio /models + openFolder HTTP endpoints work end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shiba-v20-studio-'));
  const externalBase = await mkdtemp(join(tmpdir(), 'shiba-v20-photos-'));
  const photoDir = join(externalBase, 'MyShoot');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  t.after(() => rm(externalBase, { recursive: true, force: true, maxRetries: 4 }));

  // Launcher strategy & shortcut specs (UTF-8 Windows + POSIX single-quote safety)
  const strategy = resolveLauncherStrategy({ repoDir: root });
  assert.ok(['electron', 'app-window', 'default-browser'].includes(strategy.mode));
  const winShortcut = shortcutSpec({ platform: 'win32', repoDir: 'D:\\修图\\100%raw', outDir: root });
  assert.ok(winShortcut.file.endsWith('ShibaRAW.cmd'));
  assert.ok(winShortcut.content.includes('chcp 65001'));
  assert.ok(winShortcut.content.includes('100%%raw'));
  const macShortcut = shortcutSpec({ platform: 'darwin', repoDir: "/Users/test/$HOME/it's", outDir: root });
  assert.ok(macShortcut.file.endsWith('ShibaRAW.command'));
  assert.equal(macShortcut.executable, true);
  assert.ok(macShortcut.content.includes("'/Users/test/$HOME/it'\\''s'"));

  // Seed an external local read-only photo folder
  await import('node:fs/promises').then(fs => fs.mkdir(photoDir, { recursive: true }));
  const photoFile = await makeJpeg(join(photoDir, 'DSC_0001.jpg'), [120, 130, 145]);
  const origBytes = await readFile(photoFile);

  const { server, book, url } = await serve(root, { port: 0 });
  t.after(() => server.close());

  const post = (p, body) => fetch(url + p, {
    method: 'POST',
    headers: { origin: url, 'X-Studio': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  // GET /models & GET /runtime
  const mRes = await fetch(url + '/models');
  assert.equal(mRes.status, 200);
  const env = await mRes.json();
  assert.equal(env.updatePolicy, 'offline-first');
  assert.equal(env.models.length, 3);
  const rRes = await fetch(url + '/runtime');
  assert.equal(rRes.status, 200);
  assert.deepEqual(env.onnxCpuSession, {supported:false,enabled:false});
  assert.deepEqual((await rRes.json()).onnxCpuSession, env.onnxCpuSession);
  assert.deepEqual((await (await fetch(url + '/health')).json()).onnxCpuSession, env.onnxCpuSession);
  assert.deepEqual((await (await fetch(url + '/state')).json()).onnxCpuSession, env.onnxCpuSession);
  assert.equal((await post('/action',{op:'setOnnxCpuSession',enabled:true})).status,400);

  // Reject prototype-chain model names cleanly without polluting Object.prototype
  const protoRes = await post('/action', { op: 'installModel', model: '__proto__' });
  assert.equal(protoRes.status, 400);
  assert.equal(({}).active, undefined);
  const toStrRes = await post('/action', { op: 'verifyModel', model: 'toString' });
  assert.equal(toStrRes.status, 400);

  // Reject Windows UNC paths and Studio's own root directory in openFolder
  const uncRes = await post('/action', { op: 'openFolder', folderPath: '\\\\attacker\\share' });
  assert.equal(uncRes.status, 400);
  const selfRes = await post('/action', { op: 'openFolder', folderPath: root });
  assert.equal(selfRes.status, 400);

  // POST /action openFolder creates read-only project without modifying source folder
  const openRes = await post('/action', { op: 'openFolder', folderPath: photoDir });
  assert.equal(openRes.status, 200);
  const opened = await openRes.json();
  assert.equal(opened.name, 'MyShoot');
  assert.equal(opened.count, 1);

  // Reject relative path
  const badRes = await post('/action', { op: 'openFolder', folderPath: 'relative/path' });
  assert.equal(badRes.status, 400);

  // Multi-format updater manifest (dmg + zip + portable) & strict semver/channel validation
  const zipBytes = Buffer.from('mac-zip-payload');
  const dmgBytes = Buffer.from('mac-dmg-payload');
  const zipPath = join(externalBase, 'ShibaRAW-2.0.0-arm64.zip');
  await writeFile(zipPath, zipBytes);
  const multi = buildUpdateManifest({
    version: '2.0.0',
    artifacts: [
      { platform: 'darwin', arch: 'arm64', format: 'dmg', filename: 'ShibaRAW-2.0.0-arm64.dmg', size: dmgBytes.length, sha256: createHash('sha256').update(dmgBytes).digest('hex') },
      { platform: 'darwin', arch: 'arm64', format: 'zip', filename: 'ShibaRAW-2.0.0-arm64.zip', size: zipBytes.length, sha256: createHash('sha256').update(zipBytes).digest('hex') },
      { platform: 'win32', arch: 'x64', format: 'portable', filename: 'ShibaRAW-2.0.0-portable.exe', size: 10, sha256: 'a'.repeat(64) }
    ]
  });
  const verifiedZip = await verifyOfflinePackage(zipPath, multi, { platform: 'darwin', arch: 'arm64' });
  assert.equal(verifiedZip.format, 'zip');
  assert.throws(() => compareSemver('2.0.0-alpha..1', '2.0.0'), /Invalid semver/i);
  assert.throws(() => buildUpdateManifest({ version: '2.0.0', channel: '', artifacts: multi.artifacts }), /Invalid release channel/i);

  // Wait for background scan job to finish cleanly before temp dir cleanup
  const p = book.project(opened.id);
  const start = Date.now();
  while (Date.now() - start < 15000) {
    if (!book.busy) await book.drain();
    if (!p.jobs.some(j => ['queued', 'running'].includes(j.status))) break;
    await new Promise(ok => setTimeout(ok, 40));
  }
  assert.ok(p.items[0].analysis, 'opened folder photo should finish scanning');

  // Source photo remains byte-for-byte identical
  assert.deepEqual(await readFile(photoFile), origBytes);
});
