import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  Tray,
} from 'electron';
import { startTimeHeronServer } from '../dist/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const APP_ICON_PATH = path.join(ROOT_DIR, 'build', 'icon.png');
const PRELOAD_PATH = path.join(__dirname, 'preload.cjs');

const DARK_BG_COLOR = '#141416';
const LIGHT_BG_COLOR = '#F5F5F7';
const DEFAULT_QUICKBAR_SHORTCUT = 'CommandOrControl+Shift+Space';
const QUICKBAR_WIDTH = 640;
const QUICKBAR_HEIGHT = 420;
const SHUTDOWN_TIMEOUT_MS = 4000;
const STATUS_POLL_INTERVAL_MS = 8000;
const SCREEN_CAPTURE_TIMEOUT_MS = 8000;

// Single-instance lock so double-clicking TimeHeron focuses the existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let quickBarWindow = null;
let tray = null;
let runningServer = null;
let activeDataDir = null;

let isQuitting = false;
let isShuttingDown = false;
let isCapturingScreen = false;
let pendingShowQuickBar = false;
let quickBarReady = false;
let quickBarLastShownAt = 0;

let currentQuickBarShortcut =
  (process.env.TIMEHERON_QUICKBAR_SHORTCUT || '').trim() || DEFAULT_QUICKBAR_SHORTCUT;
let registeredQuickBarShortcut = null;

let pendingApprovalCount = 0;
let statusPollTimer = null;
let statusPollAbort = null;

const activeNotifications = new Set();

let desktopState = {
  trayMinimizeHintShown: false,
};

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function withTimeout(promise, ms) {
  let timer = null;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, ms);
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isWindowAlive(win) {
  return Boolean(win && !win.isDestroyed());
}

function getThemeBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? DARK_BG_COLOR : LIGHT_BG_COLOR;
}

function getDesktopStateFilePath() {
  const baseDir = activeDataDir || app.getPath('userData');
  return path.join(baseDir, 'desktop-state.json');
}

function loadDesktopState() {
  try {
    const stateFile = getDesktopStateFilePath();
    if (!fs.existsSync(stateFile)) return;
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      desktopState = {
        ...desktopState,
        trayMinimizeHintShown: Boolean(parsed.trayMinimizeHintShown),
      };
    }
  } catch (err) {
    console.warn('[TimeHeron Desktop] Failed to load desktop state:', err instanceof Error ? err.message : err);
  }
}

