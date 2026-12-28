import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { detectSystemBrowser } from '../utils/platform.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    browser: BrowserControllerService;
  }
}

export interface BrowserControllerConfig {
  dataDir: string;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserScrollMetrics {
  top: number;
  max: number;
  percent: number;
  scrollable: boolean;
}

export interface SetOfMarkItem {
  ref: string;
  index: number;
  x: number;
  y: number;
  xPct: number;
  yPct: number;
  width: number;
  height: number;
  tag: string;
  label: string;
}

export interface SetOfMarkResult {
  marks: SetOfMarkItem[];
  isCanvasGrid: boolean;
  screenshotPath: string;
  screenshotUpdatedAt: string;
  summary: string;
}

export interface BrowserStatusSnapshot {
  available: boolean;
  browserName: string;
  executablePath: string;
  running: boolean;
  headless: boolean;
  url: string;
  title: string;
  tabs: BrowserTabInfo[];
  hasScreenshot: boolean;
  screenshotUpdatedAt: string | null;
  profileDir: string;
  scroll?: BrowserScrollMetrics;
  snapshotMode?: 'aria' | 'dom_shadow' | 'som';
  somMarkCount?: number;
}

export interface BrowserActionInput {
  action:
    | 'open'
    | 'snapshot'
    | 'som_snapshot'
    | 'click'
    | 'click_point'
    | 'type'
    | 'fill'
    | 'press'
    | 'scroll'
    | 'select'
    | 'hover'
    | 'back'
    | 'forward'
    | 'reload'
    | 'wait'
    | 'screenshot'
    | 'new_tab'
    | 'switch_tab'
    | 'close_tab'
    | 'close';
  url?: string;
  ref?: string;
  selector?: string;
  text?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  xPct?: number;
  yPct?: number;
  x?: number;
  y?: number;
  pressEnter?: boolean;
  tabIndex?: number;
  headed?: boolean;
  ms?: number;
  visualFallback?: boolean;
  setOfMark?: boolean;
}

export interface BrowserActionDetailedResult {
  output: string;
  status: BrowserStatusSnapshot;
  somMarks?: SetOfMarkItem[];
}

interface AriaRefHint {
  role: string;
  name?: string;
  states: string[];
}

const SOM_OVERLAY_ID = '__th_som_overlay_root';
const INTERACTIVE_ARIA_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'listbox',
  'treeitem',
  'gridcell',
  'columnheader',
  'rowheader',
]);

function normalizeKeyName(raw?: string): string {
  const k = String(raw || 'Enter').trim();
  const alias: Record<string, string> = {
    enter: 'Enter',
    return: 'Enter',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    space: 'Space',
    backspace: 'Backspace',
    delete: 'Delete',
    del: 'Delete',
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    home: 'Home',
    end: 'End',
    pageup: 'PageUp',
    pagedown: 'PageDown',
  };
  return alias[k.toLowerCase()] || k;
}

function normalizePercentCoord(val: number | undefined, fallback = 0.5): number {
  if (val === undefined || Number.isNaN(Number(val))) return fallback;
  const n = Number(val);
  // Accept both 0..1 ratios and 0..100 percentages cleanly
  const ratio = n > 1 && n <= 100 ? n / 100 : n;
  return Math.min(0.99, Math.max(0.01, ratio));
}

function parseAriaSnapshotMetadata(yaml: string): {
  refs: Set<string>;
  hints: Map<string, AriaRefHint>;
  interactiveCount: number;
  compactTree: string;
} {
  const refs = new Set<string>();
  const hints = new Map<string, AriaRefHint>();
  let interactiveCount = 0;

  const rawLines = yaml.split(/\r?\n/);
  const compactLines: string[] = [];
  let charBudget = 0;
  const MAX_LINES = 220;
  const MAX_CHARS = 6500;

  for (const rawLine of rawLines) {
    if (!rawLine.trim()) continue;
    const refMatch = rawLine.match(/\[ref=([a-zA-Z0-9_-]+)\]/);
    const roleMatch = rawLine.match(/^\s*-\s+([a-zA-Z0-9_-]+)(?:\s+"([^"]*)")?/);
    const role = roleMatch?.[1]?.toLowerCase() || '';
    const name = roleMatch?.[2];

    if (refMatch) {
      const refId = refMatch[1];
      refs.add(refId);
      const states: string[] = [];
      for (const sm of rawLine.matchAll(/\[(expanded(?:=(?:true|false))?|checked(?:=mixed)?|selected|disabled|pressed(?:=mixed)?|readonly|required|active|level=\d+)\]/g)) {
        states.push(sm[1]);
      }
      hints.set(refId, { role, name, states });
      if (INTERACTIVE_ARIA_ROLES.has(role) || /\[cursor=pointer\]/.test(rawLine)) {
        interactiveCount += 1;
      }
    }

    if (compactLines.length < MAX_LINES && charBudget < MAX_CHARS) {
      // Rewrite `[ref=eN]` -> `[eN]` for concise model readability while preserving states
      let displayLine = rawLine.replace(/\[ref=([a-zA-Z0-9_-]+)\]/g, '[$1]');
      if (displayLine.length > 220) {
        displayLine = `${displayLine.slice(0, 217)}...`;
      }
      compactLines.push(displayLine);
      charBudget += displayLine.length + 1;
    }
  }

  if (rawLines.length > compactLines.length) {
    compactLines.push(`... (其余 ${rawLines.length - compactLines.length} 行已省略，可滚动页面查看)`);
  }

  return {
    refs,
    hints,
    interactiveCount,
    compactTree: compactLines.join('\n'),
  };
}

/**
 * Built-in Cross-Platform Persistent Browser Controller (macOS / Windows / Linux).
 * - Persistent user-data profile (`<dataDir>/browser_profile`) preserves logins, cookies, and multi-tab state.
 * - TECH-4: Uses Playwright native ARIA Accessibility Tree (`locator('body').ariaSnapshot({ mode: 'ai' })`)
 *   with automatic Shadow DOM + iframe deep fallback, exposing compact semantic `[e1]`/`[e2]` refs with
 *   live ARIA states (expanded/checked/selected/disabled).
 * - On-demand Set-of-Mark visual fallback: automatically overlays temporary numbered red bounding boxes
 *   (`m1`, `m2`, ...) on Canvas/non-semantic pages or after consecutive locator failures, returns exact
 *   viewport coordinate maps, and guarantees DOM overlay cleanup right after screenshotting.
 */
