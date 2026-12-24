// Standalone Electron shell for ShibaRAW v2.0.
// Boots the local 127.0.0.1 Studio server in-process once, enforces strict loopback-only navigation,
// and bridges native folder direct-read, completion notifications, and offline update verification.
import { app, BrowserWindow, dialog, ipcMain, Notification } from 'electron';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAX_MANIFEST_BYTES, planUpdate, verifyOfflinePackage } from './updater.js';

const here = fileURLToPath(new URL('.', import.meta.url));
let mainWindow = null;
let studioServer = null;
let studioUrl = '';
let studioOrigin = '';
let studioBootPromise = null;

function isAllowedOrigin(targetUrl) {
  try {
    return Boolean(studioOrigin) && new URL(targetUrl).origin === studioOrigin;
  } catch {
    return false;
  }
}

function resolveAppModule(relPath) {
  if (app.isPackaged) {
    return pathToFileURL(join(process.resourcesPath, 'app', relPath)).href;
  }
  return new URL('../' + relPath, import.meta.url).href;
}

function resolveSourceArg() {
  if (process.env.SHIBA_SOURCE_DIR && process.env.SHIBA_SOURCE_DIR.trim()) {
    return resolve(process.env.SHIBA_SOURCE_DIR.trim());
  }
  const idx = process.argv.indexOf('--source');
  if (idx > 0 && process.argv[idx + 1]) {
    return resolve(process.argv[idx + 1]);
  }
  return undefined;
}

async function startStudioServer() {
  if (studioServer && studioUrl) {
    return { server: studioServer, url: studioUrl };
  }
  if (studioBootPromise) return studioBootPromise;
  studioBootPromise = (async () => {
    process.env.SHIBA_DESKTOP = '1';
    if (app.isPackaged && !process.env.SHIBA_MODELS_DIR) {
      process.env.SHIBA_MODELS_DIR = join(app.getPath('userData'), 'models');
    }
    if (process.env.RETOUCH_MODEL === undefined) {
      const { resolveDefaultWaifu2x } = await import(resolveAppModule('studio/engines.js'));
      const bundledWaifu = resolveDefaultWaifu2x();
      if (bundledWaifu) process.env.RETOUCH_MODEL = bundledWaifu;
    }

    const { serve } = await import(resolveAppModule('studio/server.js'));
    const dataRoot = process.env.RETOUCH_STUDIO_DIR
      ? resolve(process.env.RETOUCH_STUDIO_DIR)
      : join(app.getPath('userData'), 'studio');
    const source = resolveSourceArg();

    const started = await serve(dataRoot, {
      port: 0,
      open: false,
      ...(source ? { source } : {})
    });
    studioServer = started.server;
    studioUrl = started.url;
    studioOrigin = new URL(started.url).origin;
    return started;
  })();
  try {
    return await studioBootPromise;
  } catch (err) {
    studioBootPromise = null;
    throw err;
  }
}

async function createWindow() {
  const { url } = await startStudioServer();

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#121416',
    title: 'ShibaRAW — AI Photography Workflow',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedOrigin(targetUrl)) event.preventDefault();
  });
  mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedOrigin(targetUrl)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });

  await mainWindow.loadURL(url);
  mainWindow.on('closed', () => { mainWindow = null; });
}

function registerIpc() {
  ipcMain.handle('shiba:pickFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow || undefined, {
      title: '选择照片文件夹（只读直读，不改动原片）/ Select Photo Folder (Read-Only)',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths?.length) return { cancelled: true, path: '' };
    return { cancelled: false, path: res.filePaths[0] };
  });

  ipcMain.handle('shiba:notify', (_event, payload = {}) => {
    if (!Notification.isSupported()) return { shown: false };
    const n = new Notification({
      title: String(payload.title || 'ShibaRAW').slice(0, 80),
      body: String(payload.body || '').slice(0, 240)
    });
    n.show();
    return { shown: true };
  });

  ipcMain.handle('shiba:runtimeInfo', () => ({
    desktop: true,
    electron: process.versions.electron || '',
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    updatePolicy: 'offline-first'
  }));

  ipcMain.handle('shiba:verifyOfflineUpdate', async (_event, { packagePath, manifestPath, allowRollback = false } = {}) => {
    if (typeof packagePath !== 'string' || !packagePath.trim() || typeof manifestPath !== 'string' || !manifestPath.trim()) {
      throw Error('请同时提供离线安装包与更新清单路径');
    }
    const absManifest = resolve(manifestPath);
    const mStat = await lstat(absManifest);
    if (mStat.isSymbolicLink() || !mStat.isFile()) {
      throw Error('更新清单必须是常规文件且不能为符号链接 / Update manifest must be a regular file');
    }
    if (mStat.size > MAX_MANIFEST_BYTES) {
      throw Error(`更新清单文件过大（上限 ${MAX_MANIFEST_BYTES} B）/ Update manifest exceeds size limit`);
    }
    const manifest = JSON.parse(await readFile(absManifest, 'utf8'));
    const absPkg = resolve(packagePath);
    const plan = planUpdate({
      currentVersion: app.getVersion(),
      manifest,
      filename: absPkg,
      allowRollback: Boolean(allowRollback)
    });
    if (plan.status === 'downgrade-blocked' || plan.status === 'unsupported-platform') {
      throw Error(plan.reason);
    }
    const verified = await verifyOfflinePackage(absPkg, manifest);
    return { ...verified, plan };
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    registerIpc();
    await startStudioServer();
    await createWindow();
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) await createWindow();
    });
  }).catch(err => {
    console.error('ShibaRAW Desktop failed to start:', err);
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    if (studioServer) {
      try { studioServer.close(); } catch {}
      try { studioServer.closeAllConnections?.(); } catch {}
      studioServer = null;
      studioUrl = '';
      studioOrigin = '';
      studioBootPromise = null;
    }
  });
}
