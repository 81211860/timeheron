import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import * as cheerio from 'cheerio';
import type { WatcherRule } from '../types.js';
import { expandUserHomePath } from '../utils/platform.js';
import { shortId } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    watchers: WatchersService;
  }
}

export interface WatchersConfig {
  dataDir?: string;
}

export interface BuiltinSkillRecipe {
  id: string;
  command: string;
  title: string;
  category: string;
  description: string;
  promptTemplate: string;
  placeholder?: string;
  suggestedKind: 'chat' | 'task' | 'watcher' | 'schedule';
}

export interface WatcherCheckResult {
  ok: boolean;
  changed: boolean;
  baselineInitialized?: boolean;
  hash?: string;
  diffSummary?: string;
  reply?: string;
  error?: string;
}

interface FolderFileEntry {
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

interface WatcherSnapshotData {
  kind: 'folder' | 'webpage';
  hash: string;
  updatedAt: string;
  files?: Record<string, { absPath: string; size: number; mtimeMs: number }>;
  text?: string;
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.Trash',
  '__pycache__',
  '.venv',
  'dist',
  'build',
]);

const BUILTIN_RECIPES: readonly BuiltinSkillRecipe[] = [
  {
    id: 'briefing',
    command: '/briefing',
    title: '每日简报',
    category: '信息情报',
    description: '围绕你关注的主题与最新动态，速查并生成一页高密度每日简报',
    promptTemplate:
      '请结合我平时关注的主题与今天最新动态，联网检索重点资讯（过滤营销水文），整理一份结构清晰、带一手来源链接的今日简报。',
    placeholder: '可补充今天特别想看的行业/关键词',
    suggestedKind: 'task',
  },
  {
    id: 'invoice',
    command: '/invoice',
    title: '发票/账单归档',
    category: '文件整理',
    description: '扫描指定目录中的发票 PDF / 账单文件，提取日期、商户、金额并输出 CSV 报销台账',
    promptTemplate:
      '请扫描我指定目录中的发票与账单文件（PDF/图片/CSV），逐条提取开票日期、商户/项目、含税金额与文件名，汇总生成一份清晰可核对的 CSV 报销台账构件。目标目录：',
    placeholder: '例如 ~/Downloads/invoices',
    suggestedKind: 'task',
  },
  {
    id: 'watch-page',
    command: '/watch-page',
    title: '盯盘网页变化',
    category: '监控盯盘',
    description: '对价格页、公告栏、招投标或更新日志建立 0-Token 内容哨兵，仅在真实变化时推送提醒',
    promptTemplate:
      '请帮我盯住下面这个网页的内容变化，先读取当前页面关键信息作为基线，并说明建议按什么频率设置 0-Token 网页哨兵（变化后自动总结并推送到手机）。网址与关注点：',
    placeholder: '粘贴目标网址与关注的字段/价格',
    suggestedKind: 'watcher',
  },
  {
    id: 'clean-desktop',
    command: '/clean-desktop',
    title: '桌面文件分类',
    category: '文件整理',
    description: '先安全预览桌面文件分布，给出按类型/项目归档的清理方案，经你确认后执行并支持回滚',
    promptTemplate:
      '请先只读查看我的桌面（~/Desktop）当前文件分布，按文档、图片、压缩包/安装包、临时截图与项目文件给出清晰的分类整理建议方案；等我确认后再执行移动归档，不要删除任何文件。',
    placeholder: '可指定其他待整理目录（默认 ~/Desktop）',
    suggestedKind: 'chat',
  },
  {
    id: 'weekly-report',
    command: '/weekly-report',
    title: '周报汇总',
    category: '工作复盘',
    description: '汇总本周记忆、项目进展与已完成后台任务，生成「成果 / 进展 / 风险 / 下周计划」周报',
    promptTemplate:
      '请结合我本周的对话记忆、项目卷与已完成任务记录，整理一份干练的本周工作周报（包含：本周核心成果、进行中进展、待跟进风险、下周重点计划），可直接复制发送。',
    placeholder: '可补充本周线下完成的重点事项',
    suggestedKind: 'task',
  },
  {
    id: 'research',
    command: '/research',
    title: '深度竞品调研',
    category: '深度调研',
    description: '启动后台专职调研引擎，多源检索一手资料/论文/产品特性，交付带引用链接的 Markdown 对比报告',
    promptTemplate:
      '请启动后台深度调研：围绕以下主题搜集权威一手资料、最新动态与核心数据，形成结构化对比分析，并交付一份带真实出处链接的 Markdown 调研报告构件。调研主题：',
    placeholder: '输入产品名、赛道或技术方向',
    suggestedKind: 'task',
  },
];

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function globPatternToRegexes(pattern?: string): RegExp[] {
  const raw = String(pattern || '*').trim();
  if (!raw || raw === '*') return [/^.+$/];
  const parts = raw
    .split(/[,;]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [/^.+$/];

  return parts.map((glob) => {
    const escaped = glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
  });
}

function matchesAnyPattern(filename: string, regexes: RegExp[]): boolean {
  return regexes.some((re) => re.test(filename));
}

function scanFolderManifest(rootDir: string, pattern?: string, maxDepth = 2, maxFiles = 500): FolderFileEntry[] {
  const regexes = globPatternToRegexes(pattern);
  const results: FolderFileEntry[] = [];

  const walk = (dir: string, depth: number) => {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // Gracefully skip unreadable/permission-denied directories (EACCES/EPERM)
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const name = entry.name;
      if (!name || name.startsWith('.') || IGNORED_DIRS.has(name)) continue;
      if (/\.(tmp|crdownload|part|swp)$/i.test(name)) continue;

      const absPath = path.join(dir, name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(absPath, depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!matchesAnyPattern(name, regexes)) continue;

      try {
        const stat = fs.statSync(absPath);
        results.push({
          relPath: path.relative(rootDir, absPath).split(path.sep).join('/'),
          absPath,
          size: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
        });
      } catch {
        // File vanished or unreadable during scan
      }
    }
  };

  walk(rootDir, 0);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function computeLineDiffSummary(prevText: string, nextText: string, maxChars = 2400): string {
  const prevLines = prevText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const nextLines = nextText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);

  const added: string[] = [];
  const removed: string[] = [];

  for (const line of nextLines) {
    if (!prevSet.has(line)) added.push(line);
  }
  for (const line of prevLines) {
    if (!nextSet.has(line)) removed.push(line);
  }

  const parts: string[] = [];
  if (added.length > 0) {
    parts.push(
      `【新增内容 (${added.length} 行)】\n${added
        .slice(0, 30)
        .map((l) => `+ ${l.slice(0, 220)}`)
        .join('\n')}`
    );
  }
  if (removed.length > 0) {
    parts.push(
      `【移除/变更前内容 (${removed.length} 行)】\n${removed
        .slice(0, 20)
        .map((l) => `- ${l.slice(0, 220)}`)
        .join('\n')}`
    );
  }
  if (parts.length === 0) {
    return `页面文本顺序或局部排版发生变化（原长度 ${prevText.length} 字 → 现长度 ${nextText.length} 字）。`;
  }
  const combined = parts.join('\n\n');
  return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n...(变更摘要过长已截断)` : combined;
}

function normalizeHtmlToText(html: string): string {
  const $ = cheerio.load(html);
  $('script, style, nav, footer, noscript, svg, iframe').remove();
  const title = $('title').text().trim();
  // Insert newlines at block boundaries so line-level diff is readable
  $('p, div, li, tr, h1, h2, h3, h4, h5, h6, br, section, article').each((_, el) => {
    $(el).append('\n');
  });
  const bodyLines = ($('body').text() || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  const header = title ? `标题: ${title}\n` : '';
  return `${header}${bodyLines.join('\n')}`.trim();
}

/**
 * FEAT-6: 0-Token Event-Driven Watchers (Folder & Webpage) + Built-in `/skill` Recipes.
 * - Persists rules in `config.watchers`.
 * - Computes deterministic SHA-256 content/file fingerprints BEFORE waking any LLM -> 0 Token when unchanged!
 * - Cleans up all timers & fs.FSWatcher handles automatically via Cordis `ctx.effect`.
 */
export class WatchersService extends Service {
  static inject = ['llm', 'orchestrator', 'tools'];

  private snapshotsDir: string;
  private intervals = new Map<string, NodeJS.Timeout>();
  private fsWatchers = new Map<string, fs.FSWatcher>();
  private fsDebounceTimers = new Map<string, NodeJS.Timeout>();
  private runningIds = new Set<string>();
  private disposed = false;
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();

  constructor(ctx: Context, public pluginConfig?: WatchersConfig) {
    super(ctx, 'watchers');
    const baseDataDir =
      pluginConfig?.dataDir || (ctx.llm as any)?.pluginConfig?.dataDir || path.join(process.cwd(), 'data');
    this.snapshotsDir = path.join(baseDataDir, 'watcher_snapshots');
    fs.mkdirSync(this.snapshotsDir, { recursive: true });

    ctx.effect(() => {
      this.disposed = false;
      this.syncWatchers();
      return () => {
        this.disposed = true;
        this.stopAll();
      };
    });
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emitUpdated(): void {
    const rules = this.listRules();
    for (const fn of this.listeners) {
      try {
        fn({ type: 'watchers:updated', data: rules });
      } catch {
        // ignore listener errors
      }
    }
    try {
      (this.ctx as any).emit?.('watchers:updated', rules);
    } catch {
      // ignore Cordis event bus errors
    }
  }

  private readRulesFromConfig(): WatcherRule[] {
    const cfg = this.ctx.llm.getConfig();
    return Array.isArray(cfg.watchers) ? cfg.watchers.map((r) => ({ ...r })) : [];
  }

  private saveRulesToConfig(rules: WatcherRule[]): void {
    this.ctx.llm.updateConfig({ watchers: rules });
    this.emitUpdated();
  }

  private getSnapshotPath(ruleId: string): string {
    const safeId = ruleId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.snapshotsDir, `${safeId}.json`);
  }

  private loadSnapshot(ruleId: string): WatcherSnapshotData | null {
    const file = this.getSnapshotPath(ruleId);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as WatcherSnapshotData;
    } catch {
      return null;
    }
  }

  private saveSnapshot(ruleId: string, data: WatcherSnapshotData): void {
    try {
      fs.mkdirSync(this.snapshotsDir, { recursive: true });
      const file = this.getSnapshotPath(ruleId);
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // ignore disk errors
    }
  }

  private deleteSnapshot(ruleId: string): void {
    const file = this.getSnapshotPath(ruleId);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }

  listBuiltinRecipes(): BuiltinSkillRecipe[] {
    return BUILTIN_RECIPES.map((r) => ({ ...r }));
  }

  listRules(): WatcherRule[] {
    return this.readRulesFromConfig();
  }

  getRule(id: string): WatcherRule | undefined {
    return this.readRulesFromConfig().find((r) => r.id === id);
  }

  addRule(input: {
    name: string;
    kind: 'folder' | 'webpage';
    target: string;
    pattern?: string;
    intervalMinutes?: number;
    prompt: string;
    enabled?: boolean;
    pushRemote?: boolean;
  }): { ok: boolean; rule?: WatcherRule; error?: string } {
    const name = String(input.name || '').trim();
    const kind: 'folder' | 'webpage' = input.kind === 'webpage' ? 'webpage' : 'folder';
    const rawTarget = String(input.target || '').trim();
    const prompt = String(input.prompt || '').trim();

    if (!name) return { ok: false, error: '哨兵名称不能为空' };
    if (!rawTarget) return { ok: false, error: kind === 'folder' ? '监听目录路径不能为空' : '监听网页 URL 不能为空' };
    if (!prompt) return { ok: false, error: '触发后的执行指令不能为空' };

    if (kind === 'webpage') {
      try {
        const u = new URL(rawTarget);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return { ok: false, error: '网页哨兵仅支持 http:// 或 https:// 网址' };
        }
      } catch {
        return { ok: false, error: `无效的网页 URL：${rawTarget}` };
      }
    }

    const intervalMinutes = Math.min(1440, Math.max(1, Math.round(Number(input.intervalMinutes) || 15)));
    const rule: WatcherRule = {
      id: shortId('wch'),
      name,
      kind,
      enabled: input.enabled !== false,
      target: rawTarget,
      pattern: kind === 'folder' ? String(input.pattern || '*').trim() || '*' : undefined,
      intervalMinutes,
      prompt,
      pushRemote: input.pushRemote !== false,
      triggerCount: 0,
    };

    const rules = this.readRulesFromConfig();
    rules.unshift(rule);
    this.saveRulesToConfig(rules);

    // P1: Immediately record 0-Token baseline for folder rules so the VERY FIRST file change triggers cleanly!
    if (rule.kind === 'folder') {
      const resolvedDir = expandUserHomePath(rule.target);
      if (fs.existsSync(resolvedDir)) {
        try {
          const files = scanFolderManifest(resolvedDir, rule.pattern);
          const manifestStr = files.map((f) => `${f.relPath}|${f.size}|${f.mtimeMs}`).join('\n');
          const initHash = sha256Hex(manifestStr);
          const nowIso = new Date().toISOString();
          const fileMap: Record<string, { absPath: string; size: number; mtimeMs: number }> = {};
          for (const f of files) {
            fileMap[f.relPath] = { absPath: f.absPath, size: f.size, mtimeMs: f.mtimeMs };
          }
          this.saveSnapshot(rule.id, { kind: 'folder', hash: initHash, updatedAt: nowIso, files: fileMap });
          rule.lastHash = initHash;
          rule.lastCheckedAt = nowIso;
          this.persistRuleMetadata(rule.id, { lastHash: initHash, lastCheckedAt: nowIso, lastError: '' });
        } catch {
          // non-fatal: baseline will initialize on first check
        }
      }
    }

    this.syncWatchers();
    return { ok: true, rule };
  }

  updateRule(
    id: string,
    patch: Partial<
      Pick<WatcherRule, 'name' | 'kind' | 'enabled' | 'target' | 'pattern' | 'intervalMinutes' | 'prompt' | 'pushRemote'>
    >
  ): { ok: boolean; rule?: WatcherRule; error?: string } {
    const rules = this.readRulesFromConfig();
    const idx = rules.findIndex((r) => r.id === id);
    if (idx === -1) return { ok: false, error: `未找到哨兵规则：${id}` };

    const cur = rules[idx];
    const nextKind: 'folder' | 'webpage' =
      patch.kind !== undefined ? (patch.kind === 'webpage' ? 'webpage' : 'folder') : cur.kind;
    const nextName = patch.name !== undefined ? String(patch.name).trim() : cur.name;
    const nextTarget = patch.target !== undefined ? String(patch.target).trim() : cur.target;
    const nextPrompt = patch.prompt !== undefined ? String(patch.prompt).trim() : cur.prompt;

    if (!nextName) return { ok: false, error: '哨兵名称不能为空' };
    if (!nextTarget) return { ok: false, error: '监听目标不能为空' };
    if (!nextPrompt) return { ok: false, error: '触发指令不能为空' };

    if (nextKind === 'webpage') {
      try {
        const u = new URL(nextTarget);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return { ok: false, error: '网页哨兵仅支持 http:// 或 https:// 网址' };
        }
      } catch {
        return { ok: false, error: `无效的网页 URL：${nextTarget}` };
      }
    }

    const targetChanged =
      nextKind !== cur.kind ||
      nextTarget !== cur.target ||
      (nextKind === 'folder' && patch.pattern !== undefined && String(patch.pattern).trim() !== (cur.pattern || '*'));

    const updated: WatcherRule = {
      ...cur,
      name: nextName,
      kind: nextKind,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      target: nextTarget,
      pattern:
        nextKind === 'folder'
          ? patch.pattern !== undefined
            ? String(patch.pattern).trim() || '*'
            : cur.pattern || '*'
          : undefined,
      intervalMinutes:
        patch.intervalMinutes !== undefined
          ? Math.min(1440, Math.max(1, Math.round(Number(patch.intervalMinutes) || cur.intervalMinutes)))
          : cur.intervalMinutes,
      prompt: nextPrompt,
      pushRemote: patch.pushRemote !== undefined ? Boolean(patch.pushRemote) : cur.pushRemote,
      ...(targetChanged ? { lastHash: undefined, lastError: undefined } : {}),
    };

    rules[idx] = updated;
    if (targetChanged) {
      this.deleteSnapshot(id);
    }
    this.saveRulesToConfig(rules);
    this.syncWatchers();
    return { ok: true, rule: updated };
  }

  deleteRule(id: string): { ok: boolean; error?: string } {
    const rules = this.readRulesFromConfig();
    const exists = rules.some((r) => r.id === id);
    if (!exists) return { ok: false, error: `未找到哨兵规则：${id}` };

    this.stopRuleRuntime(id);
    this.deleteSnapshot(id);
    this.saveRulesToConfig(rules.filter((r) => r.id !== id));
    return { ok: true };
  }

  private stopRuleRuntime(id: string): void {
    const tid = this.intervals.get(id);
    if (tid) {
      clearInterval(tid);
      this.intervals.delete(id);
    }
    const deb = this.fsDebounceTimers.get(id);
    if (deb) {
      clearTimeout(deb);
      this.fsDebounceTimers.delete(id);
    }
    const fw = this.fsWatchers.get(id);
    if (fw) {
      try {
        fw.close();
      } catch {
        // ignore
      }
      this.fsWatchers.delete(id);
    }
  }

  stopAll(): void {
    const ids = new Set<string>([
      ...this.intervals.keys(),
      ...this.fsDebounceTimers.keys(),
      ...this.fsWatchers.keys(),
    ]);
    for (const id of ids) {
      this.stopRuleRuntime(id);
    }
  }

  syncWatchers(): void {
    this.stopAll();
    if (this.disposed) return;

    const rules = this.readRulesFromConfig();
    for (const rule of rules) {
      if (!rule.enabled) continue;

      const intervalMs = Math.max(1, rule.intervalMinutes || 15) * 60 * 1000;
      const tid = setInterval(() => {
        if (this.disposed) return;
        void this.runRuleNow(rule.id, { forceTrigger: false });
      }, intervalMs);
      tid.unref?.();
      this.intervals.set(rule.id, tid);

      // For folder watchers, also attach lightweight debounced fs.watch for near-instant 0-Token detection
      if (rule.kind === 'folder') {
        const resolvedDir = expandUserHomePath(rule.target);
        if (fs.existsSync(resolvedDir)) {
          try {
            const watcher = fs.watch(resolvedDir, { persistent: false }, () => {
              if (this.disposed) return;
              const prev = this.fsDebounceTimers.get(rule.id);
              if (prev) clearTimeout(prev);
              const timer = setTimeout(() => {
                this.fsDebounceTimers.delete(rule.id);
                if (!this.disposed) {
                  void this.runRuleNow(rule.id, { forceTrigger: false });
                }
              }, 2000);
              timer.unref?.();
              this.fsDebounceTimers.set(rule.id, timer);
            });
            watcher.on('error', () => {
              // Fall back cleanly to interval polling if OS watch errors
              try {
                watcher.close();
              } catch {
                // ignore
              }
              this.fsWatchers.delete(rule.id);
            });
            this.fsWatchers.set(rule.id, watcher);
          } catch {
            // Fall back cleanly to interval polling
          }
        }
      }
    }
  }

  private persistRuleMetadata(id: string, patch: Partial<WatcherRule>): void {
    const rules = this.readRulesFromConfig();
    const idx = rules.findIndex((r) => r.id === id);
    if (idx === -1) return;
    rules[idx] = { ...rules[idx], ...patch };
    this.saveRulesToConfig(rules);
  }

  /**
   * Check a single watcher rule right now.
   * Zero LLM tokens are consumed if the SHA-256 fingerprint has not changed (unless forceTrigger=true).
   * Pass `skipDispatch: true` to verify change detection and diff computation without invoking Boss LLM.
   */
  async runRuleNow(id: string, opts?: { forceTrigger?: boolean; skipDispatch?: boolean }): Promise<WatcherCheckResult> {
    const rule = this.getRule(id);
    if (!rule) return { ok: false, changed: false, error: `未找到哨兵规则：${id}` };
    if (this.runningIds.has(id)) {
      return { ok: false, changed: false, error: '该哨兵正在检查中，请稍候' };
    }

    this.runningIds.add(id);
    const nowIso = new Date().toISOString();
    try {
      if (rule.kind === 'folder') {
        return await this.checkFolderRule(rule, nowIso, Boolean(opts?.forceTrigger), Boolean(opts?.skipDispatch));
      }
      return await this.checkWebpageRule(rule, nowIso, Boolean(opts?.forceTrigger), Boolean(opts?.skipDispatch));
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.persistRuleMetadata(id, { lastCheckedAt: nowIso, lastError: errMsg });
      return { ok: false, changed: false, error: errMsg };
    } finally {
      this.runningIds.delete(id);
    }
  }

  private async checkFolderRule(
    rule: WatcherRule,
    nowIso: string,
    forceTrigger: boolean,
    skipDispatch = false
  ): Promise<WatcherCheckResult> {
    const resolvedDir = expandUserHomePath(rule.target);
    if (!fs.existsSync(resolvedDir)) {
      const err = `监听目录不存在：${resolvedDir}`;
      this.persistRuleMetadata(rule.id, { lastCheckedAt: nowIso, lastError: err });
      return { ok: false, changed: false, error: err };
    }

    const files = scanFolderManifest(resolvedDir, rule.pattern);
    const manifestStr = files.map((f) => `${f.relPath}|${f.size}|${f.mtimeMs}`).join('\n');
    const newHash = sha256Hex(manifestStr);

    const fileMap: Record<string, { absPath: string; size: number; mtimeMs: number }> = {};
    for (const f of files) {
      fileMap[f.relPath] = { absPath: f.absPath, size: f.size, mtimeMs: f.mtimeMs };
    }

    const prevSnap = this.loadSnapshot(rule.id);

    // First baseline scan: record fingerprint with 0 Token cost!
    if (!rule.lastHash && !forceTrigger) {
      this.saveSnapshot(rule.id, { kind: 'folder', hash: newHash, updatedAt: nowIso, files: fileMap });
      this.persistRuleMetadata(rule.id, {
        lastHash: newHash,
        lastCheckedAt: nowIso,
        lastError: '',
      });
      return {
        ok: true,
        changed: false,
        baselineInitialized: true,
        hash: newHash,
        diffSummary: `已建立基线指纹（匹配 ${files.length} 个文件，0 Token）`,
      };
    }

    // 0-Token Gate: unchanged -> zero model invocations!
    if (rule.lastHash === newHash && !forceTrigger) {
      this.persistRuleMetadata(rule.id, { lastCheckedAt: nowIso, lastError: '' });
      return { ok: true, changed: false, hash: newHash };
    }

    // Compute exact added / modified / removed diff
    const prevFiles = prevSnap?.files || {};
    const added: FolderFileEntry[] = [];
    const modified: FolderFileEntry[] = [];
    const removed: string[] = [];

    for (const f of files) {
      const old = prevFiles[f.relPath];
      if (!old) added.push(f);
      else if (old.size !== f.size || old.mtimeMs !== f.mtimeMs) modified.push(f);
    }
    for (const oldRel of Object.keys(prevFiles)) {
      if (!fileMap[oldRel]) removed.push(oldRel);
    }

    const diffLines: string[] = [];
    if (added.length > 0) {
      diffLines.push(
        `新增文件 (${added.length})：\n${added
          .slice(0, 25)
          .map((f) => `+ ${f.absPath} (${f.size} B)`)
          .join('\n')}`
      );
    }
    if (modified.length > 0) {
      diffLines.push(
        `变更文件 (${modified.length})：\n${modified
          .slice(0, 25)
          .map((f) => `~ ${f.absPath} (${f.size} B)`)
          .join('\n')}`
      );
    }
    if (removed.length > 0) {
      diffLines.push(
        `移除文件 (${removed.length})：\n${removed
          .slice(0, 20)
          .map((r) => `- ${r}`)
          .join('\n')}`
      );
    }
    const diffSummary =
      diffLines.join('\n\n') ||
      `手动触发检查（目录 ${resolvedDir} 当前共匹配 ${files.length} 个文件：${files
        .slice(0, 10)
        .map((f) => f.relPath)
        .join('、') || '无'}）`;

    // Persist new baseline BEFORE waking model to prevent duplicate triggers
    this.saveSnapshot(rule.id, { kind: 'folder', hash: newHash, updatedAt: nowIso, files: fileMap });
    this.persistRuleMetadata(rule.id, {
      lastHash: newHash,
      lastCheckedAt: nowIso,
      lastTriggeredAt: nowIso,
      lastError: '',
      triggerCount: (rule.triggerCount || 0) + 1,
    });

    if (skipDispatch) {
      return {
        ok: true,
        changed: true,
        hash: newHash,
        diffSummary,
      };
    }

    const triggerMsg = `[文件夹哨兵触发：${rule.name}]\n监听目录：${resolvedDir}（匹配规则：${rule.pattern || '*'}）\n\n### 变动清单\n${diffSummary}\n\n### 请执行指令\n${rule.prompt}`;
    const out = await this.ctx.orchestrator.handleUserMessage(triggerMsg, { source: 'idea' });

    if (rule.pushRemote && out.reply) {
      await this.ctx.tools
        .sendRemoteNotification('all', `📂 文件夹哨兵触发 · ${rule.name}\n\n${out.reply.slice(0, 1800)}`)
        .catch(() => undefined);
    }

    return {
      ok: true,
      changed: true,
      hash: newHash,
      diffSummary,
      reply: out.reply,
    };
  }

  private async fetchWebpageText(url: string): Promise<string> {
    let text = '';
    let fetchError = '';

    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!resp.ok) {
        fetchError = `HTTP ${resp.status}`;
      } else {
        const ctype = resp.headers.get('content-type') || '';
        const raw = await resp.text();
        text = ctype.includes('text/plain') || ctype.includes('application/json') ? raw.trim() : normalizeHtmlToText(raw);
      }
    } catch (err) {
      fetchError = err instanceof Error ? err.message : String(err);
    }

    // Fallback to logged-in persistent ctx.browser when fetch failed or page is JS-rendered (< 200 chars)
    if (text.length < 200) {
      const browserSvc = this.ctx.get('browser') as any;
      if (browserSvc && typeof browserSvc.performAction === 'function') {
        try {
          const detected = typeof browserSvc.getDetectedBrowser === 'function' ? browserSvc.getDetectedBrowser() : true;
          if (detected) {
            const snap = String(await browserSvc.performAction({ action: 'open', url }));
            const marker = '--- 页面可见文本节选 ---';
            const idx = snap.indexOf(marker);
            const extracted = idx !== -1 ? snap.slice(idx + marker.length).trim() : snap.trim();
            if (extracted.length > text.length) {
              text = extracted;
            }
          }
        } catch (browserErr) {
          if (!text && !fetchError) {
            fetchError = browserErr instanceof Error ? browserErr.message : String(browserErr);
          }
        }
      }
    }

    if (!text) {
      throw new Error(`抓取网页正文失败 (${fetchError || '正文为空'})：${url}`);
    }
    return text.slice(0, 60_000);
  }

  private async checkWebpageRule(
    rule: WatcherRule,
    nowIso: string,
    forceTrigger: boolean,
    skipDispatch = false
  ): Promise<WatcherCheckResult> {
    const cleanText = await this.fetchWebpageText(rule.target);
    const newHash = sha256Hex(cleanText);
    const prevSnap = this.loadSnapshot(rule.id);

    // First baseline scan: 0 Token!
    if (!rule.lastHash && !forceTrigger) {
      this.saveSnapshot(rule.id, { kind: 'webpage', hash: newHash, updatedAt: nowIso, text: cleanText });
      this.persistRuleMetadata(rule.id, {
        lastHash: newHash,
        lastCheckedAt: nowIso,
        lastError: '',
      });
      return {
        ok: true,
        changed: false,
        baselineInitialized: true,
        hash: newHash,
        diffSummary: `已建立网页内容基线指纹（正文 ${cleanText.length} 字，0 Token）`,
      };
    }

    // 0-Token Gate: unchanged -> zero LLM calls!
    if (rule.lastHash === newHash && !forceTrigger) {
      this.persistRuleMetadata(rule.id, { lastCheckedAt: nowIso, lastError: '' });
      return { ok: true, changed: false, hash: newHash };
    }

    const diffSummary = prevSnap?.text
      ? computeLineDiffSummary(prevSnap.text, cleanText)
      : `当前网页正文节选（共 ${cleanText.length} 字）：\n${cleanText.slice(0, 2200)}`;

    // Save updated snapshot & rule state before waking model
    this.saveSnapshot(rule.id, { kind: 'webpage', hash: newHash, updatedAt: nowIso, text: cleanText });
    this.persistRuleMetadata(rule.id, {
      lastHash: newHash,
      lastCheckedAt: nowIso,
      lastTriggeredAt: nowIso,
      lastError: '',
      triggerCount: (rule.triggerCount || 0) + 1,
    });

    if (skipDispatch) {
      return {
        ok: true,
        changed: true,
        hash: newHash,
        diffSummary,
      };
    }

    const triggerMsg = `[网页哨兵检测到内容变化：${rule.name}]\n目标网址：${rule.target}\n\n### 真实内容变动 Diff\n${diffSummary}\n\n### 请总结变化并执行指令\n${rule.prompt}`;
    const out = await this.ctx.orchestrator.handleUserMessage(triggerMsg, { source: 'idea' });

    if (rule.pushRemote && out.reply) {
      await this.ctx.tools
        .sendRemoteNotification('all', `🌐 网页变化提醒 · ${rule.name}\n${rule.target}\n\n${out.reply.slice(0, 1800)}`)
        .catch(() => undefined);
    }

    return {
      ok: true,
      changed: true,
      hash: newHash,
      diffSummary,
      reply: out.reply,
    };
  }
}