function saveDesktopState() {
  try {
    const stateFile = getDesktopStateFilePath();
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmpFile = `${stateFile}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(desktopState, null, 2), 'utf8');
    fs.renameSync(tmpFile, stateFile);
  } catch (err) {
    console.warn('[TimeHeron Desktop] Failed to persist desktop state:', err instanceof Error ? err.message : err);
  }
}

function expandHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isProtectedPath(resolvedPath) {
  const normalized = path.resolve(resolvedPath);
  const parsed = path.parse(normalized);
  if (normalized === parsed.root) return true;
  if (normalized === path.resolve(os.homedir())) return true;
  const lower = normalized.toLowerCase();
  const protectedRoots =
    process.platform === 'win32'
      ? ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\users']
      : ['/system', '/library', '/applications', '/usr', '/bin', '/sbin', '/etc', '/var', '/opt', '/users', '/home'];
  return protectedRoots.includes(lower);
}

function isAuthorizedIpcSender(event) {
  try {
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
    if (!senderUrl) return false;
    const parsed = new URL(senderUrl);
    if (runningServer?.url) {
      const serverOrigin = new URL(runningServer.url).origin;
      return parsed.origin === serverOrigin;
    }
    return false;
  } catch {
    return false;
  }
}

function canUseNativeLoginItem() {
  return app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32');
}

function getLoginItemEnabled() {
  if (!canUseNativeLoginItem()) {
    return false;
  }
  try {
    const settings = app.getLoginItemSettings();
    return Boolean(settings?.openAtLogin);
  } catch (err) {
    console.warn('[TimeHeron Desktop] getLoginItemSettings failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

function setLoginItemEnabled(enabled) {
  const next = Boolean(enabled);
  if (!canUseNativeLoginItem()) {
    console.info(
      `[TimeHeron Desktop] Launch at login (${next}) skipped in ${app.isPackaged ? process.platform : 'development'} mode (safe degradation).`
    );
    rebuildTrayMenu();
    return false;
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: next,
      openAsHidden: false,
    });
    const actual = Boolean(app.getLoginItemSettings()?.openAtLogin);
    rebuildTrayMenu();
    return actual;
  } catch (err) {
    console.warn('[TimeHeron Desktop] setLoginItemSettings failed:', err instanceof Error ? err.message : err);
    rebuildTrayMenu();
    return false;
  }
}

function showNativeNotification(title, body, route) {
  try {
    if (!Notification.isSupported()) return;
    const safeTitle = String(title || 'TimeHeron · 时间鹤').trim().slice(0, 120) || 'TimeHeron · 时间鹤';
    const safeBody = String(body || '').trim().slice(0, 400);
    const opts = {
      title: safeTitle,
      body: safeBody,
    };
    if (process.platform !== 'darwin' && fs.existsSync(APP_ICON_PATH)) {
      opts.icon = APP_ICON_PATH;
    }
    const notif = new Notification(opts);
    activeNotifications.add(notif);
    const cleanup = () => activeNotifications.delete(notif);
    notif.once('click', () => {
      cleanup();
      showMainWindow(route);
    });
    notif.once('close', cleanup);
    notif.once('failed', cleanup);
    notif.show();
  } catch (err) {
    console.warn('[TimeHeron Desktop] Notification failed:', err instanceof Error ? err.message : err);
  }
}

function formatShortcutForDisplay(accelerator) {
  if (!accelerator) return '';
  if (process.platform === 'darwin') {
    return accelerator
      .replace(/CommandOrControl/gi, '⌘')
      .replace(/CmdOrCtrl/gi, '⌘')
      .replace(/Shift/gi, '⇧')
      .replace(/Alt|Option/gi, '⌥')
      .replace(/Control|Ctrl/gi, '⌃')
      .replace(/\+/g, '');
  }
  return accelerator.replace(/CommandOrControl/gi, 'Ctrl').replace(/CmdOrCtrl/gi, 'Ctrl');
}

function resolveSafeRouteUrl(baseUrl, route) {
  if (!baseUrl || typeof route !== 'string') return null;
  const trimmed = route.trim();
  if (!trimmed) return null;
  try {
    const base = new URL(baseUrl);
    let candidate;
    if (trimmed.startsWith('/') || trimmed.startsWith('?') || trimmed.startsWith('#')) {
      candidate = new URL(trimmed, base);
    } else if (/^https?:\/\//i.test(trimmed)) {
      candidate = new URL(trimmed);
    } else {
      // Bare tab/route token (e.g. 'tasks', 'approvals', 'settings'): hash navigation avoids full reload
      candidate = new URL(`#${encodeURIComponent(trimmed)}`, base);
    }
    if (candidate.origin !== base.origin) return null;
    return candidate.toString();
  } catch {
    return null;
  }
}