export class BrowserControllerService extends Service {
  private profileDir: string;
  private latestScreenshotPath: string;
  private context: BrowserContext | null = null;
  private activePage: Page | null = null;
  private isHeadless = true;
  private screenshotUpdatedAt: string | null = null;
  private detected = detectSystemBrowser();

  private lastSnapshotMode: 'aria' | 'dom_shadow' | 'som' = 'aria';
  private ariaRefs = new Set<string>();
  private ariaRefHints = new Map<string, AriaRefHint>();
  private domFallbackCoords = new Map<string, { x: number; y: number }>();
  private somMarks = new Map<string, SetOfMarkItem>();
  private consecutiveLocateFailures = 0;

  constructor(ctx: Context, public pluginConfig: BrowserControllerConfig) {
    super(ctx, 'browser');
    this.profileDir = path.join(pluginConfig.dataDir, 'browser_profile');
    this.latestScreenshotPath = path.join(pluginConfig.dataDir, 'browser_latest.png');
    fs.mkdirSync(this.profileDir, { recursive: true });

    ctx.effect(() => () => {
      void this.close();
    });
  }

  getDetectedBrowser() {
    if (!this.detected) {
      this.detected = detectSystemBrowser();
    }
    return this.detected;
  }

  getLatestScreenshotPath(): string {
    return this.latestScreenshotPath;
  }

  getSomMarks(): SetOfMarkItem[] {
    return Array.from(this.somMarks.values());
  }

  private getOpenPages(): Page[] {
    if (!this.context) return [];
    return this.context.pages().filter((p) => !p.isClosed());
  }

  private async ensurePage(): Promise<Page> {
    if (!this.context) {
      await this.launch({ headless: this.isHeadless });
    }
    const pages = this.getOpenPages();
    if (this.activePage && !this.activePage.isClosed() && pages.includes(this.activePage)) {
      return this.activePage;
    }
    if (pages.length > 0) {
      this.activePage = pages[pages.length - 1];
      return this.activePage;
    }
    const created = await this.context!.newPage();
    this.activePage = created;
    return created;
  }

  private resetPageState(): void {
    this.ariaRefs.clear();
    this.ariaRefHints.clear();
    this.domFallbackCoords.clear();
    this.somMarks.clear();
    this.consecutiveLocateFailures = 0;
  }

  async launch(opts?: { headless?: boolean; url?: string }): Promise<BrowserStatusSnapshot> {
    const wantHeadless = opts?.headless ?? true;
    const browser = this.getDetectedBrowser();
    if (!browser) {
      throw new Error(
        '未检测到可用的 Chrome / Edge / Chromium 浏览器。请安装 Chrome/Edge，或设置环境变量 TIMEHERON_CHROME_PATH，或运行 npx playwright install chromium。'
      );
    }

    // If switching between headless <-> headed, relaunch cleanly preserving cookies on disk
    if (this.context && this.isHeadless !== wantHeadless) {
      await this.close();
    }

    if (!this.context) {
      fs.mkdirSync(this.profileDir, { recursive: true });
      this.isHeadless = wantHeadless;
      this.context = await chromium.launchPersistentContext(this.profileDir, {
        executablePath: browser.executablePath,
        headless: wantHeadless,
        viewport: wantHeadless ? { width: 1280, height: 820 } : null,
        args: [
          '--no-sandbox',
          ...(wantHeadless ? ['--disable-gpu'] : []),
          '--disable-blink-features=AutomationControlled',
        ],
      });
      this.context.on('close', () => {
        this.context = null;
        this.activePage = null;
        this.resetPageState();
      });
      this.context.on('page', (p) => {
        this.activePage = p;
      });
    }

    const page = await this.ensurePage();
    if (opts?.url && opts.url.trim()) {
      const targetUrl = /^(?:https?|file|data|about):/i.test(opts.url.trim())
        ? opts.url.trim()
        : `https://${opts.url.trim()}`;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForTimeout(700);
      this.consecutiveLocateFailures = 0;
      await this.captureLiveScreenshot(page).catch(() => undefined);
    } else if (page.url() !== 'about:blank') {
      await this.captureLiveScreenshot(page).catch(() => undefined);
    }

    return this.getStatus();
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.activePage = null;
    this.resetPageState();
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
  }

  async getStatus(): Promise<BrowserStatusSnapshot> {
    const browser = this.getDetectedBrowser();
    const pages = this.getOpenPages();
    const active =
      this.activePage && !this.activePage.isClosed() && pages.includes(this.activePage)
        ? this.activePage
        : pages.length > 0
          ? pages[pages.length - 1]
          : null;

    if (active) {
      this.activePage = active;
    }

    const tabs: BrowserTabInfo[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      let title = '';
      try {
        title = await p.title();
      } catch {
        title = '';
      }
      tabs.push({
        index: i,
        title: title || p.url() || '新标签页',
        url: p.url(),
        active: p === active,
      });
    }

    let activeTitle = '';
    let scroll: BrowserScrollMetrics | undefined;
    if (active) {
      try {
        activeTitle = await active.title();
      } catch {
        activeTitle = '';
      }
      scroll = await this.readScrollMetrics(active).catch(() => undefined);
    }

    const hasScreenshot = fs.existsSync(this.latestScreenshotPath);
    let updatedAt = this.screenshotUpdatedAt;
    if (!updatedAt && hasScreenshot) {
      try {
        updatedAt = fs.statSync(this.latestScreenshotPath).mtime.toISOString();
      } catch {
        updatedAt = null;
      }
    }

    return {
      available: Boolean(browser),
      browserName: browser?.name || '未检测到浏览器',
      executablePath: browser?.executablePath || '',
      running: Boolean(this.context),
      headless: this.isHeadless,
      url: active ? active.url() : '',
      title: activeTitle,
      tabs,
      hasScreenshot,
      screenshotUpdatedAt: updatedAt,
      profileDir: this.profileDir,
      scroll,
      snapshotMode: this.lastSnapshotMode,
      somMarkCount: this.somMarks.size,
    };
  }

