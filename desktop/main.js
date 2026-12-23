// Standalone Electron shell for ShibaRAW v2.0.
// Boots the local 127.0.0.1 Studio server in-process, enforces strict loopback-only navigation,
// and bridges native folder direct-read, completion notifications, and offline update verification.
import { app, BrowserWindow, dialog, ipcMain, Notification } from 'electron';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../studio/server.js';
import { verifyOfflinePackage } from './updater.js';

const here = fileURLToPath(new URL('.', import.meta.url));
let mainWindow = null;
let studioServer = null;
let studioOrigin = '';

function isAllowedOrigin(targetUrl) {
  try {
    return studioOrigin && new URL(targetUrl).origin === studioOrigin;
  } catch {
    return false;
  }
}

async function createWindow() {
  process.env.SHIBA_DESKTOP = '1';
  const dataRoot = process.env.RETOUCH_STUDIO_DIR
    ? resolve(process.env.RETOUCH_STUDIO_DIR)
    : join(app.getPath('userData'), 'studio');

  const started = await serve(dataRoot, { port: 0, open: false });
  studioServer = started.server;
  studioOrigin = new URL(started.url).origin;

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#121416',
    title: 'ShibaRAW — AI Photography Workflow',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, 'preload.js'),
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

  await mainWindow.loadURL(started.url);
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

  ipcMain.handle('shiba:verifyOfflineUpdate', async (_event, { packagePath, manifestPath } = {}) => {
    if (!packagePath || !manifestPath) throw Error('请同时提供离线安装包与更新清单路径');
    const manifest = JSON.parse(await readFile(resolve(manifestPath), 'utf8'));
    return verifyOfflinePackage(resolve(packagePath), manifest);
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
      studioServer = null;
    }
  });
}