function applyRouteToMainWindow(win, route) {
  if (!isWindowAlive(win) || win.webContents.isDestroyed() || typeof route !== 'string') return;
  const trimmed = route.trim();
  if (!trimmed || !runningServer?.url) return;

  const currentUrl = win.webContents.getURL() || runningServer.url;
  const isHashOrToken =
    trimmed.startsWith('#') ||
    (!trimmed.startsWith('/') && !trimmed.startsWith('?') && !/^https?:\/\//i.test(trimmed));
  const targetUrl = resolveSafeRouteUrl(isHashOrToken ? currentUrl : runningServer.url, trimmed);
  if (!targetUrl) return;

  try {
    win.webContents.send('timeheron:navigate', trimmed);
  } catch {
    // ignore
  }

  if (targetUrl !== currentUrl) {
    void win.loadURL(targetUrl);
  }
}

function showMainWindow(route) {
  if (isQuitting) return;
  if (!isWindowAlive(mainWindow)) {
    if (!runningServer?.url) return;
    createMainWindow(runningServer.url, route);
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  if (typeof route === 'string' && route.trim()) {
    applyRouteToMainWindow(mainWindow, route);
  }
}

function positionQuickBarWindow(win) {
  if (!isWindowAlive(win)) return;
  try {
    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const x = Math.round(workArea.x + (workArea.width - QUICKBAR_WIDTH) / 2);
    const preferredY = workArea.y + Math.max(48, Math.round(workArea.height * 0.18));
    const maxY = Math.max(workArea.y, workArea.y + workArea.height - QUICKBAR_HEIGHT - 16);
    const y = Math.min(preferredY, maxY);
    win.setPosition(x, y, false);
  } catch {
    // ignore positioning errors
  }
}

function showQuickBarNow() {
  if (isQuitting || !isWindowAlive(quickBarWindow)) return;
  pendingShowQuickBar = false;
  positionQuickBarWindow(quickBarWindow);
  try {
    if (process.platform === 'darwin') {
      quickBarWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      quickBarWindow.setAlwaysOnTop(true, 'floating');
    } else {
      quickBarWindow.setAlwaysOnTop(true);
    }
  } catch {
    // ignore
  }
  quickBarLastShownAt = Date.now();
  quickBarWindow.show();
  quickBarWindow.focus();
  if (!quickBarWindow.webContents.isDestroyed()) {
    try {
      quickBarWindow.webContents.send('timeheron:quickbar-shown');
    } catch {
      // ignore
    }
  }
}

function hideQuickBar() {
  pendingShowQuickBar = false;
  if (!isWindowAlive(quickBarWindow)) return;
  try {
    if (quickBarWindow.isVisible()) {
      quickBarWindow.hide();
    }
  } catch {
    // ignore
  }
}

function createQuickBarWindow(serverUrl) {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  const windowOptions = {
    width: QUICKBAR_WIDTH,
    height: QUICKBAR_HEIGHT,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: true,
    show: false,
    transparent: isMac,
    backgroundColor: isMac ? '#00000000' : getThemeBackgroundColor(),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
    },
  };

  if (isMac) {
    windowOptions.vibrancy = 'under-window';
    windowOptions.visualEffectState = 'active';
    windowOptions.roundedCorners = true;
  } else if (isWin) {
    windowOptions.backgroundMaterial = 'acrylic';
  }

  quickBarReady = false;
  const win = new BrowserWindow(windowOptions);
  quickBarWindow = win;

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      hideQuickBar();
    }
  });

  win.on('blur', () => {
    if (isCapturingScreen) return;
    if (Date.now() - quickBarLastShownAt < 180) return;
    hideQuickBar();
  });

  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      hideQuickBar();
    }
  });

  const markReadyAndMaybeShow = () => {
    if (quickBarWindow !== win || !isWindowAlive(win)) return;
    quickBarReady = true;
    if (pendingShowQuickBar && !isQuitting) {
      showQuickBarNow();
    }
  };

  win.once('ready-to-show', markReadyAndMaybeShow);
  const fallbackReadyTimer = setTimeout(markReadyAndMaybeShow, 1500);
  fallbackReadyTimer.unref?.();

  win.on('closed', () => {
    clearTimeout(fallbackReadyTimer);
    if (quickBarWindow === win) {
      quickBarWindow = null;
      quickBarReady = false;
      pendingShowQuickBar = false;
    }
  });

  const quickBarUrl = new URL('/?mode=quickbar', serverUrl).toString();
  void win.loadURL(quickBarUrl);
  return win;
}