  private async readScrollMetrics(page: Page): Promise<BrowserScrollMetrics> {
    return page.evaluate(() => {
      const root = document.scrollingElement || document.documentElement || document.body;
      let bestTop = root ? root.scrollTop : window.scrollY;
      let bestMax = root ? Math.max(0, root.scrollHeight - window.innerHeight) : 0;

      // Also inspect largest visible nested scroll container (modern SPAs like GitHub/Notion/Feishu/X)
      const candidates = document.querySelectorAll<HTMLElement>('main, [role="main"], section, div');
      let bestArea = 0;
      const limit = Math.min(candidates.length, 400);
      for (let i = 0; i < limit; i++) {
        const el = candidates[i];
        const diff = el.scrollHeight - el.clientHeight;
        if (diff <= 40 || el.clientHeight < 180 || el.clientWidth < 240) continue;
        const ov = window.getComputedStyle(el).overflowY;
        if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
        const area = el.clientWidth * el.clientHeight;
        if (area > bestArea && (bestMax <= 40 || diff > bestMax)) {
          bestArea = area;
          bestTop = el.scrollTop;
          bestMax = diff;
        }
      }

      const percent = bestMax > 0 ? Math.min(100, Math.max(0, Math.round((bestTop / bestMax) * 100))) : 0;
      return { top: Math.round(bestTop), max: Math.round(bestMax), percent, scrollable: bestMax > 20 };
    });
  }

  private async captureLiveScreenshot(page: Page): Promise<string> {
    await page.screenshot({ path: this.latestScreenshotPath, fullPage: false });
    this.screenshotUpdatedAt = new Date().toISOString();
    return this.latestScreenshotPath;
  }

  private async clearSetOfMarkOverlay(page: Page): Promise<void> {
    await page
      .evaluate((overlayId) => {
        const el = document.getElementById(overlayId);
        if (el) el.remove();
      }, SOM_OVERLAY_ID)
      .catch(() => undefined);
  }

