import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

export interface DetectedBrowser {
  executablePath: string;
  name: string;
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

/**
 * Cross-platform browser auto-discovery (macOS / Windows / Linux).
 * Priority:
 * 1. TIMEHERON_CHROME_PATH / CHROME_PATH environment override
 * 2. Native system Chrome / Edge / Brave / Chromium for current OS
 * 3. Playwright bundled Chromium (if installed via `npx playwright install chromium`)
 */
export function detectSystemBrowser(): DetectedBrowser | null {
  const envOverride = (process.env.TIMEHERON_CHROME_PATH || process.env.CHROME_PATH || '').trim();
  if (envOverride && fs.existsSync(envOverride)) {
    return { executablePath: envOverride, name: 'Custom Chrome/Chromium' };
  }

  const candidates: Array<{ path: string; name: string }> = [];

  if (process.platform === 'darwin') {
    candidates.push(
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', name: 'Google Chrome' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'Microsoft Edge' },
      { path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', name: 'Brave Browser' },
      { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', name: 'Chromium' },
      { path: path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'), name: 'Google Chrome (User)' }
    );
  } else if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const progFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      { path: path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
      { path: path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome' },
      { path: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Google Chrome (User)' },
      { path: path.join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
      { path: path.join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Microsoft Edge' },
      { path: path.join(progFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), name: 'Brave Browser' }
    );
  } else {
    // Linux / BSD
    const binNames = [
      { bin: 'google-chrome', name: 'Google Chrome' },
      { bin: 'google-chrome-stable', name: 'Google Chrome' },
      { bin: 'chromium', name: 'Chromium' },
      { bin: 'chromium-browser', name: 'Chromium' },
      { bin: 'microsoft-edge', name: 'Microsoft Edge' },
      { bin: 'brave-browser', name: 'Brave Browser' },
    ];
    for (const item of binNames) {
      const found = whichBinary(item.bin);
      if (found) return { executablePath: found, name: item.name };
    }
    candidates.push(
      { path: '/usr/bin/google-chrome', name: 'Google Chrome' },
      { path: '/usr/bin/chromium', name: 'Chromium' },
      { path: '/usr/bin/chromium-browser', name: 'Chromium' },
      { path: '/snap/bin/chromium', name: 'Chromium (Snap)' }
    );
  }

  for (const c of candidates) {
    if (c.path && fs.existsSync(c.path)) {
      return { executablePath: c.path, name: c.name };
    }
  }

  // Fallback to Playwright's bundled Chromium if available
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && fs.existsSync(pwPath)) {
      return { executablePath: pwPath, name: 'Playwright Chromium' };
    }
  } catch {
    // ignore
  }

  return null;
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