function toggleQuickBar(forceShow = false) {
  if (isQuitting || !runningServer?.url) return;
  if (!isWindowAlive(quickBarWindow)) {
    pendingShowQuickBar = true;
    createQuickBarWindow(runningServer.url);
    return;
  }
  if (!forceShow && quickBarWindow.isVisible()) {
    hideQuickBar();
    return;
  }
  if (quickBarReady) {
    showQuickBarNow();
  } else {
    pendingShowQuickBar = true;
  }
}

function unregisterQuickBarShortcut() {
  if (!registeredQuickBarShortcut) return;
  try {
    globalShortcut.unregister(registeredQuickBarShortcut);
  } catch {
    // ignore
  }
  registeredQuickBarShortcut = null;
}

function unregisterAllShortcuts() {
  registeredQuickBarShortcut = null;
  try {
    globalShortcut.unregisterAll();
  } catch {
    // ignore
  }
}

function registerQuickBarShortcut(accelerator = DEFAULT_QUICKBAR_SHORTCUT) {
  const candidate = String(accelerator || '').trim() || DEFAULT_QUICKBAR_SHORTCUT;
  unregisterQuickBarShortcut();
  try {
    const ok = globalShortcut.register(candidate, () => {
      toggleQuickBar(false);
    });
    if (ok) {
      currentQuickBarShortcut = candidate;
      registeredQuickBarShortcut = candidate;
      rebuildTrayMenu();
      return true;
    }
    console.warn(`[TimeHeron Desktop] Global shortcut "${candidate}" unavailable; continuing without hotkey.`);
  } catch (err) {
    console.warn(
      `[TimeHeron Desktop] Failed to register global shortcut "${candidate}":`,
      err instanceof Error ? err.message : err
    );
  }
  currentQuickBarShortcut = candidate;
  registeredQuickBarShortcut = null;
  rebuildTrayMenu();
  return false;
}

