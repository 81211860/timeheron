import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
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
  scroll?: {
    top: number;
    max: number;
    percent: number;
    scrollable: boolean;
  };
}

export interface BrowserActionInput {
  action:
    | 'open'
    | 'snapshot'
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
  direction?: 'up' | 'down';
  amount?: number;
  xPct?: number;
  yPct?: number;
  pressEnter?: boolean;
  tabIndex?: number;
  headed?: boolean;
  ms?: number;
}

/**
 * Built-in Cross-Platform Persistent Browser Controller (macOS / Windows / Linux).
 * - Uses a dedicated persistent user-data profile (`<dataDir>/browser_profile`) so logins,
 *   cookies, and multi-tab state persist seamlessly across steps and restarts.
 * - Supports switching between Headless (silent background) and Headed (visible desktop window
 *   so the user can scan QR codes / sign in manually, then hand control back to TimeHeron).
 * - Produces compact `@e1 / @e2 / ...` interactive element snapshots so small-context models can
 *   accurately click, type, scroll, and operate complex web apps without dumping raw HTML.
 */
export class BrowserControllerService extends Service {
  private profileDir: string;
  private latestScreenshotPath: string;
  private context: BrowserContext | null = null;
  private activePage: Page | null = null;
  private isHeadless = true;
  private screenshotUpdatedAt: string | null = null;
  private detected = detectSystemBrowser();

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
      });
      this.context.on('page', (p) => {
        this.activePage = p;
      });
    }

    const page = await this.ensurePage();
    if (opts?.url && opts.url.trim()) {
      const targetUrl = /^https?:\/\//i.test(opts.url.trim()) ? opts.url.trim() : `https://${opts.url.trim()}`;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await page.waitForTimeout(700);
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
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
  }

  async getStatus(): Promise<BrowserStatusSnapshot> {
    const browser = this.getDetectedBrowser();
    const pages = this.getOpenPages();
    const active =
      this.activePage && !this.activePage.isClosed()
        ? this.activePage
        : pages.length > 0
          ? pages[pages.length - 1]
          : null;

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
    let scroll: BrowserStatusSnapshot['scroll'];
    if (active) {
      try {
        activeTitle = await active.title();
      } catch {
        activeTitle = '';
      }
      scroll = await this.readScrollMetrics(active).catch(() => undefined);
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
      hasScreenshot: fs.existsSync(this.latestScreenshotPath),
      screenshotUpdatedAt: this.screenshotUpdatedAt,
      profileDir: this.profileDir,
      scroll,
    };
  }

  private async readScrollMetrics(page: Page): Promise<{ top: number; max: number; percent: number; scrollable: boolean }> {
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

  /**
   * Capture compact `@e1/@e2/...` interactive element map + clean text excerpt.
   * Assigns `data-th-ref="eN"` onto live visible interactive elements so subsequent click/fill calls are deterministic!
   */
  async snapshotPage(opts?: { saveScreenshot?: boolean }): Promise<string> {
    const page = await this.ensurePage();
    const title = await page.title().catch(() => '');
    const url = page.url();

    const extracted = await page.evaluate(() => {
      // Clear stale refs first
      document.querySelectorAll('[data-th-ref]').forEach((el) => el.removeAttribute('data-th-ref'));

      const selectors = [
        'a[href]',
        'button',
        'input:not([type="hidden"])',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="tab"]',
        '[role="menuitem"]',
        '[contenteditable="true"]',
      ].join(',');

      const nodes = Array.from(document.querySelectorAll<HTMLElement>(selectors));
      const items: string[] = [];
      let counter = 0;

      for (const el of nodes) {
        if (counter >= 75) break;
        const rect = el.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        if (rect.bottom < 0 || rect.top > window.innerHeight * 2.5) continue;
        const style = window.getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;

        counter += 1;
        const ref = `e${counter}`;
        el.setAttribute('data-th-ref', ref);

        const tag = el.tagName.toLowerCase();
        const typeAttr = el.getAttribute('type') || '';
        const role = el.getAttribute('role') || '';
        const aria = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const href = tag === 'a' ? el.getAttribute('href') || '' : '';
        const val =
          tag === 'input' || tag === 'textarea' || tag === 'select'
            ? String((el as HTMLInputElement).value || '').slice(0, 40)
            : '';
        const labelText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);

        const kind =
          tag === 'input'
            ? `input[${typeAttr || 'text'}]`
            : role
              ? `${tag}[role=${role}]`
              : tag;
        const descParts: string[] = [];
        if (labelText) descParts.push(`"${labelText}"`);
        else if (aria) descParts.push(`aria="${aria.slice(0, 50)}"`);
        if (placeholder) descParts.push(`placeholder="${placeholder.slice(0, 40)}"`);
        if (val) descParts.push(`value="${val}"`);
        if (href && href.length < 80 && !href.startsWith('javascript:')) descParts.push(`href=${href}`);

        items.push(`[${ref}] ${kind} ${descParts.join(' ')}`.trim());
      }

      const bodyText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4200);
      return { items, bodyText };
    });

    if (opts?.saveScreenshot !== false) {
      await this.captureLiveScreenshot(page).catch(() => undefined);
    }

    const pages = this.getOpenPages();
    const tabNote = pages.length > 1 ? `（共 ${pages.length} 个标签页，当前第 ${pages.indexOf(page) + 1} 个）` : '';

    return [
      `页面标题: ${title || '(无标题)'}${tabNote}`,
      `当前 URL: ${url}`,
      `浏览器模式: ${this.isHeadless ? '后台无头模式' : '可见桌面窗口模式'}`,
      extracted.items.length > 0
        ? `可交互元素快照（可用 browser_action 传入 ref 如 "e1" 直接点击/输入）：\n${extracted.items.join('\n')}`
        : '可交互元素快照：未检测到可见按钮/输入框',
      `--- 页面可见文本节选 ---\n${extracted.bodyText || '(页面暂无文本)'}`,
    ].join('\n');
  }

  private resolveTargetSelector(ref?: string, selector?: string): string {
    if (ref && ref.trim()) {
      const cleanRef = ref.trim().replace(/^@/, '');
      return `[data-th-ref="${cleanRef}"]`;
    }
    if (selector && selector.trim()) {
      return selector.trim();
    }
    throw new Error('需要提供元素编号 ref（如 "e1"）或 CSS selector');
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
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'new_tab') {
      if (!this.context) await this.launch({ headless: this.isHeadless });
      const newPage = await this.context!.newPage();
      this.activePage = newPage;
      if (input.url && input.url.trim()) {
        const targetUrl = /^https?:\/\//i.test(input.url.trim()) ? input.url.trim() : `https://${input.url.trim()}`;
        await newPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await newPage.waitForTimeout(600);
      }
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'switch_tab') {
      const pages = this.getOpenPages();
      const idx = Number(input.tabIndex ?? 0);
      if (!pages[idx]) {
        return `标签页 #${idx} 不存在（当前共有 ${pages.length} 个标签页）。`;
      }
      this.activePage = pages[idx];
      await this.activePage.bringToFront().catch(() => undefined);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'close_tab') {
      const pages = this.getOpenPages();
      const target = input.tabIndex !== undefined ? pages[input.tabIndex] : this.activePage;
      if (target && !target.isClosed()) {
        await target.close().catch(() => undefined);
      }
      const left = this.getOpenPages();
      this.activePage = left.length > 0 ? left[left.length - 1] : null;
      return `✅ 已关闭标签页（剩余 ${left.length} 个标签页）。`;
    }

    const page = await this.ensurePage();

    if (act === 'snapshot') {
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'screenshot') {
      const outPath = await this.captureLiveScreenshot(page);
      return `✅ 已更新实时浏览器画面截图（路径：${outPath}，可在网页顶部「浏览器」面板直接查看）。`;
    }

    if (act === 'back') {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'forward') {
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => undefined);
      await page.waitForTimeout(600);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'scroll') {
      const dy = (input.direction === 'up' ? -1 : 1) * Math.min(2800, Math.max(120, Number(input.amount || 650)));
      const before = await this.readScrollMetrics(page).catch(() => ({ top: 0, max: 0, percent: 0, scrollable: false }));

      // 1. Native mouse wheel at target point (works on window, nested SPA containers, and iframes!)
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 820 }));
      const cx = Math.round(vp.w * Math.min(0.95, Math.max(0.05, Number(input.xPct ?? 0.5))));
      const cy = Math.round(vp.h * Math.min(0.95, Math.max(0.05, Number(input.yPct ?? 0.5))));
      await page.mouse.move(cx, cy).catch(() => undefined);
      await page.mouse.wheel(0, dy).catch(() => undefined);
      await page.waitForTimeout(160);

      // 2. Fallback: if wheel was swallowed or hovered non-scrolling area, scroll document + largest nested container directly
      const afterWheel = await this.readScrollMetrics(page).catch(() => before);
      if (Math.abs(afterWheel.top - before.top) < 8) {
        await page.evaluate(
          ({ delta, x, y }) => {
            // Walk up from element at (x, y) to find nearest scrollable container first
            let el = document.elementFromPoint(x, y) as HTMLElement | null;
            let scrolledNested = false;
            while (el && el !== document.body && el !== document.documentElement) {
              const ov = window.getComputedStyle(el).overflowY;
              if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && el.scrollHeight > el.clientHeight + 20) {
                const prev = el.scrollTop;
                el.scrollBy({ top: delta, behavior: 'instant' });
                if (Math.abs(el.scrollTop - prev) > 2) {
                  scrolledNested = true;
                  break;
                }
              }
              el = el.parentElement;
            }
            if (!scrolledNested) {
              // Try largest scrollable container in viewport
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
                best.scrollBy({ top: delta, behavior: 'instant' });
                if (Math.abs(best.scrollTop - prev) > 2) scrolledNested = true;
              }
            }
            if (!scrolledNested) {
              const root = document.scrollingElement || document.documentElement || document.body;
              if (root) root.scrollTop += delta;
              window.scrollBy({ top: delta, behavior: 'instant' });
            }
          },
          { delta: dy, x: cx, y: cy }
        );
        await page.waitForTimeout(180);
      }

      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'click_point') {
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 820 }));
      const cx = Math.round(vp.w * Math.min(0.99, Math.max(0.01, Number(input.xPct ?? 0.5))));
      const cy = Math.round(vp.h * Math.min(0.99, Math.max(0.01, Number(input.yPct ?? 0.5))));
      await page.mouse.click(cx, cy);
      await page.waitForTimeout(700);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'wait') {
      const ms = Math.min(10_000, Math.max(200, Number(input.ms || 1500)));
      await page.waitForTimeout(ms);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'click') {
      const sel = this.resolveTargetSelector(input.ref, input.selector);
      await page.locator(sel).first().click({ timeout: 10_000 });
      await page.waitForTimeout(800);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'hover') {
      const sel = this.resolveTargetSelector(input.ref, input.selector);
      await page.locator(sel).first().hover({ timeout: 8_000 });
      await page.waitForTimeout(350);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'type' || act === 'fill') {
      const sel = this.resolveTargetSelector(input.ref, input.selector);
      const loc = page.locator(sel).first();
      await loc.fill(String(input.text ?? ''), { timeout: 10_000 });
      if (input.pressEnter) {
        await loc.press('Enter');
        await page.waitForTimeout(900);
      } else {
        await page.waitForTimeout(300);
      }
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'select') {
      const sel = this.resolveTargetSelector(input.ref, input.selector);
      await page.locator(sel).first().selectOption(String(input.text ?? ''), { timeout: 8_000 });
      await page.waitForTimeout(400);
      return this.snapshotPage({ saveScreenshot: true });
    }

    if (act === 'press') {
      const key = input.key || input.text || 'Enter';
      if (input.ref || input.selector) {
        const sel = this.resolveTargetSelector(input.ref, input.selector);
        await page.locator(sel).first().press(key, { timeout: 8_000 });
      } else {
        await page.keyboard.press(key);
      }
      await page.waitForTimeout(600);
      return this.snapshotPage({ saveScreenshot: true });
    }

    return `不支持的浏览器动作：${act}`;
  }
}
