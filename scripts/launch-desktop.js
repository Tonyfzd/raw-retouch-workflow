// Standalone Desktop App Launcher & One-Click Shortcut Generator for ShibaRAW v2.0.
// Uses the full Electron shell (`desktop/`) when installed; otherwise starts the local Studio
// server and opens a clean borderless desktop app window (--app=) with zero browser chrome.
import { existsSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { serve } from '../studio/server.js';
import { resolveDefaultWaifu2x } from '../studio/engines.js';

const rootDir = resolve(import.meta.dirname, '..');

export function resolveDesktopBrowser(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || '';
    const candidates = [
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
    ].filter(Boolean);
    const bin = candidates.find(p => existsSync(p));
    return bin ? { mode: 'app-window', bin, args: url => [`--app=${url}`, '--window-size=1360,880'] } : null;
  }
  if (platform === 'darwin') {
    const apps = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ];
    const bin = apps.find(p => existsSync(p));
    return bin ? { mode: 'app-window', bin, args: url => [`--app=${url}`, '--window-size=1360,880'] } : null;
  }
  const bins = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge'];
  const bin = bins.find(p => existsSync(p));
  return bin ? { mode: 'app-window', bin, args: url => [`--app=${url}`, '--window-size=1360,880'] } : null;
}

export function resolveLauncherStrategy({ platform = process.platform, repoDir = rootDir, env = process.env } = {}) {
  const desktopDir = join(repoDir, 'desktop');
  const electronPkgDir = join(desktopDir, 'node_modules', 'electron');
  const electronDistBin = platform === 'win32'
    ? join(electronPkgDir, 'dist', 'electron.exe')
    : platform === 'darwin'
      ? join(electronPkgDir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      : join(electronPkgDir, 'dist', 'electron');

  // Prefer the real Electron executable directly so Windows never spawns `.cmd` (avoids EINVAL without shell: true).
  if (existsSync(electronDistBin)) {
    return { mode: 'electron', bin: electronDistBin, cwd: desktopDir, args: ['.'] };
  }
  const electronCli = join(electronPkgDir, 'cli.js');
  if (existsSync(electronCli)) {
    return { mode: 'electron', bin: process.execPath, cwd: desktopDir, args: [electronCli, '.'] };
  }
  if (platform !== 'win32') {
    const electronBin = join(desktopDir, 'node_modules', '.bin', 'electron');
    if (existsSync(electronBin)) {
      return { mode: 'electron', bin: electronBin, cwd: desktopDir, args: ['.'] };
    }
  }

  const browser = resolveDesktopBrowser(platform, env);
  if (browser) return browser;
  return { mode: 'default-browser', bin: null, args: () => [] };
}

export function shortcutSpec({ platform = process.platform, repoDir = rootDir, outDir = join(homedir(), 'Desktop') } = {}) {
  if (platform === 'win32') {
    const file = join(outDir, 'ShibaRAW.cmd');
    const safeRepo = String(repoDir).replace(/%/g, '%%');
    const content = [
      '@echo off',
      'chcp 65001 >nul',
      'setlocal',
      `cd /d "${safeRepo}"`,
      'node scripts\\launch-desktop.js %*',
      ''
    ].join('\r\n');
    return { file, content, executable: false };
  }
  const file = join(outDir, platform === 'darwin' ? 'ShibaRAW.command' : 'ShibaRAW.sh');
  const safeRepo = `'${String(repoDir).replace(/'/g, `'\\''`)}'`;
  const content = [
    '#!/usr/bin/env bash',
    'set -e',
    `cd ${safeRepo}`,
    'exec node scripts/launch-desktop.js "$@"',
    ''
  ].join('\n');
  return { file, content, executable: true };
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      shortcut: { type: 'boolean' },
      'shortcut-dir': { type: 'string' },
      'dry-run': { type: 'boolean' }
    }
  });

  if (values.shortcut) {
    const spec = shortcutSpec({ outDir: values['shortcut-dir'] ? resolve(values['shortcut-dir']) : undefined });
    try {
      await writeFile(spec.file, spec.content, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err?.code === 'EEXIST') {
        console.error(`Refusing to overwrite existing ShibaRAW desktop launcher (EEXIST): ${spec.file}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    if (spec.executable) await chmod(spec.file, 0o755);
    console.log(`Created ShibaRAW desktop launcher: ${spec.file}`);
    return;
  }

  const strategy = resolveLauncherStrategy();
  if (values['dry-run']) {
    console.log(JSON.stringify({ mode: strategy.mode, bin: strategy.bin, platform: process.platform }));
    return;
  }

  if (strategy.mode === 'electron') {
    const env = { ...process.env, SHIBA_DESKTOP: '1' };
    if (values.source) env.SHIBA_SOURCE_DIR = resolve(values.source);
    const child = spawn(strategy.bin, strategy.args, {
      cwd: strategy.cwd,
      stdio: 'inherit',
      env
    });
    child.once('error', err => {
      console.error('Failed to launch ShibaRAW Electron desktop shell:', err.message);
      process.exitCode = 1;
    });
    child.once('exit', code => process.exit(code ?? 0));
    return;
  }

  process.env.SHIBA_DESKTOP = '1';
  if (process.env.RETOUCH_MODEL === undefined) {
    const bundled = resolveDefaultWaifu2x();
    if (bundled) process.env.RETOUCH_MODEL = bundled;
  }
  const dataRoot = process.env.RETOUCH_STUDIO_DIR
    ? resolve(process.env.RETOUCH_STUDIO_DIR)
    : resolve(rootDir, 'work/studio');
  const { server, url } = await serve(dataRoot, {
    port: 0,
    source: values.source,
    open: strategy.mode === 'default-browser'
  });
  console.log(`ShibaRAW Desktop (${strategy.mode}) · ${url} · Ctrl+C 停止服务`);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      server.close();
      server.closeAllConnections?.();
    });
  }

  if (strategy.mode === 'app-window') {
    const win = spawn(strategy.bin, strategy.args(url), { detached: true, stdio: 'ignore', windowsHide: false });
    win.once('error', err => {
      console.error('Failed to open standalone desktop window:', err.message);
    });
    win.unref();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