async function capturePrimaryScreenDataUrl() {
  if (isCapturingScreen) return null;
  isCapturingScreen = true;
  const shouldTemporarilyMaskQuickBar =
    isWindowAlive(quickBarWindow) &&
    quickBarWindow.isVisible() &&
    (process.platform === 'darwin' || process.platform === 'win32');

  try {
    if (shouldTemporarilyMaskQuickBar) {
      try {
        quickBarWindow.setOpacity(0);
        await sleep(80);
      } catch {
        // ignore opacity errors
      }
    }

    const primaryDisplay = screen.getPrimaryDisplay();
    const scale = Math.min(primaryDisplay?.scaleFactor || 1, 2);
    const rawW = Math.round((primaryDisplay?.size?.width || 1280) * scale);
    const rawH = Math.round((primaryDisplay?.size?.height || 720) * scale);
    const maxW = 1600;
    const maxH = 1000;
    const ratio = Math.min(1, maxW / Math.max(1, rawW), maxH / Math.max(1, rawH));
    const thumbWidth = Math.max(320, Math.round(rawW * ratio));
    const thumbHeight = Math.max(180, Math.round(rawH * ratio));

    let sources = null;
    const capturePromise = desktopCapturer
      .getSources({
        types: ['screen'],
        thumbnailSize: { width: thumbWidth, height: thumbHeight },
        fetchWindowIcons: false,
      })
      .then((res) => {
        sources = res;
      });

    const completed = await withTimeout(capturePromise, SCREEN_CAPTURE_TIMEOUT_MS);
    if (!completed || !Array.isArray(sources) || sources.length === 0) {
      return null;
    }

    const primaryId = String(primaryDisplay?.id ?? '');
    const matched = sources.find((item) => String(item.display_id) === primaryId) || sources[0];
    if (!matched || !matched.thumbnail || matched.thumbnail.isEmpty()) {
      return null;
    }

    const dataUrl = matched.thumbnail.toDataURL();
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') && dataUrl.length > 32
      ? dataUrl
      : null;
  } catch (err) {
    console.warn('[TimeHeron Desktop] Screen capture failed:', err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (shouldTemporarilyMaskQuickBar && isWindowAlive(quickBarWindow)) {
      try {
        quickBarWindow.setOpacity(1);
      } catch {
        // ignore
      }
    }
    isCapturingScreen = false;
  }
}

function rebuildTrayMenu() {
  if (!tray || tray.isDestroyed() || !runningServer) return;
  try {
    const serverUrl = runningServer.url;
    const port = runningServer.port;
    const dataDir = runningServer.dataDir;
    const shortcutLabel = registeredQuickBarShortcut
      ? ` (${formatShortcutForDisplay(registeredQuickBarShortcut)})`
      : '';
    const loginSupported = canUseNativeLoginItem();
    const loginEnabled = getLoginItemEnabled();

    const approvalItem =
      pendingApprovalCount > 0
        ? {
            label: `待处理审批: ${pendingApprovalCount} 项（点击查看）`,
            click: () => showMainWindow('#approvals'),
          }
        : {
            label: '后台状态: 正常运行 · 无待审批',
            enabled: false,
          };

    const menu = Menu.buildFromTemplate([
      {
        label: `服务运行中 · 端口 ${port}`,
        enabled: false,
      },
      approvalItem,
      { type: 'separator' },
      {
        label: '打开时间鹤主界面',
        click: () => showMainWindow(),
      },
      {
        label: `打开快捷浮窗${shortcutLabel}`,
        click: () => toggleQuickBar(true),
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
        label: loginSupported ? '开机自动启动' : '开机自动启动（仅打包版生效）',
        type: 'checkbox',
        checked: loginEnabled,
        click: (menuItem) => {
          setLoginItemEnabled(Boolean(menuItem.checked));
        },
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
    tray.setToolTip(
      pendingApprovalCount > 0
        ? `TimeHeron · 端口 ${port} · ${pendingApprovalCount} 项待审批`
        : `TimeHeron · 时间鹤私人 AI 助理 (端口 ${port})`
    );
    if (process.platform === 'darwin') {
      try {
        tray.setTitle(pendingApprovalCount > 0 ? ` ${pendingApprovalCount}` : '');
      } catch {
        // ignore
      }
    }
  } catch (err) {
    console.warn('[TimeHeron Desktop] Tray menu rebuild failed:', err instanceof Error ? err.message : err);
  }
}

function createTray() {
  try {
    const trayIconPath =
      process.platform === 'darwin'
        ? path.join(ROOT_DIR, 'build', 'trayTemplate@2x.png')
        : APP_ICON_PATH;
    let img = nativeImage.createFromPath(trayIconPath);
    if (process.platform === 'darwin') {
      img = img.resize({ width: 18, height: 18 });
      img.setTemplateImage(true);
    } else {
      img = img.resize({ width: 20, height: 20 });
    }
    tray = new Tray(img);
    rebuildTrayMenu();
    tray.on('double-click', () => {
      showMainWindow();
    });
  } catch (err) {
    console.warn('[TimeHeron Desktop] Tray init skipped:', err instanceof Error ? err.message : err);
  }
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) {
    try {
      tray.destroy();
    } catch {
      // ignore
    }
  }
  tray = null;
}

async function pollBackendStatusOnce() {
  if (isQuitting || !runningServer?.url) return;
  if (statusPollAbort) {
    try {
      statusPollAbort.abort();
    } catch {
      // ignore
    }
  }
  const controller = new AbortController();
  statusPollAbort = controller;
  const timeout = setTimeout(() => controller.abort(), 2500);
  timeout.unref?.();

  try {
    const res = await fetch(`${runningServer.url}/api/approvals`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return;
    const data = await res.json();
    const list = Array.isArray(data?.approvals) ? data.approvals : [];
    const nextPending = list.filter((item) => item && item.status === 'pending').length;
    if (nextPending !== pendingApprovalCount) {
      pendingApprovalCount = nextPending;
      rebuildTrayMenu();
    }
  } catch {
    // Ignore transient poll/abort failures
  } finally {
    clearTimeout(timeout);
    if (statusPollAbort === controller) {
      statusPollAbort = null;
    }
  }
}

function startStatusPolling() {
  stopStatusPolling();
  void pollBackendStatusOnce();
  statusPollTimer = setInterval(() => {
    void pollBackendStatusOnce();
  }, STATUS_POLL_INTERVAL_MS);
  statusPollTimer.unref?.();
}

function stopStatusPolling() {
  if (statusPollTimer) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
  if (statusPollAbort) {
    try {
      statusPollAbort.abort();
    } catch {
      // ignore
    }
    statusPollAbort = null;
  }
}

async function syncDesktopConfigFromBackend() {
  if (isQuitting || !runningServer?.url) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  timeout.unref?.();
  try {
    const res = await fetch(`${runningServer.url}/api/config`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return;
    const data = await res.json();
    const configuredShortcut = data?.config?.desktop?.quickBarShortcut;
    if (
      typeof configuredShortcut === 'string' &&
      configuredShortcut.trim() &&
      configuredShortcut.trim() !== currentQuickBarShortcut
    ) {
      const ok = registerQuickBarShortcut(configuredShortcut.trim());
      if (!ok && configuredShortcut.trim() !== DEFAULT_QUICKBAR_SHORTCUT) {
        registerQuickBarShortcut(DEFAULT_QUICKBAR_SHORTCUT);
      }
    }
  } catch {
    // Keep default desktop settings if config endpoint is unavailable
  } finally {
    clearTimeout(timeout);
  }
}

function createMainWindow(serverUrl, initialRoute) {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 820,
    minHeight: 600,
    title: 'TimeHeron · 时间鹤',
    backgroundColor: getThemeBackgroundColor(),
    icon: APP_ICON_PATH,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow = win;

  let shown = false;
  const revealWindow = () => {
    if (shown || isQuitting || !isWindowAlive(win)) return;
    shown = true;
    win.show();
    win.focus();
  };

  win.once('ready-to-show', revealWindow);
  const fallbackShowTimer = setTimeout(revealWindow, 2000);
  fallbackShowTimer.unref?.();

  // Open external http/https links in the user's default system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Hide to background tray when user closes the window (keeps WeChat & Cron alive!)
  win.on('close', (e) => {
    if (!isQuitting && tray && !tray.isDestroyed()) {
      e.preventDefault();
      if (isWindowAlive(win)) {
        win.hide();
      }
      if (!desktopState.trayMinimizeHintShown) {
        desktopState.trayMinimizeHintShown = true;
        saveDesktopState();
        showNativeNotification(
          'TimeHeron · 时间鹤',
          'TimeHeron 已转入后台常驻，点击托盘图标可随时唤出'
        );
      }
    }
  });

  win.on('closed', () => {
    clearTimeout(fallbackShowTimer);
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const targetUrl = (initialRoute && resolveSafeRouteUrl(serverUrl, initialRoute)) || serverUrl;
  if (typeof initialRoute === 'string' && initialRoute.trim()) {
    win.webContents.once('did-finish-load', () => {
      if (isWindowAlive(win) && !win.webContents.isDestroyed()) {
        try {
          win.webContents.send('timeheron:navigate', initialRoute.trim());
        } catch {
          // ignore
        }
      }
    });
  }

  void win.loadURL(targetUrl);
  return win;
}

function destroyAllWindows() {
  if (isWindowAlive(quickBarWindow)) {
    try {
      quickBarWindow.destroy();
    } catch {
      // ignore
    }
  }
  quickBarWindow = null;
  quickBarReady = false;
  pendingShowQuickBar = false;

  if (isWindowAlive(mainWindow)) {
    try {
      mainWindow.destroy();
    } catch {
      // ignore
    }
  }
  mainWindow = null;

  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore
      }
    }
  }
}

async function shutdownBackendGracefully(srv) {
  if (!srv) return;
  const runStop = async () => {
    let stopSucceeded = false;
    if (typeof srv.stop === 'function') {
      try {
        await srv.stop();
        stopSucceeded = true;
      } catch (err) {
        console.warn('[TimeHeron Desktop] Server stop error:', err instanceof Error ? err.message : err);
      }
    }
    if (!stopSucceeded && srv.kernel && typeof srv.kernel.stop === 'function') {
      try {
        await srv.kernel.stop();
      } catch (err) {
        console.warn('[TimeHeron Desktop] Kernel stop error:', err instanceof Error ? err.message : err);
      }
    }
  };

  const finishedInTime = await withTimeout(runStop(), SHUTDOWN_TIMEOUT_MS);
  if (!finishedInTime) {
    console.warn(
      `[TimeHeron Desktop] Backend shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms timeout; forcing exit.`
    );
    if (srv.kernel && typeof srv.kernel.stop === 'function') {
      await withTimeout(
        Promise.resolve()
          .then(() => srv.kernel.stop())
          .catch(() => undefined),
        800
      );
    }
  }
}

function registerIpcHandlers() {
  ipcMain.on('timeheron:clipboard-read-text', (event) => {
    if (!isAuthorizedIpcSender(event)) {
      event.returnValue = '';
      return;
    }
    try {
      event.returnValue = clipboard.readText() || '';
    } catch {
      event.returnValue = '';
    }
  });

  ipcMain.handle('timeheron:screen-capture-data-url', async (event) => {
    if (!isAuthorizedIpcSender(event)) return null;
    return await capturePrimaryScreenDataUrl();
  });

  ipcMain.on('timeheron:quickbar-hide', (event) => {
    if (!isAuthorizedIpcSender(event)) return;
    hideQuickBar();
  });

  ipcMain.on('timeheron:main-open', (event, route) => {
    if (!isAuthorizedIpcSender(event)) return;
    showMainWindow(typeof route === 'string' ? route : undefined);
  });

  ipcMain.handle('timeheron:select-folder', async (event) => {
    if (!isAuthorizedIpcSender(event)) return null;
    const owner = BrowserWindow.fromWebContents(event.sender) || (isWindowAlive(mainWindow) ? mainWindow : undefined);
    const res = owner
      ? await dialog.showOpenDialog(owner, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('timeheron:select-file', async (event) => {
    if (!isAuthorizedIpcSender(event)) return null;
    const owner = BrowserWindow.fromWebContents(event.sender) || (isWindowAlive(mainWindow) ? mainWindow : undefined);
    const dialogOpts = {
      properties: ['openFile'],
      title: '选择浏览器可执行文件或应用',
    };
    const res = owner ? await dialog.showOpenDialog(owner, dialogOpts) : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('timeheron:shell-open-path', async (event, targetPath) => {
    if (!isAuthorizedIpcSender(event)) return '未授权的调用来源';
    try {
      const expanded = expandHomePath(targetPath);
      if (!expanded) return '目标路径不能为空';
      const resolved = path.resolve(expanded);
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch {
        try {
          fs.lstatSync(resolved);
          shell.showItemInFolder(resolved);
          return '';
        } catch {
          return `路径不存在: ${resolved}`;
        }
      }
      if (stat.isDirectory()) {
        return await shell.openPath(resolved);
      }
      shell.showItemInFolder(resolved);
      return '';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });

  ipcMain.handle('timeheron:shell-trash-path', async (event, targetPath) => {
    if (!isAuthorizedIpcSender(event)) return false;
    try {
      const expanded = expandHomePath(targetPath);
      if (!expanded) return false;
      const resolved = path.resolve(expanded);
      if (isProtectedPath(resolved)) {
        console.warn(`[TimeHeron Desktop] Refused to trash protected path: ${resolved}`);
        return false;
      }
      try {
        fs.lstatSync(resolved);
      } catch {
        return false;
      }
      await shell.trashItem(resolved);
      return true;
    } catch (err) {
      console.warn('[TimeHeron Desktop] trashItem failed:', err instanceof Error ? err.message : err);
      return false;
    }
  });

  ipcMain.handle('timeheron:login-item-get', (event) => {
    if (!isAuthorizedIpcSender(event)) return false;
    return getLoginItemEnabled();
  });

  ipcMain.handle('timeheron:login-item-set', (event, enabled) => {
    if (!isAuthorizedIpcSender(event)) return false;
    return setLoginItemEnabled(Boolean(enabled));
  });

  ipcMain.on('timeheron:notify', (event, payload) => {
    if (!isAuthorizedIpcSender(event)) return;
    const title = payload && typeof payload.title === 'string' ? payload.title : 'TimeHeron · 时间鹤';
    const body = payload && typeof payload.body === 'string' ? payload.body : '';
    const route = payload && typeof payload.route === 'string' ? payload.route : undefined;
    showNativeNotification(title, body, route);
  });

  ipcMain.handle('timeheron:quickbar-shortcut-get', (event) => {
    if (!isAuthorizedIpcSender(event)) return '';
    return currentQuickBarShortcut;
  });

  ipcMain.handle('timeheron:quickbar-shortcut-set', (event, shortcut) => {
    if (!isAuthorizedIpcSender(event)) return false;
    if (typeof shortcut !== 'string' || !shortcut.trim()) return false;
    return registerQuickBarShortcut(shortcut.trim());
  });
}

nativeTheme.on('updated', () => {
  const bg = getThemeBackgroundColor();
  if (isWindowAlive(mainWindow)) {
    try {
      mainWindow.setBackgroundColor(bg);
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'darwin' && isWindowAlive(quickBarWindow)) {
    try {
      quickBarWindow.setBackgroundColor(bg);
    } catch {
      // ignore
    }
  }
});

app.on('second-instance', () => {
  showMainWindow();
});

app.on('activate', () => {
  showMainWindow();
});

app.on('window-all-closed', () => {
  if (isQuitting) return;
  if ((!tray || tray.isDestroyed()) && process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  stopStatusPolling();
  unregisterAllShortcuts();
});

app.on('before-quit', (e) => {
  isQuitting = true;
  stopStatusPolling();
  unregisterAllShortcuts();
  destroyAllWindows();

  if (isShuttingDown) {
    e.preventDefault();
    return;
  }

  if (runningServer) {
    e.preventDefault();
    isShuttingDown = true;
    const srv = runningServer;
    runningServer = null;
    void (async () => {
      try {
        await shutdownBackendGracefully(srv);
      } finally {
        unregisterAllShortcuts();
        destroyAllWindows();
        destroyTray();
        app.exit(0);
      }
    })();
  } else {
    destroyTray();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!isQuitting) {
      isQuitting = true;
      app.quit();
    }
  });
}

app.whenReady().then(async () => {
  registerIpcHandlers();

  const dataDir = process.env.TIMEHERON_DATA_DIR || path.join(app.getPath('userData'), 'data');
  activeDataDir = dataDir;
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

    if (isQuitting) {
      const srv = runningServer;
      runningServer = null;
      await shutdownBackendGracefully(srv);
      app.exit(0);
      return;
    }

    activeDataDir = runningServer.dataDir || dataDir;
    loadDesktopState();

    createTray();
    createMainWindow(runningServer.url);
    registerQuickBarShortcut(currentQuickBarShortcut);
    startStatusPolling();
    void syncDesktopConfigFromBackend();
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    dialog.showErrorBox('TimeHeron 启动失败', msg);
    app.quit();
  }
});
