'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('timeheronDesktop', {
  isDesktop: true,
  platform: process.platform,

  /**
   * Synchronously read plain text from the OS clipboard via main-process IPC
   * (compatible with Electron's default renderer sandbox).
   * @returns {string}
   */
  readClipboardText: () => {
    try {
      const text = ipcRenderer.sendSync('timeheron:clipboard-read-text');
      return typeof text === 'string' ? text : '';
    } catch {
      return '';
    }
  },

  /**
   * Capture a PNG data URL thumbnail of the primary display using Electron desktopCapturer.
   * Gracefully resolves to null on permission denial or capture failure.
   * @returns {Promise<string | null>}
   */
  captureScreenDataUrl: async () => {
    try {
      const dataUrl = await ipcRenderer.invoke('timeheron:screen-capture-data-url');
      return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : null;
    } catch {
      return null;
    }
  },

  /**
   * Hide the Global Quick Bar floating window if visible.
   */
  hideQuickBar: () => {
    ipcRenderer.send('timeheron:quickbar-hide');
  },

  /**
   * Show and focus the main TimeHeron window, optionally navigating to a same-origin route or tab.
   * @param {string} [route]
   */
  openMainWindow: (route) => {
    ipcRenderer.send('timeheron:main-open', typeof route === 'string' ? route : undefined);
  },

  /**
   * Open a directory in the system file manager or reveal a file in Finder/Explorer.
   * Returns '' on success, or a non-empty error message on failure.
   * @param {string} targetPath
   * @returns {Promise<string>}
   */
  openPathInExplorer: async (targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return '目标路径不能为空';
    }
    try {
      const err = await ipcRenderer.invoke('timeheron:shell-open-path', targetPath);
      return typeof err === 'string' ? err : '';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  },

  /**
   * Move a file or directory to the OS trash/recycle bin.
   * @param {string} targetPath
   * @returns {Promise<boolean>}
   */
  trashPath: async (targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return false;
    }
    try {
      return Boolean(await ipcRenderer.invoke('timeheron:shell-trash-path', targetPath));
    } catch {
      return false;
    }
  },

  /**
   * Query whether launch-at-login is currently enabled.
   * @returns {Promise<boolean>}
   */
  getLoginItem: async () => {
    try {
      return Boolean(await ipcRenderer.invoke('timeheron:login-item-get'));
    } catch {
      return false;
    }
  },

  /**
   * Toggle launch-at-login (active in packaged macOS/Windows builds; degrades safely in dev mode).
   * @param {boolean} enabled
   * @returns {Promise<boolean>}
   */
  setLoginItem: async (enabled) => {
    try {
      return Boolean(await ipcRenderer.invoke('timeheron:login-item-set', Boolean(enabled)));
    } catch {
      return false;
    }
  },

  /**
   * Display an OS native notification; clicking it brings the main window to front.
   * @param {string} title
   * @param {string} body
   */
  notify: (title, body) => {
    ipcRenderer.send('timeheron:notify', {
      title: typeof title === 'string' ? title : String(title ?? ''),
      body: typeof body === 'string' ? body : String(body ?? ''),
    });
  },

  /**
   * Open an OS-native folder selection dialog and return the chosen absolute path (or null if cancelled).
   * @returns {Promise<string | null>}
   */
  selectFolder: async () => {
    try {
      const picked = await ipcRenderer.invoke('timeheron:select-folder');
      return typeof picked === 'string' && picked.trim() ? picked : null;
    } catch {
      return null;
    }
  },

  /**
   * Open an OS-native file selection dialog (e.g., to pick a custom browser binary or .app bundle).
   * @returns {Promise<string | null>}
   */
  selectFile: async () => {
    try {
      const picked = await ipcRenderer.invoke('timeheron:select-file');
      return typeof picked === 'string' && picked.trim() ? picked : null;
    } catch {
      return null;
    }
  },

  /**
   * Query the current Global Quick Bar accelerator string.
   * @returns {Promise<string>}
   */
  getQuickBarShortcut: async () => {
    try {
      const shortcut = await ipcRenderer.invoke('timeheron:quickbar-shortcut-get');
      return typeof shortcut === 'string' ? shortcut : '';
    } catch {
      return '';
    }
  },

  /**
   * Update and re-register the Global Quick Bar shortcut at runtime.
   * @param {string} shortcut
   * @returns {Promise<boolean>}
   */
  setQuickBarShortcut: async (shortcut) => {
    if (typeof shortcut !== 'string' || !shortcut.trim()) {
      return false;
    }
    try {
      return Boolean(await ipcRenderer.invoke('timeheron:quickbar-shortcut-set', shortcut.trim()));
    } catch {
      return false;
    }
  },

  /**
   * Subscribe to route navigation requests sent via openMainWindow(route).
   * Returns an unsubscribe function.
   * @param {(route: string) => void} callback
   * @returns {() => void}
   */
  onNavigate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, route) => {
      if (typeof route === 'string') {
        callback(route);
      }
    };
    ipcRenderer.on('timeheron:navigate', listener);
    return () => {
      ipcRenderer.removeListener('timeheron:navigate', listener);
    };
  },

  /**
   * Subscribe to Quick Bar show events (useful for re-focusing input on summon).
   * Returns an unsubscribe function.
   * @param {() => void} callback
   * @returns {() => void}
   */
  onQuickBarShown: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => {
      callback();
    };
    ipcRenderer.on('timeheron:quickbar-shown', listener);
    return () => {
      ipcRenderer.removeListener('timeheron:quickbar-shown', listener);
    };
  },
});
