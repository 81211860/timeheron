import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { SessionSummary, SessionTurn } from '../types.js';
import { estimateTokens, shortId } from '../utils/tokens.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionLogService;
  }
}

export interface SessionLogConfig {
  dataDir: string;
}

interface SessionMetaRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

interface CachedSessionTurns {
  turns: SessionTurn[];
  /** True when the cached array holds the full file from disk (not tail-truncated). */
  complete: boolean;
}

const MAX_CACHED_TURNS_TOTAL = 500;
const DEFAULT_BOSS_TITLE = '默认对话';

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * DSH-style append-only JSONL session logger (Layer L3 lossless archive)
 * with bounded LRU in-memory turn cache (<= 500 turns) and multi-session support.
 */
export class SessionLogService extends Service {
  private sessionsDir: string;
  private tasksDir: string;
  private metaPath: string;
  private locks = new Map<string, Promise<void>>();
  private seqCache = new Map<string, number>();
  // Bounded LRU cache keyed by sessionId (Map insertion order = recency)
  private turnsCache = new Map<string, CachedSessionTurns>();
  private cachedTurnCount = 0;
  private sessionMeta = new Map<string, SessionMetaRecord>();
  private turnListeners = new Set<(turn: SessionTurn) => void>();

  constructor(ctx: Context, public config: SessionLogConfig) {
    super(ctx, 'sessions');
    this.sessionsDir = path.join(config.dataDir, 'sessions');
    this.tasksDir = path.join(this.sessionsDir, 'tasks');
    this.metaPath = path.join(this.sessionsDir, 'sessions-meta.json');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.tasksDir, { recursive: true });
    this.loadSessionMeta();
  }

  onTurnAppended(fn: (turn: SessionTurn) => void): () => void {
    this.turnListeners.add(fn);
    return () => this.turnListeners.delete(fn);
  }

  // ============================================================================
  // Metadata Persistence (Multi-Session Support, 100% Compatible with 'boss')
  // ============================================================================

  private loadSessionMeta(): void {
    const now = new Date().toISOString();
    if (fs.existsSync(this.metaPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.metaPath, 'utf8')) as SessionMetaRecord[];
        if (Array.isArray(parsed)) {
          for (const rec of parsed) {
            if (rec && typeof rec.id === 'string' && rec.id.trim()) {
              this.sessionMeta.set(rec.id, {
                id: rec.id,
                title: String(rec.title || (rec.id === 'boss' ? DEFAULT_BOSS_TITLE : '新对话')),
                createdAt: rec.createdAt || now,
                updatedAt: rec.updatedAt || now,
              });
            }
          }
        }
      } catch {
        // Recover gracefully from corrupted metadata file
      }
    }

    // Always guarantee 'boss' exists
    if (!this.sessionMeta.has('boss')) {
      const bossFile = path.join(this.sessionsDir, 'boss.jsonl');
      let updatedAt = now;
      if (fs.existsSync(bossFile)) {
        try {
          updatedAt = fs.statSync(bossFile).mtime.toISOString();
        } catch {
          // ignore
        }
      }
      this.sessionMeta.set('boss', {
        id: 'boss',
        title: DEFAULT_BOSS_TITLE,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    // Discover any chat JSONL files present directly in sessionsDir
    try {
      for (const ent of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
        const id = ent.name.slice(0, -6);
        if (!id || this.sessionMeta.has(id)) continue;
        let mtime = now;
        try {
          mtime = fs.statSync(path.join(this.sessionsDir, ent.name)).mtime.toISOString();
        } catch {
          // ignore
        }
        this.sessionMeta.set(id, {
          id,
          title: id === 'boss' ? DEFAULT_BOSS_TITLE : `会话 ${id}`,
          createdAt: mtime,
          updatedAt: mtime,
        });
      }
    } catch {
      // ignore
    }

    this.saveSessionMeta();
  }

  private saveSessionMeta(): void {
    const list = Array.from(this.sessionMeta.values());
    writeFileAtomic(this.metaPath, JSON.stringify(list, null, 2));
  }

  private isChatSession(sessionId: string): boolean {
    if (sessionId === 'boss') return true;
    if (sessionId.startsWith('task_')) return false;
    if (this.sessionMeta.has(sessionId) || sessionId.startsWith('chat_')) return true;
    const directFile = path.join(this.sessionsDir, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}.jsonl`);
    return fs.existsSync(directFile);
  }

  private getFilePath(sessionId: string): string {
    if (sessionId === 'boss') {
      return path.join(this.sessionsDir, 'boss.jsonl');
    }
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (this.isChatSession(sessionId)) {
      return path.join(this.sessionsDir, `${safe}.jsonl`);
    }
    return path.join(this.tasksDir, `${safe}.jsonl`);
  }

  // ============================================================================
  // Bounded LRU Cache Helpers (<= 500 turns in memory)
  // ============================================================================

  private touchCache(sessionId: string): CachedSessionTurns | undefined {
    const entry = this.turnsCache.get(sessionId);
    if (!entry) return undefined;
    // Refresh recency in Map order
    this.turnsCache.delete(sessionId);
    this.turnsCache.set(sessionId, entry);
    return entry;
  }

  private setCacheEntry(sessionId: string, turns: SessionTurn[], complete: boolean): void {
    const existing = this.turnsCache.get(sessionId);
    if (existing) {
      this.cachedTurnCount -= existing.turns.length;
      this.turnsCache.delete(sessionId);
    }

    let stored = turns;
    let isComplete = complete;
    if (stored.length > MAX_CACHED_TURNS_TOTAL) {
      stored = stored.slice(stored.length - MAX_CACHED_TURNS_TOTAL);
      isComplete = false;
    } else {
      stored = [...stored];
    }

    this.turnsCache.set(sessionId, { turns: stored, complete: isComplete });
    this.cachedTurnCount += stored.length;
    this.evictCacheIfNeeded(sessionId);
  }

  private evictCacheIfNeeded(protectedSessionId?: string): void {
    while (this.cachedTurnCount > MAX_CACHED_TURNS_TOTAL && this.turnsCache.size > 1) {
      let victimKey: string | undefined;
      for (const k of this.turnsCache.keys()) {
        if (k !== protectedSessionId) {
          victimKey = k;
          break;
        }
      }
      if (!victimKey) break;
      const victim = this.turnsCache.get(victimKey);
      if (victim) {
        this.cachedTurnCount -= victim.turns.length;
      }
      this.turnsCache.delete(victimKey);
    }

    // If a single session alone exceeds budget, trim its oldest cached turns
    if (this.cachedTurnCount > MAX_CACHED_TURNS_TOTAL) {
      for (const [k, entry] of this.turnsCache.entries()) {
        if (entry.turns.length > MAX_CACHED_TURNS_TOTAL) {
          const drop = entry.turns.length - MAX_CACHED_TURNS_TOTAL;
          entry.turns.splice(0, drop);
          entry.complete = false;
          this.cachedTurnCount -= drop;
          this.turnsCache.set(k, entry);
        }
      }
    }
  }

  private clearCacheEntry(sessionId: string): void {
    const existing = this.turnsCache.get(sessionId);
    if (existing) {
      this.cachedTurnCount -= existing.turns.length;
      this.turnsCache.delete(sessionId);
    }
  }

  private readTurnsFromDisk(sessionId: string): SessionTurn[] {
    const file = this.getFilePath(sessionId);
    if (!fs.existsSync(file)) return [];
    let raw = '';
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const turns: SessionTurn[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        turns.push(JSON.parse(trimmed) as SessionTurn);
      } catch {
        // Ignore malformed trailing line if any
      }
    }
    if (turns.length > 0) {
      this.seqCache.set(sessionId, turns[turns.length - 1].seq);
    }
    return turns;
  }

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(sessionId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  readAll(sessionId: string): SessionTurn[] {
    const cached = this.touchCache(sessionId);
    if (cached && cached.complete) {
      return [...cached.turns];
    }
    const turns = this.readTurnsFromDisk(sessionId);
    this.setCacheEntry(sessionId, turns, turns.length <= MAX_CACHED_TURNS_TOTAL);
    return turns;
  }

  async appendTurn(
    sessionId: string,
    partial: Omit<SessionTurn, 'turnId' | 'seq' | 'timestamp' | 'sessionId' | 'tokensEstimate'>
  ): Promise<SessionTurn> {
    return this.withLock(sessionId, async () => {
      let cached = this.touchCache(sessionId);
      let lastSeq = this.seqCache.get(sessionId);
      if (lastSeq === undefined) {
        const diskTurns = cached?.complete ? cached.turns : this.readTurnsFromDisk(sessionId);
        lastSeq = diskTurns.length > 0 ? diskTurns[diskTurns.length - 1].seq : 0;
        if (!cached) {
          this.setCacheEntry(sessionId, diskTurns, diskTurns.length <= MAX_CACHED_TURNS_TOTAL);
          cached = this.touchCache(sessionId);
        }
      }

      const seq = lastSeq + 1;
      const turnId = `turn_${String(seq).padStart(4, '0')}`;
      const nowIso = new Date().toISOString();
      const turn: SessionTurn = {
        ...partial,
        turnId,
        seq,
        timestamp: nowIso,
        sessionId,
        tokensEstimate: estimateTokens(partial.content),
      };

      const file = this.getFilePath(sessionId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(turn) + '\n', 'utf8');
      this.seqCache.set(sessionId, seq);

      if (cached) {
        cached.turns.push(turn);
        this.cachedTurnCount += 1;
        this.evictCacheIfNeeded(sessionId);
      } else {
        this.setCacheEntry(sessionId, [turn], seq === 1);
      }

      // Update chat session metadata (timestamp + auto-title for newly created unnamed chats)
      if (this.isChatSession(sessionId)) {
        const meta = this.sessionMeta.get(sessionId);
        if (meta) {
          meta.updatedAt = nowIso;
          if (
            sessionId !== 'boss' &&
            (meta.title === '新对话' || !meta.title.trim()) &&
            partial.role === 'user' &&
            partial.content.trim()
          ) {
            meta.title = partial.content.trim().replace(/\s+/g, ' ').slice(0, 28);
          }
          this.saveSessionMeta();
        } else {
          this.sessionMeta.set(sessionId, {
            id: sessionId,
            title:
              sessionId === 'boss'
                ? DEFAULT_BOSS_TITLE
                : partial.content.trim().replace(/\s+/g, ' ').slice(0, 28) || '新对话',
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          this.saveSessionMeta();
        }
      }

      for (const fn of this.turnListeners) {
        try {
          fn(turn);
        } catch {
          // Listener failure must never break session persistence
        }
      }
      return turn;
    });
  }

  getTurnsAfter(sessionId: string, afterSeq: number): SessionTurn[] {
    const cached = this.touchCache(sessionId);
    if (cached && (cached.complete || (cached.turns.length > 0 && cached.turns[0].seq <= afterSeq + 1))) {
      return cached.turns.filter((t) => t.seq > afterSeq);
    }
    return this.readAll(sessionId).filter((t) => t.seq > afterSeq);
  }

  readRange(sessionId: string, fromSeq: number, toSeq: number): SessionTurn[] {
    const cached = this.touchCache(sessionId);
    if (cached && (cached.complete || (cached.turns.length > 0 && cached.turns[0].seq <= fromSeq))) {
      return cached.turns.filter((t) => t.seq >= fromSeq && t.seq <= toSeq);
    }
    return this.readAll(sessionId).filter((t) => t.seq >= fromSeq && t.seq <= toSeq);
  }

  getRecentTurns(sessionId: string, limit = 40): SessionTurn[] {
    const cached = this.touchCache(sessionId);
    if (cached && (cached.complete || cached.turns.length >= limit)) {
      const arr = cached.turns;
      return arr.length <= limit ? [...arr] : arr.slice(arr.length - limit);
    }
    const all = this.readAll(sessionId);
    if (all.length <= limit) return all;
    return all.slice(all.length - limit);
  }

  // ============================================================================
  // UX-1: Multi-Session CRUD, Search, Truncate (Regenerate/Edit) & Markdown Export
  // ============================================================================

  listSessions(): SessionSummary[] {
    // Ensure 'boss' is always present
    if (!this.sessionMeta.has('boss')) {
      const now = new Date().toISOString();
      this.sessionMeta.set('boss', {
        id: 'boss',
        title: DEFAULT_BOSS_TITLE,
        createdAt: now,
        updatedAt: now,
      });
    }

    const summaries: SessionSummary[] = [];
    for (const meta of this.sessionMeta.values()) {
      const turns = this.readAll(meta.id);
      const lastReadable = [...turns]
        .reverse()
        .find((t) => (t.role === 'user' || t.role === 'assistant') && t.content.trim().length > 0);
      const updatedAt = lastReadable?.timestamp || meta.updatedAt;
      const preview = lastReadable
        ? lastReadable.content.replace(/\s+/g, ' ').trim().slice(0, 100)
        : undefined;
      summaries.push({
        id: meta.id,
        title: meta.title,
        updatedAt,
        turnCount: turns.length,
        ...(preview ? { preview } : {}),
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  createSession(title?: string): SessionSummary {
    const id = shortId('chat');
    const now = new Date().toISOString();
    const cleanTitle = title?.trim() || '新对话';
    const meta: SessionMetaRecord = {
      id,
      title: cleanTitle,
      createdAt: now,
      updatedAt: now,
    };
    this.sessionMeta.set(id, meta);
    this.saveSessionMeta();

    const file = this.getFilePath(id);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, '', 'utf8');
    }
    this.setCacheEntry(id, [], true);
    this.seqCache.set(id, 0);

    return {
      id,
      title: cleanTitle,
      updatedAt: now,
      turnCount: 0,
    };
  }

  renameSession(sessionId: string, title: string): boolean {
    const cleanTitle = title.trim();
    if (!cleanTitle) return false;
    const meta = this.sessionMeta.get(sessionId);
    if (!meta) return false;
    meta.title = cleanTitle.slice(0, 80);
    meta.updatedAt = new Date().toISOString();
    this.saveSessionMeta();
    return true;
  }

  deleteSession(sessionId: string): boolean {
    if (sessionId === 'boss') {
      // Protect 'boss': clear turns while keeping the default session entry intact
      const file = this.getFilePath('boss');
      if (fs.existsSync(file)) {
        writeFileAtomic(file, '');
      }
      this.clearCacheEntry('boss');
      this.setCacheEntry('boss', [], true);
      this.seqCache.set('boss', 0);
      const meta = this.sessionMeta.get('boss');
      if (meta) {
        meta.updatedAt = new Date().toISOString();
        this.saveSessionMeta();
      }
      return true;
    }

    const meta = this.sessionMeta.get(sessionId);
    const file = this.getFilePath(sessionId);
    if (!meta && !fs.existsSync(file)) {
      return false;
    }

    this.sessionMeta.delete(sessionId);
    this.clearCacheEntry(sessionId);
    this.seqCache.delete(sessionId);
    if (fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore unlink errors
      }
    }
    this.saveSessionMeta();
    return true;
  }

  searchTurns(query: string, sessionId?: string, limit = 30): SessionTurn[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const cap = Math.max(1, Math.min(200, limit));
    const sessionIds = sessionId ? [sessionId] : this.listSessions().map((s) => s.id);
    const matched: SessionTurn[] = [];

    for (const sid of sessionIds) {
      const turns = this.readAll(sid);
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        const hay = `${t.content}\n${t.reasoning || ''}`.toLowerCase();
        if (hay.includes(q)) {
          matched.push(t);
          if (matched.length >= cap) return matched;
        }
      }
    }
    return matched;
  }

  truncateFromTurn(sessionId: string, turnId: string): number {
    const all = this.readAll(sessionId);
    if (all.length === 0) return 0;

    const cleanTarget = turnId.trim();
    const numericSeq = /^\d+$/.test(cleanTarget) ? parseInt(cleanTarget, 10) : -1;
    const idx = all.findIndex(
      (t) => t.turnId === cleanTarget || (numericSeq > 0 && t.seq === numericSeq)
    );
    if (idx === -1) return 0;

    const kept = all.slice(0, idx);
    const removedCount = all.length - kept.length;
    const file = this.getFilePath(sessionId);
    const serialized = kept.map((t) => JSON.stringify(t)).join('\n') + (kept.length > 0 ? '\n' : '');
    writeFileAtomic(file, serialized);

    this.setCacheEntry(sessionId, kept, kept.length <= MAX_CACHED_TURNS_TOTAL);
    this.seqCache.set(sessionId, kept.length > 0 ? kept[kept.length - 1].seq : 0);

    const meta = this.sessionMeta.get(sessionId);
    if (meta) {
      meta.updatedAt = new Date().toISOString();
      this.saveSessionMeta();
    }

    return removedCount;
  }

  exportSessionMarkdown(sessionId = 'boss'): string {
    const meta = this.sessionMeta.get(sessionId);
    const title = meta?.title || (sessionId === 'boss' ? DEFAULT_BOSS_TITLE : sessionId);
    const turns = this.readAll(sessionId);

    const roleLabel = (role: SessionTurn['role']): string => {
      switch (role) {
        case 'user':
          return '用户';
        case 'assistant':
          return 'TimeHeron';
        case 'tool':
          return '工具输出';
        case 'system_notice':
          return '系统通知';
      }
    };

    const lines: string[] = [
      `# ${title}`,
      '',
      `- 会话 ID：\`${sessionId}\``,
      `- 导出时间：${new Date().toISOString()}`,
      `- 消息条数：${turns.length}`,
      '',
      '---',
      '',
    ];

    if (turns.length === 0) {
      lines.push('（当前会话暂无消息记录）');
      return lines.join('\n');
    }

    for (const t of turns) {
      lines.push(`## ${roleLabel(t.role)} · \`${t.turnId}\` (${t.timestamp})`);
      lines.push('');
      if (t.reasoning && t.reasoning.trim()) {
        lines.push('<details>');
        lines.push('<summary>思考过程</summary>');
        lines.push('');
        lines.push(t.reasoning.trim());
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      lines.push(t.content || '');
      lines.push('');
      lines.push('---');
      lines.push('');
    }

    return lines.join('\n');
  }

  // ============================================================================
  // Selective Reading & Legacy Task Log Helpers
  // ============================================================================

  /**
   * Selective Reading lookup by ref format:
   * - boss#turn_0007 or boss#7
   * - task_xxx#turn_0003 or task_xxx#step_3
   */
  lookupRef(ref: string, windowRadius = 2): { found: boolean; ref: string; turns: SessionTurn[]; note?: string } {
    const cleaned = ref.replace(/^\[?ref:\s*/i, '').replace(/\]$/, '').trim();
    const hashIdx = cleaned.indexOf('#');
    if (hashIdx === -1) {
      return { found: false, ref: cleaned, turns: [], note: 'Invalid ref format; expected sessionId#turn_XXXX' };
    }
    const sessionId = cleaned.slice(0, hashIdx).trim();
    const target = cleaned.slice(hashIdx + 1).trim();

    let seqNum = -1;
    const numMatch = target.match(/(\d+)/);
    if (numMatch) {
      seqNum = parseInt(numMatch[1], 10);
    }

    const all = this.readAll(sessionId);
    if (all.length === 0) {
      return { found: false, ref: cleaned, turns: [], note: `No session log found for ${sessionId}` };
    }

    const matched = all.find((t) => t.turnId === target || (seqNum > 0 && t.seq === seqNum));
    if (!matched) {
      return { found: false, ref: cleaned, turns: [], note: `未找到对应门牌号：${cleaned}` };
    }

    const minSeq = Math.max(1, matched.seq - windowRadius);
    const maxSeq = matched.seq + windowRadius;
    const slice = all.filter((t) => t.seq >= minSeq && t.seq <= maxSeq);
    return { found: true, ref: `${sessionId}#${matched.turnId}`, turns: slice };
  }

  searchLogs(query: string, limit = 15): Array<{ sessionId: string; turnId: string; seq: number; timestamp: string; role: string; snippet: string }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const results: Array<{ sessionId: string; turnId: string; seq: number; timestamp: string; role: string; snippet: string }> = [];

    const sessionIds = new Set<string>(['boss', ...this.listSessions().map((s) => s.id)]);
    if (fs.existsSync(this.tasksDir)) {
      for (const f of fs.readdirSync(this.tasksDir)) {
        if (f.endsWith('.jsonl')) {
          sessionIds.add(f.slice(0, -6));
        }
      }
    }

    for (const sid of sessionIds) {
      const turns = this.readAll(sid);
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        const idx = t.content.toLowerCase().indexOf(q);
        if (idx !== -1) {
          const start = Math.max(0, idx - 80);
          const end = Math.min(t.content.length, idx + q.length + 140);
          results.push({
            sessionId: sid,
            turnId: t.turnId,
            seq: t.seq,
            timestamp: t.timestamp,
            role: t.role,
            snippet: (start > 0 ? '...' : '') + t.content.slice(start, end) + (end < t.content.length ? '...' : ''),
          });
          if (results.length >= limit) return results;
        }
      }
    }
    return results;
  }

  listTaskSessionIds(): string[] {
    if (!fs.existsSync(this.tasksDir)) return [];
    return fs
      .readdirSync(this.tasksDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -6));
  }
}
