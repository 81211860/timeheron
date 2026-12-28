import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Context, Service } from '@deepseek-ai/cordis';
import type { MemoryFactItem, VolumeName } from '../types.js';
import { extractJson, todayDateStr } from '../utils/tokens.js';
import {
  SqliteMemoryStore,
  type AutoRecallResult,
  type FactItemPatch,
  type MemoryCheckpoint,
  type StoredFact,
  type UpsertFactInput,
} from './memory-store.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    memory: AociMemoryService;
  }
}

export interface AociMemoryConfig {
  dataDir: string;
}

export const VOLUME_NAMES: VolumeName[] = ['people', 'projects', 'preferences', 'assets', 'episodes'];

const VOLUME_TITLES: Record<VolumeName, string> = {
  people: '人脉关系卷 (People)',
  projects: '项目事务卷 (Projects)',
  preferences: '偏好与规则卷 (Preferences & Redlines)',
  assets: '文件与资产卷 (Assets & Local Folders)',
  episodes: '时间经历卷 (Episodes & Decisions)',
};

interface ExtractedMemoryDelta {
  volume: VolumeName;
  action?: 'add' | 'replace';
  subject?: string;
  f?: string;
  scope?: string;
  aliases?: string[];
  relation?: string;
  r?: string;
  fact?: string;
  a?: string;
  constraint?: string;
  s?: string;
  matchKeyword?: string;
  ref?: string;
  validFrom?: string;
  validTo?: string;
  importance?: number;
}

interface MarkdownFactMeta {
  aliases?: string[];
  validFrom?: string;
  validTo?: string;
  importance?: number;
  linkedFactIds?: number[];
}

const DEFAULT_USER_SKETCH =
  '实用主义的创造者，偏爱利落、自然、有分寸的沟通方式——不爱看啰嗦流程和系统黑话，重结果和真实体验。平时只跟大总管一人对话，交代过的细节希望自然记住、需要时能随时调出。';

const SLEEP_IDLE_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes idle
const SLEEP_CHECK_INTERVAL_MS = 5 * 60 * 1000; // check every 5 minutes

