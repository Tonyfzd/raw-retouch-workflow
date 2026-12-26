import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveLauncherStrategy, shortcutSpec } from '../scripts/launch-desktop.js';
import { inspectEnvironment, startModelInstall } from '../studio/models.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'shiba-beta-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('Windows launcher selects the executable even when an npm cmd shim exists', async t => {
  const repoDir = await fixture(t);
  const bin = join(repoDir, 'desktop', 'node_modules');
  await mkdir(join(bin, '.bin'), {recursive:true});
  await writeFile(join(bin, '.bin', 'electron.cmd'), 'placeholder');
  await mkdir(join(bin, 'electron', 'dist'), {recursive:true});
  const exe = join(bin, 'electron', 'dist', 'electron.exe');
  await writeFile(exe, '');
  const launch = resolveLauncherStrategy({ platform:'win32', repoDir });
  assert.equal(launch.bin, exe);
  assert.equal(launch.mode, 'electron');
  assert.deepEqual(launch.args, ['.']);
});

test('Shortcut creation preserves an existing file in a Unicode directory', async t => {
  const outDir = join(await fixture(t), '测试 目录');
  await mkdir(outDir);
  const {file} = shortcutSpec({outDir});
  const args = ['scripts/launch-desktop.js', '--shortcut', '--shortcut-dir', outDir];
  const create = () => spawnSync(process.execPath, args, { cwd: new URL('../',import.meta.url), encoding:'utf8', windowsHide:true });
  const first = create();
  assert.equal(first.status, 0, first.stderr);
  await writeFile(file, 'keep this launcher');
  const second = create();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /EEXIST/);
  assert.equal(await readFile(file, 'utf8'), 'keep this launcher');
});

test('Windows picker returns exact UTF-8 bytes through a redirected PowerShell pipe',
  {skip: process.platform !== 'win32'}, async () => {
    const server = await readFile(new URL('../studio/server.js', import.meta.url), 'utf8');
    const ps = server.match(/const ps="([^"\n]*FolderBrowserDialog[^"\n]*)"/)?.[1];
    assert.ok(ps);
    // Replace only the interactive picker with a deterministic selected path.
    const sample = 'D:\\照片 目录\\森林湖泊';
    const script = ps.replace(/Add-Type .*?OK\)\{/, '$d=[pscustomobject]@{SelectedPath=$env:SHIBA_PICKER_TEST}; if($true){');
    assert.ok(!script.includes('ShowDialog'));
    const result = execFileSync('powershell.exe',['-NoProfile','-STA','-Command',script],{
      env:{...process.env,SHIBA_PICKER_TEST:sample},windowsHide:true,timeout:15000,encoding:'utf8'
    });
    assert.equal(result.trim(),sample);
  });

test('Missing optional runtimes do not start a download or signal success',
  async t => {
    const {models} = await inspectEnvironment();
    for (const model of models.filter(m => !m.runtimeReady)) {
      const state = {};
      let success;
      const result = startModelInstall(model.id, state, {onDone: ok => { success = ok; }});
      assert.equal(result.runtimeMissing, true);
      assert.equal(result.started, false);
      assert.equal(success, false);
      assert.equal(state[model.id].child,null);
      assert.ok(result.error.includes(model.setupCmd));
    }
  });
