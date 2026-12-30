import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import type { DetectedBrowserOption } from '../types.js';

export interface DetectedBrowser {
  id?: string;
  executablePath: string;
  name: string;
  category?: 'system' | 'fingerprint' | 'playwright';
}

function whichBinary(name: string): string | undefined {
  try {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(locator, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    return out && fs.existsSync(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

export function expandUserHomePath(rawPath?: string): string {
  if (!rawPath || !rawPath.trim()) return process.cwd();
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * Resolve a user-supplied browser executable path.
 * On macOS, automatically resolves `.app` bundles (e.g. `/Applications/Google Chrome.app`)
 * to the inner binary under `Contents/MacOS/`.
 */
export function resolveBrowserExecutablePath(rawPath?: string): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const candidate = expandUserHomePath(rawPath);
  if (!fs.existsSync(candidate)) return null;

  try {
    const stat = fs.statSync(candidate);
    if (stat.isFile()) return candidate;
    if (stat.isDirectory() && process.platform === 'darwin' && candidate.endsWith('.app')) {
      // Try CFBundleExecutable in Info.plist first
      const infoPlist = path.join(candidate, 'Contents', 'Info.plist');
      if (fs.existsSync(infoPlist)) {
        try {
          const plistText = fs.readFileSync(infoPlist, 'utf8');
          const m = plistText.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/i);
          if (m?.[1]) {
            const inner = path.join(candidate, 'Contents', 'MacOS', m[1].trim());
            if (fs.existsSync(inner) && fs.statSync(inner).isFile()) return inner;
          }
        } catch {
          // binary plist or unreadable: fall back to scanning Contents/MacOS
        }
      }
      const macosDir = path.join(candidate, 'Contents', 'MacOS');
      if (fs.existsSync(macosDir)) {
        const entries = fs.readdirSync(macosDir);
        const appBase = path.basename(candidate, '.app');
        const exact = entries.find((e) => e === appBase);
        if (exact) {
          const p = path.join(macosDir, exact);
          if (fs.statSync(p).isFile()) return p;
        }
        for (const e of entries) {
          const p = path.join(macosDir, e);
          if (fs.statSync(p).isFile()) return p;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Shallow bounded search for CloakBrowser cached Chromium binaries (`~/.cloakbrowser`, caches, etc.).
 */
function detectCloakBrowserBinary(): string | null {
  const home = os.homedir();
  const roots = [
    path.join(home, '.cloakbrowser'),
    path.join(home, '.cache', 'cloakbrowser'),
    path.join(home, 'Library', 'Caches', 'cloakbrowser'),
    ...(process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'cloakbrowser')]
      : []),
  ].filter((d) => fs.existsSync(d));

  const targetNames =
    process.platform === 'win32'
      ? new Set(['chrome.exe', 'chromium.exe', 'cloakbrowser.exe'])
      : process.platform === 'darwin'
        ? new Set(['Chromium', 'Google Chrome for Testing', 'Google Chrome', 'CloakBrowser', 'chrome'])
        : new Set(['chrome', 'chromium', 'cloakbrowser']);

  const queue: Array<{ dir: string; depth: number }> = roots.map((dir) => ({ dir, depth: 0 }));
  let visited = 0;

  while (queue.length > 0 && visited < 200) {
    const cur = queue.shift()!;
    visited++;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur.dir, ent.name);
      if (ent.isFile() && targetNames.has(ent.name)) {
        return full;
      }
      if (ent.isDirectory() && cur.depth < 6) {
        if (process.platform === 'darwin' && ent.name.endsWith('.app')) {
          const resolved = resolveBrowserExecutablePath(full);
          if (resolved) return resolved;
        }
        queue.push({ dir: full, depth: cur.depth + 1 });
      }
    }
  }
  return null;
}

/**
 * Scan all installed Chromium-compatible browser kernels + return recommended catalog.
 */
export function listAvailableBrowsers(): {
  installed: DetectedBrowserOption[];
  recommended: DetectedBrowserOption[];
} {
  const seenPaths = new Set<string>();
  const installed: DetectedBrowserOption[] = [];

  const pushInstalled = (opt: DetectedBrowserOption) => {
    const norm = path.resolve(opt.executablePath);
    if (seenPaths.has(norm)) return;
    seenPaths.add(norm);
    installed.push({ ...opt, executablePath: norm, installed: true });
  };

  const candidates: Array<{
    id: string;
    path: string;
    name: string;
    category: 'system' | 'fingerprint' | 'playwright';
    description?: string;
  }> = [];

  if (process.platform === 'darwin') {
    candidates.push(
      {
        id: 'chrome',
        path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        name: 'Google Chrome',
        category: 'system',
        description: '本机真实 Chrome，日常最稳',
      },
      {
        id: 'edge',
        path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        name: 'Microsoft Edge',
        category: 'system',
        description: '轻量稳定，兼容性好',
      },
      {
        id: 'brave',
        path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        name: 'Brave Browser',
        category: 'system',
        description: '自带隐私防护与广告拦截',
      },
      {
        id: 'chromium',
        path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        name: 'Chromium',
        category: 'system',
        description: '开源纯净版 Chromium',
      },
      {
        id: 'chrome_user',
        path: path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        name: 'Google Chrome (用户目录)',
        category: 'system',
        description: '用户目录下的 Chrome',
      }
    );
  } else if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const progFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      {
        id: 'chrome',
        path: path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        name: 'Google Chrome',
        category: 'system',
        description: '本机真实 Chrome，日常最稳',
      },
      {
        id: 'chrome',
        path: path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        name: 'Google Chrome',
        category: 'system',
        description: '本机真实 Chrome，日常最稳',
      },
      {
        id: 'chrome_user',
        path: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        name: 'Google Chrome',
        category: 'system',
        description: '本机真实 Chrome，日常最稳',
      },
      {
        id: 'edge',
        path: path.join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        name: 'Microsoft Edge',
        category: 'system',
        description: 'Windows 自带，开箱即用',
      },
      {
        id: 'edge',
        path: path.join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        name: 'Microsoft Edge',
        category: 'system',
        description: 'Windows 自带，开箱即用',
      },
      {
        id: 'brave',
        path: path.join(progFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        name: 'Brave Browser',
        category: 'system',
        description: '自带隐私防护与广告拦截',
      }
    );
  } else {
    const binNames: Array<{ id: string; bin: string; name: string; description: string }> = [
      { id: 'chrome', bin: 'google-chrome', name: 'Google Chrome', description: '本机真实 Chrome，日常最稳' },
      { id: 'chrome', bin: 'google-chrome-stable', name: 'Google Chrome', description: '本机真实 Chrome，日常最稳' },
      { id: 'edge', bin: 'microsoft-edge', name: 'Microsoft Edge', description: '轻量稳定，兼容性好' },
      { id: 'brave', bin: 'brave-browser', name: 'Brave Browser', description: '自带隐私防护与广告拦截' },
      { id: 'chromium', bin: 'chromium', name: 'Chromium', description: '开源纯净版 Chromium' },
      { id: 'chromium', bin: 'chromium-browser', name: 'Chromium', description: '开源纯净版 Chromium' },
    ];
    for (const item of binNames) {
      const found = whichBinary(item.bin);
      if (found) {
        pushInstalled({
          id: item.id,
          name: item.name,
          executablePath: found,
          category: 'system',
          installed: true,
          description: item.description,
        });
      }
    }
    candidates.push(
      { id: 'chrome', path: '/usr/bin/google-chrome', name: 'Google Chrome', category: 'system' },
      { id: 'chromium', path: '/usr/bin/chromium', name: 'Chromium', category: 'system' },
      { id: 'chromium', path: '/usr/bin/chromium-browser', name: 'Chromium', category: 'system' },
      { id: 'chromium', path: '/snap/bin/chromium', name: 'Chromium (Snap)', category: 'system' }
    );
  }

  for (const c of candidates) {
    if (c.path && fs.existsSync(c.path)) {
      pushInstalled({
        id: c.id,
        name: c.name,
        executablePath: c.path,
        category: c.category,
        installed: true,
        description: c.description,
      });
    }
  }

  // Detect locally installed CloakBrowser anti-detect Chromium kernel (if present)
  const cloakPath = detectCloakBrowserBinary();
  if (cloakPath) {
    pushInstalled({
      id: 'cloakbrowser',
      name: 'CloakBrowser（开源反指纹内核）',
      executablePath: cloakPath,
      category: 'fingerprint',
      installed: true,
      description: 'C++ 源码级反指纹 Chromium，适合外贸/多账号防关联',
    });
  }

  // Detect Playwright's downloaded Chromium (if present)
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && fs.existsSync(pwPath)) {
      pushInstalled({
        id: 'playwright_chromium',
        name: 'Playwright Chromium',
        executablePath: pwPath,
        category: 'playwright',
        installed: true,
        description: 'Playwright 独立内置版 Chromium',
      });
    }
  } catch {
    // ignore
  }

  const findInstalledPath = (id: string) => installed.find((item) => item.id === id)?.executablePath || '';

  const recommended: DetectedBrowserOption[] = [
    {
      id: 'chrome',
      name: 'Google Chrome',
      executablePath: findInstalledPath('chrome') || findInstalledPath('chrome_user'),
      category: 'system',
      installed: Boolean(findInstalledPath('chrome') || findInstalledPath('chrome_user')),
      description: '日常最稳，登录常用网站最不易触发风控',
      downloadUrl: 'https://www.google.com/chrome/',
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      executablePath: findInstalledPath('edge'),
      category: 'system',
      installed: Boolean(findInstalledPath('edge')),
      description: 'Windows 自带开箱即用，macOS 同样轻量稳定',
      downloadUrl: 'https://www.microsoft.com/edge',
    },
    {
      id: 'cloakbrowser',
      name: 'CloakBrowser（开源反指纹）',
      executablePath: findInstalledPath('cloakbrowser'),
      category: 'fingerprint',
      installed: Boolean(findInstalledPath('cloakbrowser')),
      description: '专为 AI Agent 与外贸/跨境防关联打造的源码级反指纹 Chromium',
      downloadUrl: 'https://github.com/CloakHQ/CloakBrowser',
      installHint: '安装后会自动识别 ~/.cloakbrowser，也可在下方手动指定路径或直接让助理帮你安装配置',
    },
    {
      id: 'brave',
      name: 'Brave Browser',
      executablePath: findInstalledPath('brave'),
      category: 'system',
      installed: Boolean(findInstalledPath('brave')),
      description: '自带强隐私防护与广告拦截的 Chromium 内核',
      downloadUrl: 'https://brave.com/',
    },
  ];

  return { installed, recommended };
}

/**
 * Cross-platform browser auto-discovery (macOS / Windows / Linux).
 * Priority:
 * 1. Explicit configured browser executablePath (custom kernel / user-selected engine)
 * 2. TIMEHERON_CHROME_PATH / CHROME_PATH environment override
 * 3. Native system Chrome / Edge / Brave / Chromium for current OS
 * 4. CloakBrowser / Playwright Chromium (if installed locally)
 */
export function detectSystemBrowser(configuredExecutablePath?: string): DetectedBrowser | null {
  if (configuredExecutablePath && configuredExecutablePath.trim()) {
    const resolved = resolveBrowserExecutablePath(configuredExecutablePath);
    if (resolved) {
      const base = path.basename(resolved);
      return {
        id: 'custom',
        executablePath: resolved,
        name: /cloak/i.test(resolved) ? 'CloakBrowser (自定义)' : `自定义内核 (${base})`,
        category: /cloak/i.test(resolved) ? 'fingerprint' : 'system',
      };
    }
  }

  const envOverride = (process.env.TIMEHERON_CHROME_PATH || process.env.CHROME_PATH || '').trim();
  if (envOverride) {
    const resolved = resolveBrowserExecutablePath(envOverride);
    if (resolved) {
      return { id: 'env', executablePath: resolved, name: '自定义浏览器 (环境变量)', category: 'system' };
    }
  }

  const { installed } = listAvailableBrowsers();
  if (installed.length > 0) {
    const first = installed[0];
    return {
      id: first.id,
      executablePath: first.executablePath,
      name: first.name,
      category: first.category,
    };
  }

  return null;
}