  /**
   * Detect whether the page is Canvas/WebGL-heavy or visually rich despite having near-zero ARIA semantics.
   */
  private async detectNeedsVisualFallback(page: Page, semanticInteractiveCount: number): Promise<boolean> {
    if (this.consecutiveLocateFailures >= 2) return true;
    if (semanticInteractiveCount > 2) return false;
    try {
      return await page.evaluate(() => {
        const vpArea = Math.max(1, window.innerWidth * window.innerHeight);
        const canvases = Array.from(document.querySelectorAll('canvas, svg'));
        for (const c of canvases) {
          const r = c.getBoundingClientRect();
          if (r.width >= 200 && r.height >= 150 && (r.width * r.height) / vpArea >= 0.15) {
            return true;
          }
        }
        // Check if there are visible clickable non-semantic elements (cursor: pointer)
        const divs = document.querySelectorAll<HTMLElement>('div, span, img');
        let pointerHits = 0;
        const cap = Math.min(divs.length, 300);
        for (let i = 0; i < cap; i++) {
          const el = divs[i];
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12 || r.bottom < 0 || r.top > window.innerHeight) continue;
          if (window.getComputedStyle(el).cursor === 'pointer') {
            pointerHits++;
            if (pointerHits >= 2) return true;
          }
        }
        return false;
      });
    } catch {
      return false;
    }
  }

  /**
   * Enhanced DOM + open Shadow DOM + same-origin iframe walker used as fallback if Playwright's
   * native ARIA snapshot lacks refs (e.g. older Playwright) or throws.
   */
  private async runEnhancedDomShadowScan(page: Page): Promise<{
    lines: string[];
    coords: Array<{ ref: string; x: number; y: number }>;
    bodyText: string;
  }> {
    return page.evaluate(() => {
      // Iterative Shadow DOM + Light DOM traversal (avoids named inner functions that esbuild/tsx wraps with __name)
      const clearRoots: Array<Document | ShadowRoot> = [document];
      while (clearRoots.length > 0) {
        const curRoot = clearRoots.pop()!;
        curRoot.querySelectorAll('[data-th-ref]').forEach((el) => el.removeAttribute('data-th-ref'));
        curRoot.querySelectorAll('*').forEach((el) => {
          if (el.shadowRoot) clearRoots.push(el.shadowRoot);
        });
      }

      const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'textarea', 'select', 'summary', 'option']);
      const INTERACTIVE_ROLES = new Set([
        'button',
        'link',
        'tab',
        'menuitem',
        'menuitemcheckbox',
        'menuitemradio',
        'checkbox',
        'radio',
        'switch',
        'combobox',
        'listbox',
        'option',
        'textbox',
        'searchbox',
        'slider',
        'spinbutton',
        'treeitem',
        'gridcell',
      ]);

      const collected: Array<{ el: HTMLElement; rect: DOMRect; inViewport: boolean; inShadow: boolean }> = [];
      const visited = new Set<Element>();
      const stack: Array<{ node: Document | ShadowRoot | Element; inShadow: boolean; depth: number }> = [
        { node: document, inShadow: false, depth: 0 },
      ];

      while (stack.length > 0 && collected.length < 260) {
        const current = stack.pop()!;
        if (current.depth > 16) continue;
        const children =
          current.node instanceof Document
            ? current.node.body
              ? [current.node.body]
              : []
            : Array.from(current.node.children);

        for (let i = children.length - 1; i >= 0; i--) {
          if (collected.length >= 260) break;
          const child = children[i];
          if (visited.has(child)) continue;
          visited.add(child);
          const el = child as HTMLElement;
          const tag = el.tagName?.toLowerCase() || '';
          if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;

          const role = (el.getAttribute('role') || '').toLowerCase();
          const tabIdx = el.getAttribute('tabindex');
          const contentEditable = el.getAttribute('contenteditable');
          const isInput = tag === 'input' && (el.getAttribute('type') || '').toLowerCase() !== 'hidden';
          const hasClickAttr =
            el.hasAttribute('onclick') || el.hasAttribute('aria-haspopup') || el.hasAttribute('aria-expanded');
          const isCandidate =
            (tag === 'a' && el.hasAttribute('href')) ||
            (tag !== 'input' && INTERACTIVE_TAGS.has(tag)) ||
            isInput ||
            INTERACTIVE_ROLES.has(role) ||
            contentEditable === '' ||
            contentEditable === 'true' ||
            (tabIdx !== null && tabIdx !== '-1') ||
            hasClickAttr;

          if (isCandidate) {
            const rect = el.getBoundingClientRect();
            if (rect.width >= 4 && rect.height >= 4 && rect.bottom >= -100 && rect.top <= window.innerHeight * 2.5) {
              const style = window.getComputedStyle(el);
              if (style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0) {
                const inViewport =
                  rect.bottom >= 0 &&
                  rect.top <= window.innerHeight &&
                  rect.right >= 0 &&
                  rect.left <= window.innerWidth;
                collected.push({ el, rect, inViewport, inShadow: current.inShadow });
              }
            }
          }

          stack.push({ node: el, inShadow: current.inShadow, depth: current.depth + 1 });
          if (el.shadowRoot) {
            stack.push({ node: el.shadowRoot, inShadow: true, depth: current.depth + 1 });
          }
        }
      }

      // Prioritize elements currently inside the viewport
      collected.sort((a, b) => Number(b.inViewport) - Number(a.inViewport) || a.rect.top - b.rect.top);

      const lines: string[] = [];
      const coords: Array<{ ref: string; x: number; y: number }> = [];
      let counter = 0;

      for (const item of collected) {
        if (counter >= 160) break;
        const el = item.el;
        counter += 1;
        const ref = `e${counter}`;
        el.setAttribute('data-th-ref', ref);

        const cx = Math.round(item.rect.left + item.rect.width / 2);
        const cy = Math.round(item.rect.top + item.rect.height / 2);
        coords.push({ ref, x: cx, y: cy });

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'textarea' ? 'textbox' : tag);
        const typeAttr = tag === 'input' ? el.getAttribute('type') || 'text' : '';
        const ariaLabel = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const titleAttr = el.getAttribute('title') || '';
        const href = tag === 'a' ? el.getAttribute('href') || '' : '';
        const val =
          tag === 'input' || tag === 'textarea' || tag === 'select'
            ? String((el as HTMLInputElement).value || '').slice(0, 40)
            : '';
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const name = text || ariaLabel || placeholder || titleAttr;

        const states: string[] = [];
        const expanded = el.getAttribute('aria-expanded');
        if (expanded === 'true' || expanded === 'false') states.push(`[expanded=${expanded}]`);
        const checked = el.getAttribute('aria-checked');
        if (checked === 'true' || (el as HTMLInputElement).checked) states.push('[checked]');
        if (el.getAttribute('aria-selected') === 'true' || (el as HTMLOptionElement).selected) states.push('[selected]');
        if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') states.push('[disabled]');
        if (el.getAttribute('aria-pressed') === 'true') states.push('[pressed]');
        if (item.inShadow) states.push('[shadow]');

        const kind = tag === 'input' ? `input[${typeAttr}]` : role;
        const parts: string[] = [`- ${kind}`];
        if (name) parts.push(`"${name.replace(/"/g, "'")}"`);
        if (states.length > 0) parts.push(states.join(' '));
        if (val) parts.push(`value="${val}"`);
        if (placeholder && placeholder !== name) parts.push(`placeholder="${placeholder.slice(0, 40)}"`);
        if (href && href.length < 80 && !href.startsWith('javascript:')) parts.push(`href=${href}`);
        parts.push(`[${ref}]`);

        lines.push(parts.join(' '));
      }

      const bodyText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3600);
      return { lines, coords, bodyText };
    });
  }

  /**
   * On-demand Set-of-Mark visual fallback:
   * Injects temporary numbered red bounding boxes (`m1`, `m2`, ...) onto visible clickable elements
   * (or a grid across `<canvas>` / WebGL viewports), captures a screenshot with the marks visible,
   * stores exact viewport coordinates for subsequent `click(ref: "m1")` or `click_point`, and ALWAYS
   * removes the overlay from the DOM in `finally`.
   */
  async captureSetOfMark(opts?: { saveScreenshot?: boolean }): Promise<SetOfMarkResult> {
    const page = await this.ensurePage();
    await this.clearSetOfMarkOverlay(page);

    let marks: SetOfMarkItem[] = [];
    let isCanvasGrid = false;

    try {
      const injected = await page.evaluate((overlayId) => {
        const existing = document.getElementById(overlayId);
        if (existing) existing.remove();

        const vpW = Math.max(1, window.innerWidth || 1280);
        const vpH = Math.max(1, window.innerHeight || 820);

        interface RawBox {
          x: number;
          y: number;
          left: number;
          top: number;
          width: number;
          height: number;
          tag: string;
          label: string;
        }

        const boxes: RawBox[] = [];
        const seenCenters = new Set<string>();
        const rootQueue: Array<{ root: Document | ShadowRoot; depth: number }> = [{ root: document, depth: 0 }];

        while (rootQueue.length > 0 && boxes.length < 48) {
          const cur = rootQueue.shift()!;
          if (cur.depth > 8) continue;
          const all = cur.root.querySelectorAll<HTMLElement>(
            'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="combobox"], [tabindex]:not([tabindex="-1"]), [onclick], canvas, img, svg, div, span'
          );
          const cap = Math.min(all.length, 450);
          for (let i = 0; i < cap && boxes.length < 48; i++) {
            const el = all[i];
            if (el.shadowRoot) rootQueue.push({ root: el.shadowRoot, depth: cur.depth + 1 });
            const tag = el.tagName.toLowerCase();
            const r = el.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) continue;
            if (r.right < 0 || r.left > vpW || r.bottom < 0 || r.top > vpH) continue;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;

            const isSemantic =
              tag === 'a' ||
              tag === 'button' ||
              tag === 'input' ||
              tag === 'textarea' ||
              tag === 'select' ||
              el.hasAttribute('role') ||
              el.hasAttribute('onclick') ||
              (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1');
            const isPointer = st.cursor === 'pointer' && r.width < vpW * 0.85 && r.height < vpH * 0.6;
            const isVisualWidget = (tag === 'img' || tag === 'svg') && isPointer;
            if (!isSemantic && !isPointer && !isVisualWidget) continue;

            const cx = Math.round(Math.min(vpW - 2, Math.max(2, r.left + r.width / 2)));
            const cy = Math.round(Math.min(vpH - 2, Math.max(2, r.top + r.height / 2)));
            const bucket = `${Math.round(cx / 18)}_${Math.round(cy / 18)}`;
            if (seenCenters.has(bucket)) continue;
            seenCenters.add(bucket);

            const label = (
              el.getAttribute('aria-label') ||
              el.innerText ||
              el.textContent ||
              el.getAttribute('placeholder') ||
              el.getAttribute('alt') ||
              el.getAttribute('title') ||
              ''
            )
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 48);

            boxes.push({
              x: cx,
              y: cy,
              left: Math.max(0, Math.round(r.left)),
              top: Math.max(0, Math.round(r.top)),
              width: Math.round(Math.min(r.width, vpW - Math.max(0, r.left))),
              height: Math.round(Math.min(r.height, vpH - Math.max(0, r.top))),
              tag,
              label,
            });
          }
        }

        let canvasGrid = false;
        // If Canvas/WebGL or non-semantic page yielded <= 2 interactive boxes, overlay a 4x3 visual coordinate grid!
        if (boxes.length <= 2) {
          canvasGrid = true;
          const canvas = document.querySelector('canvas');
          const cr = canvas ? canvas.getBoundingClientRect() : null;
          const gx = cr && cr.width >= 200 ? Math.max(0, cr.left) : 0;
          const gy = cr && cr.height >= 150 ? Math.max(0, cr.top) : 0;
          const gw = cr && cr.width >= 200 ? Math.min(cr.width, vpW - gx) : vpW;
          const gh = cr && cr.height >= 150 ? Math.min(cr.height, vpH - gy) : vpH;

          const cols = 4;
          const rows = 3;
          const cellW = gw / cols;
          const cellH = gh / rows;
          for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
              const left = Math.round(gx + col * cellW);
              const top = Math.round(gy + row * cellH);
              const width = Math.round(cellW);
              const height = Math.round(cellH);
              boxes.push({
                x: Math.round(left + width / 2),
                y: Math.round(top + height / 2),
                left,
                top,
                width,
                height,
                tag: canvas ? 'canvas-cell' : 'viewport-cell',
                label: `区域 R${row + 1}C${col + 1}`,
              });
            }
          }
        }

        // Inject temporary red Set-of-Mark overlay
        const overlay = document.createElement('div');
        overlay.id = overlayId;
        overlay.setAttribute('data-th-som-overlay', 'true');
        overlay.style.cssText =
          'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';

        const results = boxes.map((b, idx) => {
          const num = idx + 1;
          const ref = `m${num}`;

          const boxEl = document.createElement('div');
          boxEl.style.cssText = `position:fixed;left:${b.left}px;top:${b.top}px;width:${Math.max(12, b.width)}px;height:${Math.max(12, b.height)}px;border:2px solid #ef4444;background:rgba(239,68,68,0.06);box-sizing:border-box;pointer-events:none;`;

          const badge = document.createElement('span');
          badge.textContent = ref;
          badge.style.cssText =
            'position:absolute;left:-2px;top:-2px;background:#ef4444;color:#ffffff;font:700 11px/1 monospace;padding:2px 4px;border-radius:2px;box-shadow:0 1px 2px rgba(0,0,0,0.4);pointer-events:none;';
          boxEl.appendChild(badge);
          overlay.appendChild(boxEl);

          return {
            ref,
            index: num,
            x: b.x,
            y: b.y,
            xPct: Number((b.x / vpW).toFixed(4)),
            yPct: Number((b.y / vpH).toFixed(4)),
            width: b.width,
            height: b.height,
            tag: b.tag,
            label: b.label,
          };
        });

        (document.documentElement || document.body).appendChild(overlay);
        return { results, canvasGrid };
      }, SOM_OVERLAY_ID);

      marks = injected.results;
      isCanvasGrid = injected.canvasGrid;

      this.somMarks.clear();
      for (const m of marks) {
        this.somMarks.set(m.ref, m);
      }

      if (opts?.saveScreenshot !== false) {
        await this.captureLiveScreenshot(page);
      } else if (!this.screenshotUpdatedAt) {
        this.screenshotUpdatedAt = new Date().toISOString();
      }
    } finally {
      // ALWAYS strip temporary red overlay from DOM after capture
      await this.clearSetOfMarkOverlay(page);
    }

    const lines = marks.map(
      (m) => `[${m.ref}] (${m.x},${m.y} | xPct=${m.xPct}, yPct=${m.yPct}) ${m.tag}${m.label ? ` "${m.label}"` : ''}`
    );
    const summary = [
      `Set-of-Mark 视觉红框兜底已激活（共标注 ${marks.length} 个目标${isCanvasGrid ? '，含 Canvas/视觉网格' : ''}，临时红框截屏后已自动清理）：`,
      `可直接用 browser_action(action="click", ref="m1") 或 click_point(xPct, yPct) 精确点击：`,
      ...lines,
    ].join('\n');

    return {
      marks,
      isCanvasGrid,
      screenshotPath: this.latestScreenshotPath,
      screenshotUpdatedAt: this.screenshotUpdatedAt || new Date().toISOString(),
      summary,
    };
  }

  /**
   * Capture compact semantic ARIA accessibility tree snapshot (`[e1]`/`[e2]`...) with live states
   * (expanded/checked/selected/disabled), falling back to enhanced DOM+Shadow DOM scanning or
   * on-demand Set-of-Mark visual boxes on Canvas/non-semantic pages or consecutive locate failures.
   */
  async snapshotPage(opts?: { saveScreenshot?: boolean; setOfMark?: boolean }): Promise<string> {
    const page = await this.ensurePage();
    await this.clearSetOfMarkOverlay(page);
    const title = await page.title().catch(() => '');
    const url = page.url();

    this.ariaRefs.clear();
    this.ariaRefHints.clear();
    this.domFallbackCoords.clear();

    let treeSection = '';
    let interactiveCount = 0;
    let bodyTextExcerpt = '';

    // 1. Primary: Playwright native ARIA Accessibility Tree (`locator('body').ariaSnapshot({ mode: 'ai' })`)
    let ariaSucceeded = false;
    try {
      const bodyLoc = page.locator('body');
      let ariaYaml = '';
      try {
        ariaYaml = await bodyLoc.ariaSnapshot({ mode: 'ai', timeout: 8_000 });
      } catch {
        // Older Playwright without `mode: 'ai'` option
        ariaYaml = await bodyLoc.ariaSnapshot({ timeout: 8_000 });
      }
      if (ariaYaml && ariaYaml.trim()) {
        const parsed = parseAriaSnapshotMetadata(ariaYaml);
        if (parsed.refs.size > 0) {
          this.ariaRefs = parsed.refs;
          this.ariaRefHints = parsed.hints;
          interactiveCount = parsed.interactiveCount;
          treeSection = parsed.compactTree;
          this.lastSnapshotMode = 'aria';
          ariaSucceeded = true;
        } else if (ariaYaml.trim().length > 0) {
          // Plain ARIA snapshot without native refs: pair with Shadow DOM ref tagger so refs still work!
          const domRes = await this.runEnhancedDomShadowScan(page);
          for (const c of domRes.coords) {
            this.domFallbackCoords.set(c.ref, { x: c.x, y: c.y });
          }
          interactiveCount = domRes.lines.length;
          treeSection =
            domRes.lines.length > 0
              ? domRes.lines.join('\n')
              : ariaYaml.split(/\r?\n/).slice(0, 120).join('\n').slice(0, 5000);
          bodyTextExcerpt = domRes.bodyText;
          this.lastSnapshotMode = 'dom_shadow';
          ariaSucceeded = true;
        }
      }
    } catch {
      ariaSucceeded = false;
    }

    // 2. Fallback: Enhanced DOM + Shadow DOM traversal
    if (!ariaSucceeded) {
      const domRes = await this.runEnhancedDomShadowScan(page).catch(() => ({
        lines: [] as string[],
        coords: [] as Array<{ ref: string; x: number; y: number }>,
        bodyText: '',
      }));
      for (const c of domRes.coords) {
        this.domFallbackCoords.set(c.ref, { x: c.x, y: c.y });
      }
      interactiveCount = domRes.lines.length;
      treeSection = domRes.lines.join('\n');
      bodyTextExcerpt = domRes.bodyText;
      this.lastSnapshotMode = 'dom_shadow';
    }

    if (!bodyTextExcerpt) {
      bodyTextExcerpt = await page
        .evaluate(() => (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2600))
        .catch(() => '');
    }

    // 3. On-demand Set-of-Mark visual fallback for Canvas / non-semantic pages / repeated locate failures
    const wantSom = Boolean(opts?.setOfMark) || (await this.detectNeedsVisualFallback(page, interactiveCount));
    let somSummary = '';
    if (wantSom) {
      const som = await this.captureSetOfMark({ saveScreenshot: opts?.saveScreenshot !== false });
      this.lastSnapshotMode = 'som';
      somSummary = som.summary;
    } else if (opts?.saveScreenshot !== false) {
      await this.captureLiveScreenshot(page).catch(() => undefined);
    }

    const scroll = await this.readScrollMetrics(page).catch(() => undefined);
    const pages = this.getOpenPages();
    const activeIdx = Math.max(0, pages.indexOf(page));
    const tabNote = `（共 ${pages.length} 个标签页，当前第 ${activeIdx + 1} 个）`;
    const scrollNote = scroll
      ? `滚动位置: ${scroll.percent}% (${scroll.top}/${scroll.max}px${scroll.scrollable ? '，可继续滚动' : '，已达边界'})`
      : '';

    const parts = [
      `页面标题: ${title || '(无标题)'}${tabNote}`,
      `当前 URL: ${url}`,
      `浏览器模式: ${this.isHeadless ? '后台无头模式' : '可见桌面窗口模式'} | 快照引擎: ${
        this.lastSnapshotMode === 'aria'
          ? 'Playwright 原生 ARIA 无障碍树'
          : this.lastSnapshotMode === 'som'
            ? 'Set-of-Mark 视觉红框兜底'
            : '增强 DOM + Shadow DOM 遍历'
      }`,
      scrollNote,
      this.screenshotUpdatedAt ? `截图时间: ${this.screenshotUpdatedAt}` : '',
      treeSection
        ? `语义无障碍树与可交互元素（可直接传入 ref 如 "e1" 执行 click/type/fill/press/hover）：\n${treeSection}`
        : '语义无障碍树：未检测到语义交互节点',
      somSummary ? `\n${somSummary}` : '',
      bodyTextExcerpt ? `--- 页面可见文本节选 ---\n${bodyTextExcerpt}` : '',
    ].filter(Boolean);

    return parts.join('\n');
  }

  private cleanRef(ref?: string): string {
    return String(ref || '')
      .trim()
      .replace(/^@/, '')
      .replace(/^\[(?:ref=)?/, '')
      .replace(/\]$/, '');
  }

  private resolveLocator(page: Page, ref?: string, selector?: string): {
    locator?: Locator;
    somMark?: SetOfMarkItem;
    fallbackCoord?: { x: number; y: number };
    hint?: AriaRefHint;
    cleanRef?: string;
  } {
    const clean = this.cleanRef(ref);
    if (clean) {
      const som = this.somMarks.get(clean);
      if (som) {
        return { somMark: som, cleanRef: clean };
      }
      if (this.ariaRefs.has(clean) && typeof (page as unknown as { getByRef?: (r: string) => Locator }).getByRef === 'function') {
        return {
          locator: (page as unknown as { getByRef: (r: string) => Locator }).getByRef(clean),
          hint: this.ariaRefHints.get(clean),
          fallbackCoord: this.domFallbackCoords.get(clean),
          cleanRef: clean,
        };
      }
      return {
        locator: page.locator(`[data-th-ref="${clean}"]`).first(),
        hint: this.ariaRefHints.get(clean),
        fallbackCoord: this.domFallbackCoords.get(clean),
        cleanRef: clean,
      };
    }
    if (selector && selector.trim()) {
      return { locator: page.locator(selector.trim()).first() };
    }
    throw new Error('需要提供元素编号 ref（如 "e1" / "m1"）或 CSS selector');
  }

  private async runWithLocateFallback(
    page: Page,
    target: ReturnType<BrowserControllerService['resolveLocator']>,
    primaryFn: (loc: Locator) => Promise<void>,
    coordFallbackFn?: (x: number, y: number) => Promise<void>
  ): Promise<void> {
    if (target.somMark && coordFallbackFn) {
      await coordFallbackFn(target.somMark.x, target.somMark.y);
      this.consecutiveLocateFailures = 0;
      return;
    }

    let lastErr: unknown;
    if (target.locator) {
      try {
        await primaryFn(target.locator);
        this.consecutiveLocateFailures = 0;
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    // Fallback 1: ARIA role + accessible name locator from parsed ARIA hint
    if (target.hint?.role && target.hint.name && INTERACTIVE_ARIA_ROLES.has(target.hint.role)) {
      try {
        const byRole = page.getByRole(target.hint.role as any, { name: target.hint.name }).first();
        await primaryFn(byRole);
        this.consecutiveLocateFailures = 0;
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    // Fallback 2: data-th-ref if ARIA ref stale
    if (target.cleanRef) {
      try {
        const domLoc = page.locator(`[data-th-ref="${target.cleanRef}"]`).first();
        if ((await domLoc.count()) > 0) {
          await primaryFn(domLoc);
          this.consecutiveLocateFailures = 0;
          return;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    // Fallback 3: stored bounding box center coordinates
    if (target.fallbackCoord && coordFallbackFn) {
      try {
        await coordFallbackFn(target.fallbackCoord.x, target.fallbackCoord.y);
        this.consecutiveLocateFailures = 0;
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    this.consecutiveLocateFailures += 1;
    if (this.consecutiveLocateFailures >= 2) {
      const som = await this.captureSetOfMark({ saveScreenshot: true }).catch(() => null);
      const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr || '定位目标元素失败');
      if (som) {
        throw new Error(`${errMsg}\n\n[已自动触发 Set-of-Mark 视觉兜底]\n${som.summary}`);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || '定位目标元素失败'));
  }

  /**
   * Perform a browser action and return BOTH the formatted text output AND accurate structured status
   * (`url`, `title`, `tabs`, `scroll`, `screenshotUpdatedAt`, plus `somMarks` when visual fallback ran).
   */
  async performActionDetailed(input: BrowserActionInput): Promise<BrowserActionDetailedResult> {
    const output = await this.performAction(input);
    const status = await this.getStatus();
    return {
      output,
      status,
      ...(this.somMarks.size > 0 ? { somMarks: this.getSomMarks() } : {}),
    };
  }

  async performAction(input: BrowserActionInput): Promise<string> {
    const act = input.action;

    if (act === 'close') {
      await this.close();
      return '✅ 已关闭内置持久化浏览器（登录态和 Cookie 已安全保存在本地配置目录中）。';
    }

    if (act === 'open') {
      if (!input.url || !input.url.trim()) {
        return '请提供要打开的网址 url。';
      }
      if (input.headed !== undefined) {
        await this.launch({ headless: !input.headed, url: input.url });
      } else {
        await this.launch({ headless: this.isHeadless, url: input.url });
      }
      return this.snapshotPage({ saveScreenshot: true, setOfMark: Boolean(input.setOfMark || input.visualFallback) });
    }

    if (act === 'new_tab') {
      if (!this.context) await this.launch({ headless: this.isHeadless });
      const newPage = await this.context!.newPage();
      this.activePage = newPage;
      this.consecutiveLocateFailures = 0;
      if (input.url && input.url.trim()) {
        const targetUrl = /^(?:https?|file|data|about):/i.test(input.url.trim())
          ? input.url.trim()
          : `https://${input.url.trim()}`;
        await newPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await newPage.waitForTimeout(600);
      }
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'switch_tab') {
      const pages = this.getOpenPages();
      const idx = Number(input.tabIndex ?? 0);
      if (!Number.isInteger(idx) || !pages[idx]) {
        return `标签页 #${idx} 不存在（当前共有 ${pages.length} 个标签页）。`;
      }
      this.activePage = pages[idx];
      this.consecutiveLocateFailures = 0;
      await this.activePage.bringToFront().catch(() => undefined);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'close_tab') {
      const pages = this.getOpenPages();
      if (pages.length === 0) {
        this.activePage = null;
        return '当前没有打开的标签页。';
      }
      const targetIdx =
        input.tabIndex !== undefined
          ? Number(input.tabIndex)
          : Math.max(0, pages.indexOf(this.activePage || pages[pages.length - 1]));
      const target = Number.isInteger(targetIdx) ? pages[targetIdx] : undefined;
      if (!target) {
        return `标签页 #${targetIdx} 不存在（当前共有 ${pages.length} 个标签页）。`;
      }
      const closingActive = target === this.activePage;
      if (!target.isClosed()) {
        await target.close().catch(() => undefined);
      }
      const left = this.getOpenPages();
      if (left.length === 0) {
        this.activePage = null;
        this.resetPageState();
        return '✅ 已关闭最后一个标签页（剩余 0 个标签页）。';
      }
      if (closingActive || !this.activePage || this.activePage.isClosed() || !left.includes(this.activePage)) {
        this.activePage = left[Math.min(targetIdx, left.length - 1)];
      }
      this.consecutiveLocateFailures = 0;
      await this.activePage.bringToFront().catch(() => undefined);
      await this.captureLiveScreenshot(this.activePage).catch(() => undefined);
      const activeTitle = await this.activePage.title().catch(() => '');
      return `✅ 已关闭标签页（剩余 ${left.length} 个标签页，当前切换至「${activeTitle || this.activePage.url()}」）。`;
    }

    const page = await this.ensurePage();
    await this.clearSetOfMarkOverlay(page);

    if (act === 'som_snapshot') {
      return this.snapshotPage({ saveScreenshot: true, setOfMark: true });
    }

    if (act === 'snapshot') {
      return this.snapshotPage({
        saveScreenshot: true,
        setOfMark: Boolean(input.setOfMark || input.visualFallback),
      });
    }

    if (act === 'screenshot') {
      const outPath = await this.captureLiveScreenshot(page);
      return `✅ 已更新实时浏览器画面截图（路径：${outPath}，时间：${this.screenshotUpdatedAt}）。`;
    }

    if (act === 'back') {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      this.consecutiveLocateFailures = 0;
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'forward') {
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      this.consecutiveLocateFailures = 0;
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => undefined);
      await page.waitForTimeout(600);
      this.consecutiveLocateFailures = 0;
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'scroll') {
      const dir = input.direction || 'down';
      const dist = Math.min(2800, Math.max(120, Number(input.amount || 650)));
      const dx = dir === 'left' ? -dist : dir === 'right' ? dist : 0;
      const dy = dir === 'up' ? -dist : dir === 'down' ? dist : 0;
      const before = await this.readScrollMetrics(page).catch(() => ({ top: 0, max: 0, percent: 0, scrollable: false }));

      // 1. Native mouse wheel at target point (works on window, nested SPA containers, and iframes)
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 820 }));
      const cx = Math.round(vp.w * normalizePercentCoord(input.xPct, 0.5));
      const cy = Math.round(vp.h * normalizePercentCoord(input.yPct, 0.5));
      await page.mouse.move(cx, cy).catch(() => undefined);
      await page.mouse.wheel(dx, dy).catch(() => undefined);
      await page.waitForTimeout(160);

      // 2. Fallback: direct container / document scroll if wheel was swallowed
      const afterWheel = await this.readScrollMetrics(page).catch(() => before);
      if ((dy !== 0 && Math.abs(afterWheel.top - before.top) < 8) || dx !== 0) {
        await page.evaluate(
          ({ deltaX, deltaY, x, y }) => {
            let el = document.elementFromPoint(x, y) as HTMLElement | null;
            let scrolledNested = false;
            while (el && el !== document.body && el !== document.documentElement) {
              const st = window.getComputedStyle(el);
              const canY =
                deltaY !== 0 &&
                (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') &&
                el.scrollHeight > el.clientHeight + 20;
              const canX =
                deltaX !== 0 &&
                (st.overflowX === 'auto' || st.overflowX === 'scroll' || st.overflowX === 'overlay') &&
                el.scrollWidth > el.clientWidth + 20;
              if (canY || canX) {
                const prevTop = el.scrollTop;
                const prevLeft = el.scrollLeft;
                el.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
                if (Math.abs(el.scrollTop - prevTop) > 2 || Math.abs(el.scrollLeft - prevLeft) > 2) {
                  scrolledNested = true;
                  break;
                }
              }
              el = el.parentElement;
            }
            if (!scrolledNested && deltaY !== 0) {
              let best: HTMLElement | null = null;
              let bestArea = 0;
              const nodes = document.querySelectorAll<HTMLElement>('main, [role="main"], section, div');
              const lim = Math.min(nodes.length, 400);
              for (let i = 0; i < lim; i++) {
                const n = nodes[i];
                if (n.scrollHeight <= n.clientHeight + 40 || n.clientHeight < 180 || n.clientWidth < 240) continue;
                const ov = window.getComputedStyle(n).overflowY;
                if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
                const area = n.clientWidth * n.clientHeight;
                if (area > bestArea) {
                  bestArea = area;
                  best = n;
                }
              }
              if (best) {
                const prev = best.scrollTop;
                best.scrollBy({ top: deltaY, behavior: 'instant' });
                if (Math.abs(best.scrollTop - prev) > 2) scrolledNested = true;
              }
            }
            if (!scrolledNested) {
              const root = document.scrollingElement || document.documentElement || document.body;
              if (root) {
                root.scrollTop += deltaY;
                root.scrollLeft += deltaX;
              }
              window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
            }
          },
          { deltaX: dx, deltaY: dy, x: cx, y: cy }
        );
        await page.waitForTimeout(180);
      }

      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'click_point') {
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 820 }));
      const cx =
        input.x !== undefined && !Number.isNaN(Number(input.x))
          ? Math.round(Math.min(vp.w - 1, Math.max(1, Number(input.x))))
          : Math.round(vp.w * normalizePercentCoord(input.xPct, 0.5));
      const cy =
        input.y !== undefined && !Number.isNaN(Number(input.y))
          ? Math.round(Math.min(vp.h - 1, Math.max(1, Number(input.y))))
          : Math.round(vp.h * normalizePercentCoord(input.yPct, 0.5));
      await page.mouse.click(cx, cy);
      this.consecutiveLocateFailures = 0;
      await page.waitForTimeout(700);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'wait') {
      const ms = Math.min(10_000, Math.max(200, Number(input.ms || 1500)));
      await page.waitForTimeout(ms);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'click') {
      const target = this.resolveLocator(page, input.ref, input.selector);
      await this.runWithLocateFallback(
        page,
        target,
        async (loc) => {
          await loc.click({ timeout: 10_000 });
        },
        async (x, y) => {
          await page.mouse.click(x, y);
        }
      );
      await page.waitForTimeout(700);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'hover') {
      const target = this.resolveLocator(page, input.ref, input.selector);
      await this.runWithLocateFallback(
        page,
        target,
        async (loc) => {
          await loc.hover({ timeout: 8_000 });
        },
        async (x, y) => {
          await page.mouse.move(x, y);
        }
      );
      await page.waitForTimeout(350);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'type' || act === 'fill') {
      const value = String(input.text ?? '');
      const hasTarget = Boolean((input.ref && input.ref.trim()) || (input.selector && input.selector.trim()));
      const selectAllKey = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';

      if (!hasTarget) {
        // Direct typing into currently focused element
        await page.keyboard.insertText(value);
        this.consecutiveLocateFailures = 0;
      } else {
        const target = this.resolveLocator(page, input.ref, input.selector);
        await this.runWithLocateFallback(
          page,
          target,
          async (loc) => {
            try {
              await loc.fill(value, { timeout: 10_000 });
            } catch {
              // Fallback for custom ARIA comboboxes, contenteditable, or non-standard widgets
              await loc.click({ timeout: 8_000 });
              if (act === 'fill') {
                await page.keyboard.press(selectAllKey).catch(() => undefined);
                await page.keyboard.press('Backspace').catch(() => undefined);
              }
              await page.keyboard.insertText(value);
            }
          },
          async (x, y) => {
            await page.mouse.click(x, y);
            await page.waitForTimeout(120);
            if (act === 'fill') {
              await page.keyboard.press(selectAllKey).catch(() => undefined);
              await page.keyboard.press('Backspace').catch(() => undefined);
            }
            await page.keyboard.insertText(value);
          }
        );
      }

      if (input.pressEnter) {
        await page.keyboard.press('Enter');
        await page.waitForTimeout(800);
      } else {
        await page.waitForTimeout(300);
      }
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'select') {
      const target = this.resolveLocator(page, input.ref, input.selector);
      const val = String(input.text ?? '');
      await this.runWithLocateFallback(page, target, async (loc) => {
        try {
          await loc.selectOption(val, { timeout: 8_000 });
        } catch {
          await loc.selectOption({ label: val }, { timeout: 8_000 });
        }
      });
      await page.waitForTimeout(400);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'press') {
      const key = normalizeKeyName(input.key || input.text || 'Enter');
      const hasTarget = Boolean((input.ref && input.ref.trim()) || (input.selector && input.selector.trim()));
      if (hasTarget) {
        const target = this.resolveLocator(page, input.ref, input.selector);
        await this.runWithLocateFallback(
          page,
          target,
          async (loc) => {
            await loc.press(key, { timeout: 8_000 });
          },
          async (x, y) => {
            await page.mouse.click(x, y);
            await page.waitForTimeout(100);
            await page.keyboard.press(key);
          }
        );
      } else {
        await page.keyboard.press(key);
        this.consecutiveLocateFailures = 0;
      }
      await page.waitForTimeout(500);
      return this.snapshotPage({ saveScreenshot: true });
    }

    return `不支持的浏览器动作：${act}`;
  }
}
