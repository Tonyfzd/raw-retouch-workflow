// Standalone Electron shell for ShibaRAW v2.0.
// Boots the local 127.0.0.1 Studio server in-process once, enforces strict loopback-only navigation,
// and bridges native folder direct-read, completion notifications, and offline update verification.
import { app, BrowserWindow, dialog, ipcMain, Notification } from 'electron';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkLocalInstaller } from './updater.js';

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

  ipcMain.handle('shiba:verifyOfflineUpdate', async (event, allowRollback) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || !isAllowedOrigin(event.senderFrame?.url)) {
      throw Error('Inactive Studio window');
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 ShibaRAW 安装包 / Select ShibaRAW package',
      properties: ['openFile'],
      filters: [{name:'ShibaRAW',extensions:process.platform === 'darwin' ? ['dmg','zip'] : ['exe']}]
    });
    if (result.canceled || !result.filePaths.length) return {cancelled:true};
    return checkLocalInstaller(result.filePaths[0], app.getVersion(), {allowRollback:allowRollback === true});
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

  const diagExit = process.env.SHIBARAW_EXIT_DIAG === '1';
  let exitDiagTimer = null;
  const logExitDiag = (stage) => {
    if (!diagExit) return;
    const res = process.getActiveResourcesInfo?.() ?? [];
    console.error(`[exit-diag] ${new Date().toISOString()} ${stage} pid=${process.pid} resources=${JSON.stringify(res)}`);
  };

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    logExitDiag('before-quit:start');
    if (studioServer) {
      try { studioServer.close(); } catch {}
      try { studioServer.closeAllConnections?.(); } catch {}
      studioServer = null;
      studioUrl = '';
      studioOrigin = '';
      studioBootPromise = null;
    }
    logExitDiag('before-quit:end');
    if (diagExit && !exitDiagTimer) {
      exitDiagTimer = setTimeout(() => logExitDiag('still-alive:+5s'), 5000).unref();
    }
  });

  app.on('will-quit', () => logExitDiag('will-quit'));
  app.on('quit', (_e, code) => logExitDiag(`quit:${code}`));
}
