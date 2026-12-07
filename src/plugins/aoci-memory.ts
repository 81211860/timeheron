import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Context, Service } from '@deepseek-ai/cordis';
import type { VolumeName } from '../types.js';
import { extractJson, todayDateStr } from '../utils/tokens.js';
import {
  SqliteMemoryStore,
  type AutoRecallResult,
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
}

const DEFAULT_USER_SKETCH =
  '实用主义的创造者，偏爱利落、自然、有分寸的沟通方式——不爱看啰嗦流程和系统黑话，重结果和真实体验。平时只跟大总管一人对话，交代过的细节希望自然记住、需要时能随时调出。';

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
      this.store.recordTurn(turn);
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
   */
  autoRecallForTurn(query: string, recentContext?: string, maxTokens = 1200): AutoRecallResult {
    return this.store.autoRecall(query, { recentContext, maxTokens });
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
    const fact = this.store.upsertFact(input);
    this.exportVolumeMarkdown(input.volume);
    this.exportRootMarkdown();
    return fact;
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
    const all = this.store.listFacts({ volume: vol, status: 'all', limit: 300 });
    const lines: string[] = [
      `# L1 ${VOLUME_TITLES[vol]}`,
      '',
      '> 格式说明：`- [F: 对象] | [R: 关联] | [A: 事实/结论] | [S: 禁忌/约束] | [ref: 原话坐标]`',
      '',
    ];
    for (const f of all.reverse()) {
      const scopeTag = f.scope && f.scope !== 'general' ? ` (${f.scope})` : '';
      const core = `- [F: ${f.subject}${scopeTag}] | [R: ${f.relation || '无'}] | [A: ${f.factText}] | [S: ${f.constraintText || '无'}] | [ref: ${f.refCoord || f.id}]`;
      if (f.status === 'superseded') {
        lines.push(`~~${core}~~ [已替换: ${f.updatedAt.slice(0, 10)}]`);
      } else {
        lines.push(core);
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

  rollbackToCommit(hash: string): { ok: boolean; newHead?: string; error?: string } {
    if (!/^[a-f0-9]{4,40}$/i.test(hash)) {
      return { ok: false, error: '无效的 Git 版本号' };
    }
    try {
      this.runGit(['checkout', hash, '--', 'root.aoci.md', 'volumes', 'episodic_recap.md']);
      // Re-sync SQLite active facts from rolled-back Markdown volumes
      const imported: UpsertFactInput[] = [];
      for (const vol of VOLUME_NAMES) {
        const raw = this.readVolume(vol);
        for (const line of raw.split('\n')) {
          if (!line.startsWith('- [F:')) continue;
          const m = line.match(
            /^- \[F:\s*(.*?)\]\s*\|\s*\[R:\s*(.*?)\]\s*\|\s*\[A:\s*(.*?)\]\s*\|\s*\[S:\s*(.*?)\]\s*\|\s*\[ref:\s*(.*?)\]/
          );
          if (!m) continue;
          const rawSubj = m[1].trim();
          const scopeMatch = rawSubj.match(/^(.*?)\s*\(([^)]+)\)$/);
          imported.push({
            volume: vol,
            subject: scopeMatch ? scopeMatch[1].trim() : rawSubj,
            scope: scopeMatch ? scopeMatch[2].trim() : 'general',
            relation: m[2].trim() === '无' ? '' : m[2].trim(),
            factText: m[3].trim(),
            constraintText: m[4].trim() === '无' ? '' : m[4].trim(),
            refCoord: m[5].trim(),
          });
        }
      }
      this.store.replaceAllActiveFacts(imported);
      const newHead = this.commitChanges(`rollback: restore AOCI memory tree to ${hash}`);
      return { ok: true, newHead: newHead || hash };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  scheduleShadowLibrarian(delayMs = 800): void {
    if (this.disposed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runShadowLibrarian();
    }, delayMs);
    this.debounceTimer.unref();
  }

  async flushLibrarian(): Promise<{ processedTurns: number; updatedEntries: number; commit?: string }> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    let result: { processedTurns: number; updatedEntries: number; commit?: string } = {
      processedTurns: 0,
      updatedEntries: 0,
    };
    this.librarianQueue = this.librarianQueue.then(async () => {
      result = await this.executeShadowLibrarian();
    });
    await this.librarianQueue;
    return result;
  }

  async runShadowLibrarian(): Promise<void> {
    this.librarianQueue = this.librarianQueue.then(async () => {
      await this.executeShadowLibrarian();
    });
    return this.librarianQueue;
  }

  private async executeShadowLibrarian(): Promise<{ processedTurns: number; updatedEntries: number; commit?: string }> {
    if (this.disposed) return { processedTurns: 0, updatedEntries: 0 };
    const cp = this.store.getCheckpoint('boss');
    // Process in bounded batches (max 14 turns per cycle) so large bursts never overflow Librarian context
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

    // Feed ONLY relevant existing active facts (recalled via SQLite index + latest 15 facts) — solves tail-blindness!
    const relevantExisting = this.store.autoRecall(transcript, { maxTokens: 1200 }).markdown;
    const recentActive = this.store
      .listFacts({ status: 'active', limit: 15 })
      .filter((f) => f.volume !== 'assets')
      .map((f) => `- [${f.volume}] ${f.subject} (scope=${f.scope}): ${f.factText} [ref:${f.refCoord}]`)
      .join('\n');

    const prompt = `你是「TimeHeron（时间鹤）私人助理」的隐形记忆整理员。
从下面新增对话中，精准提取关于**主人本人**值得长期记住的事实（人脉、个人偏好/忌口/习惯、不同用途的预算、长期项目、重要决定），写入结构化记忆库。

## 铁律
1. **绝不遗漏主人的真实细节**：哪怕主人顺口提了一句（如不吃香菜、表弟小宇在杭州做产品经理、出差预算 4500），都必须提取，并把关键称呼/人名/地名放进 \`aliases\` 数组方便日后零延迟自动联想。
2. **严禁污染记忆库**：
   - **绝不记录**助手的自我介绍、系统红黄绿安全规则、内部工具名（如 \`artifact_create\`）或网络 502 / 失败报错。
   - 仅当对话里有关于主人的新事实/新偏好/新进展时才输出；普通闲聊直接返回 \`{ "deltas": [], "userSketch": "" }\`。
3. **严格区分作用域（scope）**：比如差旅预算用 \`travel_budget\`，家庭采购预算用 \`purchase_budget\`，饮食忌口用 \`diet\`，报告风格用 \`report_style\`。修改旧数字时设 \`action: "replace"\` 并保持相同 \`subject\` 和 \`scope\`，绝不误覆盖别的预算。
4. **必须保留真实门牌号**：\`ref\` 严格从对话前缀复制 \`boss#turn_XXXX\`。
5. **动态人物小传（userSketch）**：如果发现了主人的重要长期特点/近况，可顺手把当前小传温柔自然地更新成一段 120~260 字的人话画像；若无需变动则留空字符串 \`""\`。
6. 只输出合法 JSON。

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
      });

      if (this.disposed) return { processedTurns: 0, updatedEntries: 0 };
      const parsed = extractJson<{ deltas?: ExtractedMemoryDelta[]; userSketch?: string }>(res.content);
      if (!parsed) {
        // CRITICAL: Never advance indexedSeq on JSON parse failure so the next run retries cleanly!
        console.warn('[ShadowLibrarian] JSON parse failed; preserving checkpoint for retry. Raw:', res.content.slice(0, 300));
        return { processedTurns: 0, updatedEntries: 0 };
      }

      const validDeltas: UpsertFactInput[] = [];
      if (Array.isArray(parsed.deltas)) {
        for (const d of parsed.deltas) {
          if (!VOLUME_NAMES.includes(d.volume)) continue;
          const subject = (d.subject || d.f || '').trim();
          const factText = (d.fact || d.a || '').trim();
          if (!subject || !factText) continue;
          // Hard guard against system noise leaking into personal memory
          if (/artifact_create|502 Bad Gateway|fetch failed|助手操作确认规则|服务边界|交付标准-调研类/i.test(`${subject} ${factText}`)) {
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
          });
        }
      }

      const nextSketch =
        typeof parsed.userSketch === 'string' && parsed.userSketch.trim().length >= 30
          ? parsed.userSketch.trim().slice(0, 480)
          : undefined;

      this.store.commitLibrarianBatch({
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

      // If more unindexed turns remain beyond this batch, schedule next batch smoothly
      if (allNewTurns.length > batchTurns.length && !this.disposed) {
        this.scheduleShadowLibrarian(1000);
      }

      return { processedTurns: batchTurns.length, updatedEntries: validDeltas.length, commit };
    } catch (err) {
      // CRITICAL: Never advance indexedSeq on LLM error so next cycle retries cleanly
      console.warn('[ShadowLibrarian] failed (checkpoint preserved):', err instanceof Error ? err.message : err);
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
   * Scan an authorized local folder and update L1 assets in SQLite + Markdown.
   */
  indexLocalFolder(folderPath: string, maxFiles = 120): { indexedCount: number; folder: string; sampleFiles: string[] } {
    const resolved = path.resolve(folderPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`目录不存在或不可访问: ${resolved}`);
    }

    const ignored = new Set(['node_modules', '.git', 'dist', 'build', '.DS_Store', 'web/dist']);
    const collected: Array<{ rel: string; full: string; size: number; ext: string; preview: string }> = [];

    const walk = (dir: string) => {
      if (collected.length >= maxFiles) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (collected.length >= maxFiles) break;
        if (ignored.has(ent.name) || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          const st = fs.statSync(full);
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
              // ignore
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

    // Also check L2 details for handover/research notes (bounded)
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
