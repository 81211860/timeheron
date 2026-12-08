import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell } from 'electron';
import { startTimeHeronServer } from '../dist/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

// Single-instance lock so double-clicking TimeHeron focuses the existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let runningServer = null;
let isQuitting = false;

function createTray(serverUrl, dataDir) {
  try {
    const trayIconPath =
      process.platform === 'darwin'
        ? path.join(ROOT_DIR, 'build', 'trayTemplate@2x.png')
        : path.join(ROOT_DIR, 'build', 'icon.png');
    let img = nativeImage.createFromPath(trayIconPath);
    if (process.platform === 'darwin') {
      img = img.resize({ width: 18, height: 18 });
      img.setTemplateImage(true);
    } else {
      img = img.resize({ width: 20, height: 20 });
    }
    tray = new Tray(img);
    tray.setToolTip('TimeHeron · 时间鹤私人 AI 助理');
    const menu = Menu.buildFromTemplate([
      {
        label: '打开时间鹤主界面',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: `在系统浏览器中打开 (${serverUrl})`,
        click: () => void shell.openExternal(serverUrl),
      },
      {
        label: '打开本地数据与记忆目录',
        click: () => void shell.openPath(dataDir),
      },
      { type: 'separator' },
      {
        label: '退出时间鹤',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch (err) {
    console.warn('[TimeHeron Desktop] Tray init skipped:', err instanceof Error ? err.message : err);
  }
}

function createMainWindow(serverUrl) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 820,
    minHeight: 600,
    title: 'TimeHeron · 时间鹤',
    backgroundColor: '#F9F7F4',
    icon: path.join(ROOT_DIR, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Open external http/https links in the user's default system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Hide to background tray when user closes the window (keeps WeChat & Cron alive!)
  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  void mainWindow.loadURL(serverUrl);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', async (e) => {
  isQuitting = true;
  if (runningServer) {
    e.preventDefault();
    const srv = runningServer;
    runningServer = null;
    try {
      await srv.stop();
    } catch {
      // ignore
    }
    app.exit(0);
  }
});

app.whenReady().then(async () => {
  const dataDir = process.env.TIMEHERON_DATA_DIR || path.join(app.getPath('userData'), 'data');
  const webDistDir = path.join(ROOT_DIR, 'web', 'dist');

  try {
    // Prefer standard port 3800 so remote webhook / bookmarks work consistently; fallback to any open port if busy
    try {
      runningServer = await startTimeHeronServer({
        host: '127.0.0.1',
        port: Number(process.env.TIMEHERON_PORT || 3800),
        dataDir,
        webDistDir,
      });
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') {
        runningServer = await startTimeHeronServer({
          host: '127.0.0.1',
          port: 0,
          dataDir,
          webDistDir,
        });
      } else {
        throw err;
      }
    }

    createTray(runningServer.url, runningServer.dataDir);
    createMainWindow(runningServer.url);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    dialog.showErrorBox('TimeHeron 启动失败', msg);
    app.quit();
  }
});