function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export class AociMemoryService extends Service {
  static inject = ['llm', 'sessions'];

  private memoryDir: string;
  private volumesDir: string;
  private detailsDir: string;
  private rootPath: string;
  private recapPath: string;
  private store: SqliteMemoryStore;
  private librarianQueue: Promise<void> = Promise.resolve();
  private debounceTimer: NodeJS.Timeout | null = null;
  private unsubTurns: (() => void) | null = null;
  private disposed = false;
  private consolidating = false;
  private lastActivityAt = Date.now();
  private lastConsolidationAt = 0;
  private queryEmbeddingCache = new Map<string, { vec: number[]; ts: number }>();
  private listeners = new Set<(event: { type: string; data: unknown }) => void>();

  constructor(ctx: Context, public config: AociMemoryConfig) {
    super(ctx, 'memory');
    this.memoryDir = path.join(config.dataDir, 'memory');
    this.volumesDir = path.join(this.memoryDir, 'volumes');
    this.detailsDir = path.join(this.memoryDir, 'details');
    this.rootPath = path.join(this.memoryDir, 'root.aoci.md');
    this.recapPath = path.join(this.memoryDir, 'episodic_recap.md');
    this.store = new SqliteMemoryStore(config.dataDir);
    this.ensureStructure();

    // Wire live turn ingestion into SQLite (O(1) per turn) + backfill existing boss.jsonl on startup
    this.store.backfillTurnsIfEmpty('boss', this.ctx.sessions.readAll('boss'));
    this.unsubTurns = this.ctx.sessions.onTurnAppended((turn) => {
      this.lastActivityAt = Date.now();
      this.store.recordTurn(turn);
    });

    // TECH-7: Register idle sleep-time consolidation timer via Cordis ctx.effect (auto-cleaned on disposal)
    ctx.effect(() => {
      const idleTimer = setInterval(() => {
        if (this.disposed || this.consolidating) return;
        const now = Date.now();
        const idleFor = now - this.lastActivityAt;
        const sinceLastRun = now - this.lastConsolidationAt;
        if (idleFor >= SLEEP_IDLE_THRESHOLD_MS && sinceLastRun >= SLEEP_IDLE_THRESHOLD_MS) {
          void this.runSleepConsolidation().catch((err) => {
            console.warn(
              '[SleepConsolidation] idle run failed:',
              err instanceof Error ? err.message : err
            );
          });
        }
      }, SLEEP_CHECK_INTERVAL_MS);
      idleTimer.unref();

      return () => {
        clearInterval(idleTimer);
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
        if (this.unsubTurns) {
          this.unsubTurns();
          this.unsubTurns = null;
        }
      };
    });
  }

  async cancelPendingTimers(): Promise<void> {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.unsubTurns) {
      this.unsubTurns();
      this.unsubTurns = null;
    }
    await this.librarianQueue.catch(() => {});
    this.store.close();
  }

  subscribe(fn: (event: { type: string; data: unknown }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) fn({ type, data });
  }

  private runGit(args: string[]): string {
    try {
      return execFileSync('git', args, {
        cwd: this.memoryDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch {
      return '';
    }
  }

  private runGitStrict(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.memoryDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  private ensureStructure(): void {
    fs.mkdirSync(this.volumesDir, { recursive: true });
    fs.mkdirSync(this.detailsDir, { recursive: true });

    if (!fs.existsSync(path.join(this.memoryDir, '.git'))) {
      this.runGit(['init']);
      this.runGit(['config', 'user.name', 'TimeHeron Shadow Librarian']);
      this.runGit(['config', 'user.email', 'librarian@muse.local']);
    }

    const cp = this.store.getCheckpoint('boss');
    if (!cp.userSketch) {
      this.store.saveCheckpoint({ sessionId: 'boss', userSketch: DEFAULT_USER_SKETCH });
    }

    let createdAny = false;
    if (!fs.existsSync(this.rootPath)) {
      this.exportRootMarkdown();
      createdAny = true;
    }

    for (const vol of VOLUME_NAMES) {
      const vp = this.getVolumePath(vol);
      if (!fs.existsSync(vp)) {
        this.exportVolumeMarkdown(vol);
        createdAny = true;
      }
    }

    if (!fs.existsSync(this.recapPath)) {
      fs.writeFileSync(
        this.recapPath,
        '# 近期情节回忆录 (Boss EoCC Recap)\n\n（暂无已压缩的早期对话阶段。）\n',
        'utf8'
      );
      createdAny = true;
    }

    if (createdAny || !this.runGit(['rev-parse', '--verify', 'HEAD'])) {
      this.commitChanges('init: initialize 4-layer AOCI personal cognition tree');
    }
  }

  getVolumePath(vol: VolumeName): string {
    return path.join(this.volumesDir, `${vol}.vol.md`);
  }

  readRoot(): string {
    return fs.existsSync(this.rootPath) ? fs.readFileSync(this.rootPath, 'utf8') : '';
  }

  readVolume(vol: VolumeName): string {
    const p = this.getVolumePath(vol);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  }

  readRecap(): string {
    const cp = this.store.getCheckpoint('boss');
    if (cp.recapText) return cp.recapText;
    return fs.existsSync(this.recapPath) ? fs.readFileSync(this.recapPath, 'utf8') : '';
  }

  getCheckpoint(sessionId = 'boss'): MemoryCheckpoint {
    return this.store.getCheckpoint(sessionId);
  }

  saveBossCompactionCheckpoint(compactedSeq: number, recapText: string): void {
    this.store.saveCheckpoint({ sessionId: 'boss', compactedSeq, recapText });
    fs.writeFileSync(this.recapPath, recapText, 'utf8');
    this.commitChanges(`eocc: compact boss recap up to seq ${compactedSeq}`);
  }

  writeRecap(content: string): void {
    this.store.saveCheckpoint({ sessionId: 'boss', recapText: content });
    fs.writeFileSync(this.recapPath, content, 'utf8');
    this.commitChanges('eocc: update boss episodic recap');
  }

  /**
   * Compact, warm, human-readable living profile + entity directory (strictly <= 700 tokens).
   */
  getLivingUserContext(): { sketch: string; entityDirectory: string } {
    const cp = this.store.getCheckpoint('boss');
    return {
      sketch: (cp.userSketch || DEFAULT_USER_SKETCH).slice(0, 500),
      entityDirectory: this.store.buildCompactEntityDirectory(320),
    };
  }

  /**
   * Zero-LLM millisecond associative pre-recall injected ephemerally into each Boss turn.
   * Uses FTS5 + CJK bigram IDF + 2-hop `linked_fact_ids` graph walk (+ cached vector if available).
   */
  autoRecallForTurn(query: string, recentContext?: string, maxTokens = 1200): AutoRecallResult {
    this.lastActivityAt = Date.now();
    const cached = this.queryEmbeddingCache.get(query.trim());
    const queryEmbedding =
      cached && Date.now() - cached.ts < 5 * 60 * 1000 ? cached.vec : undefined;
    return this.store.autoRecall(query, { recentContext, maxTokens, queryEmbedding });
  }

  /**
   * TECH-8: Async hybrid recall combining FTS5 + pure-JS Float32Array vector RRF + 2-hop graph walk.
   * Seamlessly degrades to FTS5 + bigram + graph walk when no embedding endpoint is configured.
   */
  async autoRecallHybrid(
    query: string,
    recentContext?: string,
    maxTokens = 1200
  ): Promise<AutoRecallResult> {
    this.lastActivityAt = Date.now();
    const key = query.trim();
    let queryEmbedding: number[] | null = null;
    const cached = this.queryEmbeddingCache.get(key);
    if (cached && Date.now() - cached.ts < 5 * 60 * 1000) {
      queryEmbedding = cached.vec;
    } else if (key) {
      queryEmbedding = await this.ctx.llm.embedText(key).catch(() => null);
      if (queryEmbedding) {
        this.queryEmbeddingCache.set(key, { vec: queryEmbedding, ts: Date.now() });
        if (this.queryEmbeddingCache.size > 128) {
          const firstKey = this.queryEmbeddingCache.keys().next().value;
          if (firstKey !== undefined) this.queryEmbeddingCache.delete(firstKey);
        }
      }
    }
    return this.store.autoRecall(query, { recentContext, maxTokens, queryEmbedding });
  }

  /**
   * Paginated, strictly budget-capped L1 memory query for on-demand drill-down.
   */
  queryFactsPaginated(opts: {
    query?: string;
    volume?: VolumeName;
    offset?: number;
    maxTokens?: number;
  }) {
    return this.store.queryFactsPaginated(opts);
  }

  /**
   * Programmatic fact insertion (used by tests, folder indexer, and task archiver).
   */
  upsertMemoryFact(input: UpsertFactInput): StoredFact {
    this.lastActivityAt = Date.now();
    const fact = this.store.upsertFact(input);
    this.exportVolumeMarkdown(input.volume);
    this.exportRootMarkdown();
    if (!input.embedding && input.volume !== 'assets') {
      void this.backfillEmbeddingsForFacts([fact]).catch(() => {});
    }
    return fact;
  }

  private async backfillEmbeddingsForFacts(facts: StoredFact[]): Promise<number> {
    if (this.disposed || facts.length === 0) return 0;
    let embedded = 0;
    for (const f of facts) {
      if (this.disposed) break;
      const text = [f.subject, f.aliases.join(' '), f.relation, f.factText, f.constraintText]
        .filter(Boolean)
        .join(' ');
      const vec = await this.ctx.llm.embedText(text).catch(() => null);
      if (!vec) break; // No embedding provider configured; stop early with zero wasted latency
      if (this.disposed) break;
      this.store.setFactEmbedding(f.id, vec);
      embedded++;
    }
    return embedded;
  }

  /**
   * UX-3: List memory fact items with optional volume, superseded toggle, and search filter.
   */
  listFactItems(
    volume?: VolumeName,
    includeSuperseded = false,
    query?: string
  ): MemoryFactItem[] {
    return this.store.listFactItems(volume, includeSuperseded, query);
  }

  /**
   * UX-3: Update a single memory fact in SQLite, sync Markdown volume + root, and record a Git commit.
   */
  updateFactItem(id: number, patch: FactItemPatch): MemoryFactItem | null {
    this.lastActivityAt = Date.now();
    const updated = this.store.updateFactItem(id, patch);
    if (!updated) return null;

    this.exportVolumeMarkdown(updated.volume);
    this.exportRootMarkdown();
    this.commitChanges(`memory: update fact #${id} (${updated.subject})`);

    // Opportunistically refresh embedding in background
    const text = [updated.subject, updated.relation || '', updated.fact, updated.constraintText || '']
      .filter(Boolean)
      .join(' ');
    void this.ctx.llm
      .embedText(text)
      .then((vec) => {
        if (vec && !this.disposed) {
          this.store.setFactEmbedding(id, vec);
        }
      })
      .catch(() => {});

    return updated;
  }

  /**
   * UX-3: Delete a single memory fact in SQLite, sync Markdown volume + root, and record a Git commit.
   */
  deleteFactItem(id: number): boolean {
    this.lastActivityAt = Date.now();
    const res = this.store.deleteFactItem(id);
    if (!res.deleted) return false;

    if (res.volume) {
      this.exportVolumeMarkdown(res.volume);
    }
    this.exportRootMarkdown();
    this.commitChanges(`memory: delete fact #${id}`);
    return true;
  }

  /**
   * UX-3: Export a full portable memory bundle (root, recap, all 5 Markdown volumes, and structured facts).
   */
  exportAllMemoryBundle(): {
    exportedAt: string;
    root: string;
    recap: string;
    volumes: Record<VolumeName, string>;
    facts: MemoryFactItem[];
  } {
    const volumes: Record<VolumeName, string> = {
      people: this.readVolume('people'),
      projects: this.readVolume('projects'),
      preferences: this.readVolume('preferences'),
      assets: this.readVolume('assets'),
      episodes: this.readVolume('episodes'),
    };
    return {
      exportedAt: new Date().toISOString(),
      root: this.readRoot(),
      recap: this.readRecap(),
      volumes,
      facts: this.store.listFactItems(undefined, true),
    };
  }

  /**
   * TECH-7: Idle sleep-time consolidation (expire temporary facts, dedupe redundant facts, build A-MEM links).
   */
  async runSleepConsolidation(): Promise<{ deduped: number; expired: number; linked: number }> {
    if (this.disposed || this.consolidating) {
      return { deduped: 0, expired: 0, linked: 0 };
    }
    this.consolidating = true;
    try {
      // Opportunistically backfill a few missing embeddings before building links
      const missingEmb = this.store.listActiveFactsMissingEmbeddings(16);
      if (missingEmb.length > 0) {
        await this.backfillEmbeddingsForFacts(missingEmb).catch(() => 0);
      }

      if (this.disposed) return { deduped: 0, expired: 0, linked: 0 };
      const res = this.store.runSleepConsolidation();
      this.lastConsolidationAt = Date.now();

      for (const vol of res.touchedVolumes) {
        this.exportVolumeMarkdown(vol);
      }
      if (res.touchedVolumes.length > 0) {
        this.exportRootMarkdown();
      }
      if (res.deduped > 0 || res.expired > 0 || res.linked > 0) {
        this.commitChanges(
          `sleep: consolidate memory (expired=${res.expired}, deduped=${res.deduped}, linked=${res.linked})`
        );
        this.emit('memory:consolidated', {
          deduped: res.deduped,
          expired: res.expired,
          linked: res.linked,
          timestamp: new Date().toISOString(),
        });
      }

      return { deduped: res.deduped, expired: res.expired, linked: res.linked };
    } finally {
      this.consolidating = false;
    }
  }

  writeDetail(filename: string, content: string): string {
    const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const full = path.join(this.detailsDir, safe);
    fs.writeFileSync(full, content, 'utf8');
    this.commitChanges(`detail: save ${safe}`);
    return full;
  }

  readDetail(filename: string): string | null {
    const safe = path.basename(filename);
    const full = path.join(this.detailsDir, safe);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, 'utf8');
  }

  listDetails(): Array<{ name: string; size: number; updatedAt: string }> {
    if (!fs.existsSync(this.detailsDir)) return [];
    return fs
      .readdirSync(this.detailsDir)
      .filter((f) => f.endsWith('.md') || f.endsWith('.txt'))
      .map((name) => {
        const st = fs.statSync(path.join(this.detailsDir, name));
        return { name, size: st.size, updatedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private exportVolumeMarkdown(vol: VolumeName): void {
    const all = this.store.listFacts({ volume: vol, status: 'all', limit: 500 });
    const lines: string[] = [
      `# L1 ${VOLUME_TITLES[vol]}`,
      '',
      '> 格式说明：`- [F: 对象] | [R: 关联] | [A: 事实/结论] | [S: 禁忌/约束] | [ref: 原话坐标]`',
      '',
    ];
    for (const f of all.reverse()) {
      const scopeTag = f.scope && f.scope !== 'general' ? ` (${f.scope})` : '';
      const core = `- [F: ${f.subject}${scopeTag}] | [R: ${f.relation || '无'}] | [A: ${f.factText}] | [S: ${f.constraintText || '无'}] | [ref: ${f.refCoord || f.id}]`;
      const meta: MarkdownFactMeta = {};
      if (f.aliases.length > 0) meta.aliases = f.aliases;
      if (f.validFrom) meta.validFrom = f.validFrom;
      if (f.validTo) meta.validTo = f.validTo;
      if (f.importance !== 0.5) meta.importance = f.importance;
      if (f.linkedFactIds.length > 0) meta.linkedFactIds = f.linkedFactIds;
      const metaComment =
        Object.keys(meta).length > 0 ? ` <!-- meta:${JSON.stringify(meta)} -->` : '';

      if (f.status === 'superseded') {
        lines.push(`~~${core}~~ [已替换: ${f.updatedAt.slice(0, 10)}]${metaComment}`);
      } else {
        lines.push(`${core}${metaComment}`);
      }
    }
    fs.writeFileSync(this.getVolumePath(vol), lines.join('\n') + '\n', 'utf8');
  }

  private exportRootMarkdown(): void {
    const cp = this.store.getCheckpoint('boss');
    const dir = this.store.buildCompactEntityDirectory(400);
    const recentProjects = this.store
      .listFacts({ volume: 'projects', status: 'active', limit: 5 })
      .map((p) => `- ${p.subject}：${p.factText.slice(0, 120)}`);

    const lines = [
      '# L0 个人认知总目录 (AOCI Root Map)',
      '',
      `> 更新时间：${todayDateStr()}`,
      '',
      '## 我对他的了解（动态人物小传）',
      cp.userSketch || DEFAULT_USER_SKETCH,
      '',
      '## 记忆索引导航（按需渐进召回）',
      dir || '- （随着日常对话推进自动丰富）',
      '',
      '## 近期事务脉络',
      ...(recentProjects.length > 0 ? recentProjects : ['- （暂无进行中的长期事务）']),
      '',
    ];
    fs.writeFileSync(this.rootPath, lines.join('\n'), 'utf8');
  }

  private extractSketchFromRootMarkdown(rootMd: string): string | undefined {
    const match = rootMd.match(/##\s*我对他的了解[^\n]*\n+([\s\S]*?)(?=\n##\s|$)/);
    if (!match || !match[1]) return undefined;
    const text = match[1].trim();
    return text.length > 0 ? text : undefined;
  }

  commitChanges(message: string): string {
    this.runGit(['add', '-A']);
    const status = this.runGit(['status', '--porcelain']);
    if (!status) return '';
    this.runGit(['commit', '-m', message]);
    const hash = this.runGit(['rev-parse', '--short', 'HEAD']);
    this.emit('memory:updated', { commit: hash, message, timestamp: new Date().toISOString() });
    return hash;
  }

  getGitHistory(limit = 25): Array<{ hash: string; date: string; message: string }> {
    const out = this.runGit(['log', '-n', `${limit}`, '--pretty=format:%h|%ai|%s']);
    if (!out) return [];
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, date, ...rest] = line.split('|');
        return { hash, date, message: rest.join('|') };
      });
  }

  getGitDiff(hash: string): string {
    if (!/^[a-f0-9]{4,40}$/i.test(hash)) return '';
    return this.runGit(['show', '--stat', '--patch', hash]);
  }

  /**
   * P1-12: Verified Git Time Machine rollback:
   * - Validates commit existence via `git cat-file -e <hash>^{commit}` (never silently succeeds on bad hash!)
   * - Restores tracked Markdown tree strictly
   * - Atomically rebuilds SQLite `facts`, `aliases`, `fact_tokens`, `facts_fts`, and `checkpoints`
   * - Clears in-memory embedding/query caches
   */
  rollbackToCommit(hash: string): { ok: boolean; newHead?: string; error?: string } {
    const cleanHash = (hash || '').trim();
    if (!/^[a-f0-9]{4,40}$/i.test(cleanHash)) {
      return { ok: false, error: '无效的 Git 版本号' };
    }

    // Verify commit object actually exists in the repository
    try {
      this.runGitStrict(['cat-file', '-e', `${cleanHash}^{commit}`]);
    } catch {
      return { ok: false, error: `指定的 Git 提交不存在: ${cleanHash}` };
    }

    try {
      const treeEntries = this.runGitStrict(['ls-tree', '--name-only', cleanHash])
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const restoreTargets = ['root.aoci.md', 'volumes', 'episodic_recap.md'].filter((t) =>
        treeEntries.includes(t)
      );
      if (restoreTargets.length === 0) {
        return { ok: false, error: `提交 ${cleanHash} 中不包含可恢复的记忆文件` };
      }

      this.runGitStrict(['checkout', cleanHash, '--', ...restoreTargets]);

      // Rebuild SQLite active facts + aliases + bi-temporal metadata from rolled-back Markdown volumes
      const imported: UpsertFactInput[] = [];
      for (const vol of VOLUME_NAMES) {
        const raw = this.readVolume(vol);
        for (const rawLine of raw.split('\n')) {
          if (!rawLine.startsWith('- [F:')) continue;

          // Extract optional trailing metadata comment <!-- meta:{...} -->
          let meta: MarkdownFactMeta = {};
          const metaMatch = rawLine.match(/\s*<!--\s*meta:(\{[\s\S]*\})\s*-->$/);
          const line = metaMatch ? rawLine.slice(0, metaMatch.index).trim() : rawLine.trim();
          if (metaMatch && metaMatch[1]) {
            try {
              meta = JSON.parse(metaMatch[1]) as MarkdownFactMeta;
            } catch {
              meta = {};
            }
          }

          const m = line.match(
            /^- \[F:\s*(.*?)\]\s*\|\s*\[R:\s*(.*?)\]\s*\|\s*\[A:\s*(.*?)\]\s*\|\s*\[S:\s*(.*?)\]\s*\|\s*\[ref:\s*(.*?)\]/
          );
          if (!m) continue;
          const rawSubj = m[1].trim();
          const scopeMatch = rawSubj.match(/^(.*?)\s*\(([^)]+)\)$/);
          const subject = scopeMatch ? scopeMatch[1].trim() : rawSubj;
          const scope = scopeMatch ? scopeMatch[2].trim() : 'general';
          const relation = m[2].trim() === '无' ? '' : m[2].trim();
          const refCoord = m[5].trim();

          // Restore aliases from metadata comment, or derive fallback aliases for legacy commits
          let aliases = Array.isArray(meta.aliases) ? meta.aliases.map(String) : [];
          if (aliases.length === 0 && vol === 'assets' && refCoord.startsWith('file:')) {
            aliases = [path.basename(refCoord.slice(5))];
          }

          imported.push({
            volume: vol,
            subject,
            scope,
            aliases,
            relation,
            factText: m[3].trim(),
            constraintText: m[4].trim() === '无' ? '' : m[4].trim(),
            refCoord,
            validFrom: meta.validFrom,
            validTo: meta.validTo,
            importance: meta.importance,
            linkedFactIds: meta.linkedFactIds,
          });
        }
      }

      // Also restore checkpoints (userSketch & recapText) from rolled-back root & recap Markdown
      const restoredRoot = this.readRoot();
      const restoredSketch = this.extractSketchFromRootMarkdown(restoredRoot);
      const restoredRecap = fs.existsSync(this.recapPath)
        ? fs.readFileSync(this.recapPath, 'utf8')
        : '';

      this.store.replaceAllActiveFacts(imported, {
        ...(restoredSketch !== undefined ? { userSketch: restoredSketch } : {}),
        recapText: restoredRecap,
      });

      // Clear in-memory caches so stale recall/embeddings never linger after rollback
      this.queryEmbeddingCache.clear();

      const newHead = this.commitChanges(`rollback: restore AOCI memory tree to ${cleanHash}`);
      return { ok: true, newHead: newHead || cleanHash };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  scheduleShadowLibrarian(delayMs = 800): void {
    if (this.disposed) return;
    this.lastActivityAt = Date.now();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runShadowLibrarian();
    }, delayMs);
    this.debounceTimer.unref();
  }

  /**
   * P1-12: Self-healing serial queue — catches single-task failures and resets chain
   * so an error NEVER permanently poisons subsequent Librarian runs!
   */
  private enqueueLibrarian<T>(fn: () => Promise<T>, fallbackValue: T): Promise<T> {
    let result: T = fallbackValue;
    const next = this.librarianQueue
      .catch(() => {
        // Recover from any prior rejection
      })
      .then(async () => {
        try {
          result = await fn();
        } catch (err) {
          console.warn(
            '[ShadowLibrarian] queued task threw unexpectedly; chain recovered:',
            err instanceof Error ? err.message : err
          );
          result = fallbackValue;
        }
      });
    this.librarianQueue = next.catch(() => {});
    return next.then(() => result);
  }

  async flushLibrarian(): Promise<{ processedTurns: number; updatedEntries: number; commit?: string }> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    return this.enqueueLibrarian(() => this.executeShadowLibrarian(), {
      processedTurns: 0,
      updatedEntries: 0,
    });
  }

  async runShadowLibrarian(): Promise<void> {
    await this.enqueueLibrarian(async () => {
      await this.executeShadowLibrarian();
    }, undefined);
  }

  private async executeShadowLibrarian(): Promise<{
    processedTurns: number;
    updatedEntries: number;
    commit?: string;
  }> {
    if (this.disposed) return { processedTurns: 0, updatedEntries: 0 };
    const cp = this.store.getCheckpoint('boss');
    const allNewTurns = this.ctx.sessions
      .getTurnsAfter('boss', cp.indexedSeq)
      .filter((t) => t.role === 'user' || t.role === 'assistant');

    if (allNewTurns.length === 0) {
      return { processedTurns: 0, updatedEntries: 0 };
    }

    const batchTurns = allNewTurns.slice(0, 14);
    const latestSeq = batchTurns[batchTurns.length - 1].seq;

    const meaningfulTurns = batchTurns.filter(
      (t) =>
        !(
          t.role === 'assistant' &&
          (t.content.startsWith('刚才处理时遇到一点状况：') ||
            t.content.includes('502 Bad Gateway') ||
            t.content.includes('网络连接中断'))
        )
    );

    if (meaningfulTurns.length === 0) {
      this.store.saveCheckpoint({ sessionId: 'boss', indexedSeq: latestSeq });
      return { processedTurns: batchTurns.length, updatedEntries: 0 };
    }

    const transcript = meaningfulTurns
      .map((t) => `[boss#${t.turnId}] (${t.timestamp}) ${t.role.toUpperCase()}: ${t.content.slice(0, 1200)}`)
      .join('\n\n');

    const relevantExisting = this.store.autoRecall(transcript, { maxTokens: 1200 }).markdown;
    const recentActive = this.store
      .listFacts({ status: 'active', limit: 15 })
      .filter((f) => f.volume !== 'assets')
      .map((f) => `- [${f.volume}] ${f.subject} (scope=${f.scope}): ${f.factText} [ref:${f.refCoord}]`)
      .join('\n');

    const prompt = `你是「TimeHeron（时间鹤）私人助理」的隐形记忆整理员。今天日期是 ${todayDateStr()}。
从下面新增对话中，精准提取关于**主人本人**值得长期记住的事实（人脉、个人偏好/忌口/习惯、不同用途的预算、长期项目、重要决定），写入结构化记忆库。

## 铁律
1. **绝不遗漏主人的真实细节**：哪怕主人顺口提了一句（如不吃香菜、表弟小宇在杭州做产品经理、出差预算 4500），都必须提取，并把关键称呼/人名/地名放进 \`aliases\` 数组方便日后零延迟自动联想。
2. **严禁污染记忆库**：
   - **绝不记录**助手的自我介绍、系统红黄绿安全规则、内部工具名（如 \`artifact_create\`）或网络 502 / 失败报错。
   - 仅当对话里有关于主人的新事实/新偏好/新进展时才输出；普通闲聊直接返回 \`{ "deltas": [], "userSketch": "" }\`。
3. **严格区分作用域（scope）**：比如差旅预算用 \`travel_budget\`，家庭采购预算用 \`purchase_budget\`，饮食忌口用 \`diet\`，报告风格用 \`report_style\`。修改旧数字时设 \`action: "replace"\` 并保持相同 \`subject\` 和 \`scope\`，绝不误覆盖别的预算。
4. **双时态与重要度**：若事实具有明确时效（如临时出差安排、活动截止日），请填写 \`validTo\`（\`YYYY-MM-DD\`）；长期有效则留空。\`importance\` 范围 \`0.1~1.0\`（红线/忌口/核心目标 0.8~0.95，普通细节 0.5）。
5. **必须保留真实门牌号**：\`ref\` 严格从对话前缀复制 \`boss#turn_XXXX\`。
6. **动态人物小传（userSketch）**：如果发现了主人的重要长期特点/近况，可顺手把当前小传温柔自然地更新成一段 120~260 字的人话画像；若无需变动则留空字符串 \`""\`。
7. 只输出合法 JSON。

## 当前动态人物小传
${cp.userSketch || DEFAULT_USER_SKETCH}

## 已有相关记忆（用于更新与防重）
${relevantExisting || recentActive || '（暂无）'}

## 本次新增对话
${transcript}

## 输出 JSON 格式
{
  "deltas": [
    {
      "volume": "people | projects | preferences | assets | episodes",
      "action": "add | replace",
      "subject": "简短清晰的主体名（如：表弟小宇 / 饮食忌口 / 差旅预算）",
      "scope": "作用域（如 general / diet / travel_budget / purchase_budget / report_style）",
      "aliases": ["小宇", "表弟", "杭州"],
      "relation": "关联人或项目（无则空）",
      "fact": "高密度精确事实或决定",
      "constraint": "禁忌或约束（无则空）",
      "validFrom": "可选 YYYY-MM-DD",
      "validTo": "可选 YYYY-MM-DD（仅临时事实填写）",
      "importance": 0.6,
      "matchKeyword": "仅 replace 时可选旧关键词",
      "ref": "boss#turn_0001"
    }
  ],
  "userSketch": ""
}`;

    try {
      const res = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        maxTokens: 2800,
        preferFast: true,
      });

      if (this.disposed) return { processedTurns: 0, updatedEntries: 0 };
      const parsed = extractJson<{ deltas?: ExtractedMemoryDelta[]; userSketch?: string }>(res.content);
      if (!parsed) {
        console.warn(
          '[ShadowLibrarian] JSON parse failed; preserving checkpoint for retry. Raw:',
          res.content.slice(0, 300)
        );
        return { processedTurns: 0, updatedEntries: 0 };
      }

      const validDeltas: UpsertFactInput[] = [];
      if (Array.isArray(parsed.deltas)) {
        for (const d of parsed.deltas) {
          if (!VOLUME_NAMES.includes(d.volume)) continue;
          const subject = (d.subject || d.f || '').trim();
          const factText = (d.fact || d.a || '').trim();
          if (!subject || !factText) continue;
          if (
            /artifact_create|502 Bad Gateway|fetch failed|助手操作确认规则|服务边界|交付标准-调研类/i.test(
              `${subject} ${factText}`
            )
          ) {
            continue;
          }
          const rawRef = (d.ref || '').trim();
          const refCoord =
            rawRef.startsWith('boss#') || rawRef.startsWith('task_') || rawRef.startsWith('file:')
              ? rawRef
              : rawRef
                ? `boss#${rawRef}`
                : `boss#${batchTurns[0].turnId}`;
          validDeltas.push({
            volume: d.volume,
            action: d.action === 'replace' ? 'replace' : 'add',
            subject,
            scope: (d.scope || 'general').trim() || 'general',
            aliases: Array.isArray(d.aliases) ? d.aliases.map(String) : [],
            relation: (d.relation || d.r || '').trim(),
            factText,
            constraintText: (d.constraint || d.s || '').trim(),
            matchKeyword: d.matchKeyword,
            refCoord,
            validFrom: typeof d.validFrom === 'string' && d.validFrom.trim() ? d.validFrom.trim() : undefined,
            validTo: typeof d.validTo === 'string' && d.validTo.trim() ? d.validTo.trim() : undefined,
            importance: typeof d.importance === 'number' ? d.importance : undefined,
          });
        }
      }

      const nextSketch =
        typeof parsed.userSketch === 'string' && parsed.userSketch.trim().length >= 30
          ? parsed.userSketch.trim().slice(0, 480)
          : undefined;

      const { insertedFacts } = this.store.commitLibrarianBatch({
        deltas: validDeltas,
        userSketch: nextSketch,
        indexedSeq: latestSeq,
      });

      const touchedVolumes = new Set(validDeltas.map((d) => d.volume));
      for (const vol of touchedVolumes) {
        this.exportVolumeMarkdown(vol);
      }
      if (touchedVolumes.size > 0 || nextSketch) {
        this.exportRootMarkdown();
      }

      const commit = this.commitChanges(
        `librarian: indexed ${batchTurns.length} turns (+${validDeltas.length} memories)`
      );

      // Opportunistically compute optional vector embeddings in background
      if (insertedFacts.length > 0 && !this.disposed) {
        void this.backfillEmbeddingsForFacts(insertedFacts).catch(() => {});
      }

      if (allNewTurns.length > batchTurns.length && !this.disposed) {
        this.scheduleShadowLibrarian(1000);
      }

      return { processedTurns: batchTurns.length, updatedEntries: validDeltas.length, commit };
    } catch (err) {
      console.warn(
        '[ShadowLibrarian] failed (checkpoint preserved):',
        err instanceof Error ? err.message : err
      );
      return { processedTurns: 0, updatedEntries: 0 };
    }
  }

  recordTaskOutcomeToMemory(taskId: string, title: string, summary: string, artifacts: string[]): void {
    this.store.upsertFact({
      volume: 'projects',
      action: 'replace',
      subject: `调研与任务-${title}`,
      scope: `task_${taskId}`,
      aliases: [title],
      relation: artifacts.length > 0 ? `产出文件: ${artifacts.join(', ')}` : '无外部文件',
      factText: summary.replace(/\s+/g, ' ').slice(0, 260),
      constraintText: '',
      refCoord: `${taskId}#handover`,
    });
    this.exportVolumeMarkdown('projects');
    this.exportRootMarkdown();
    this.commitChanges(`task: archive outcome of ${taskId}`);
  }

  /**
   * P1-13: Scan an authorized local folder and update L1 assets in SQLite + Markdown.
   * Expands `~/` paths and gracefully skips macOS EACCES/EPERM directories with warnings.
   */
  indexLocalFolder(
    folderPath: string,
    maxFiles = 120
  ): { indexedCount: number; folder: string; sampleFiles: string[]; warnings?: string[] } {
    const resolved = path.resolve(expandHomePath(folderPath));
    let rootStat: fs.Stats;
    try {
      rootStat = fs.statSync(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(`无权访问目录 (${code}): ${resolved}`);
      }
      throw new Error(`目录不存在或不可访问: ${resolved}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`目标路径不是目录: ${resolved}`);
    }

    const ignored = new Set(['node_modules', '.git', 'dist', 'build', '.DS_Store', 'web/dist', '__pycache__']);
    const collected: Array<{ rel: string; full: string; size: number; ext: string; preview: string }> = [];
    const warnings: string[] = [];

    const walk = (dir: string) => {
      if (collected.length >= maxFiles) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
          const msg = `跳过无权限或不可读取目录 (${code}): ${dir}`;
          warnings.push(msg);
          console.warn(`[AociMemory] ${msg}`);
          return;
        }
        throw err;
      }

      for (const ent of entries) {
        if (collected.length >= maxFiles) break;
        if (ignored.has(ent.name) || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          let st: fs.Stats;
          try {
            st = fs.statSync(full);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
            if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
              warnings.push(`跳过不可访问文件 (${code}): ${full}`);
              continue;
            }
            throw err;
          }
          const ext = path.extname(ent.name).toLowerCase();
          let preview = '';
          if (['.md', '.txt', '.csv', '.json', '.ts', '.tsx', '.js', '.py'].includes(ext) && st.size < 512_000) {
            try {
              const head = fs
                .readFileSync(full, 'utf8')
                .split('\n')
                .slice(0, 6)
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim();
              preview = head.slice(0, 120);
            } catch {
              // ignore unreadable preview
            }
          }
          collected.push({
            rel: path.relative(resolved, full),
            full,
            size: st.size,
            ext: ext || 'file',
            preview,
          });
        }
      }
    };

    walk(resolved);

    for (const item of collected) {
      this.store.upsertFact({
        volume: 'assets',
        action: 'replace',
        subject: `本地文件: ${item.full}`,
        scope: 'local_file',
        aliases: [path.basename(item.full), item.rel],
        relation: `所属目录: ${resolved}`,
        factText: `类型=${item.ext}, 大小=${item.size}B${item.preview ? `, 摘要: ${item.preview}` : ''}`,
        constraintText: '仅限只读查阅，修改或移动需黄灯审批',
        refCoord: `file:${item.full}`,
      });
    }

    this.exportVolumeMarkdown('assets');
    this.commitChanges(`assets: indexed ${collected.length} files from ${resolved}`);
    return {
      indexedCount: collected.length,
      folder: resolved,
      sampleFiles: collected.slice(0, 8).map((c) => c.rel),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  searchVolumes(query: string): Array<{ layer: string; source: string; line: string }> {
    const q = query.trim();
    if (!q) return [];
    const hits: Array<{ layer: string; source: string; line: string }> = [];

    const recalled = this.store.autoRecall(q, { maxTokens: 1600 });
    for (const f of recalled.matchedFacts) {
      hits.push({
        layer: 'L1',
        source: `${f.volume}.vol.md`,
        line: `${f.subject} (${f.scope}): ${f.factText} [ref: ${f.refCoord}]`,
      });
    }

    const qLower = q.toLowerCase();
    for (const d of this.listDetails().slice(0, 20)) {
      const content = this.readDetail(d.name) || '';
      const idx = content.toLowerCase().indexOf(qLower);
      if (idx !== -1) {
        const snippet = content.slice(Math.max(0, idx - 60), idx + 140).replace(/\s+/g, ' ');
        hits.push({ layer: 'L2', source: d.name, line: snippet });
      }
      if (hits.length >= 15) break;
    }

    return hits.slice(0, 15);
  }

  getAllLayersSnapshot() {
    const volumes: Record<VolumeName, string> = {
      people: this.readVolume('people'),
      projects: this.readVolume('projects'),
      preferences: this.readVolume('preferences'),
      assets: this.readVolume('assets'),
      episodes: this.readVolume('episodes'),
    };
    const cp = this.store.getCheckpoint('boss');
    return {
      root: this.readRoot(),
      recap: this.readRecap(),
      volumes,
      details: this.listDetails(),
      history: this.getGitHistory(25),
      state: {
        lastIndexedBossSeq: cp.indexedSeq,
        lastCompactedBossSeq: cp.compactedSeq,
        lastUpdatedAt: cp.updatedAt,
      },
    };
  }
}
