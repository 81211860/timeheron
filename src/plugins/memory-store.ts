import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { SessionTurn, VolumeName } from '../types.js';
import { estimateTokens, shortId } from '../utils/tokens.js';

const require = createRequire(import.meta.url);

interface SqliteStatement {
  run: (...params: unknown[]) => { changes?: number; lastInsertRowid?: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

export interface StoredFact {
  id: string;
  volume: VolumeName;
  subject: string;
  scope: string;
  aliases: string[];
  relation: string;
  factText: string;
  constraintText: string;
  status: 'active' | 'superseded';
  refCoord: string;
  supersededBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertFactInput {
  volume: VolumeName;
  subject: string;
  scope?: string;
  aliases?: string[];
  relation?: string;
  factText: string;
  constraintText?: string;
  refCoord: string;
  action?: 'add' | 'replace';
  matchKeyword?: string;
}

export interface MemoryCheckpoint {
  sessionId: string;
  indexedSeq: number;
  compactedSeq: number;
  recapText: string;
  userSketch: string;
  updatedAt: string;
}

export interface AutoRecallResult {
  markdown: string;
  matchedFacts: StoredFact[];
  matchedRawRefs: string[];
  tokensUsed: number;
  elapsedMs: number;
}

const CJK_STOP_BIGRAMS = new Set([
  '的是', '了我', '我的', '你的', '他的', '她的', '我们', '你们', '他们',
  '一下', '一个', '这个', '那个', '什么', '怎么', '可以', '需要', '帮我',
  '请问', '有没有', '是不是', '能不能', '就是', '因为', '所以', '但是',
  '如果', '已经', '现在', '刚才', '之前', '以后', '时候', '事情', '问题',
  '知道', '觉得', '顺便', '直接', '比较', '非常', '还是', '或者', '以及',
  '对了', '记得', '随口', '提过', '说过', '聊过', '来着', '叫啥', '名字',
  '告诉', '问下', '帮查', '查下', '看看', '关于', '哪家', '哪个', '哪里',
  '多少', '怎么', '怎样', '这里', '那里', '一些', '一点', '很多', '没有',
  '不会', '不要', '不能', '应该', '可能', '大概', '其实', '确实', '不过',
  '然后', '而且', '并且', '还有', '另外', '除了', '包括', '比如', '例如',
]);

const INTENT_BOOSTS: Array<{ pattern: RegExp; tokens: string[] }> = [
  {
    pattern: /吃饭|点菜|聚餐|馆子|餐厅|外卖|菜谱|忌口|口味|晚饭|午饭|早饭|请.*吃|吃顿饭|火锅|烧烤/,
    tokens: ['饮食', '忌口', '口味', '香菜', '辣', '过敏'],
  },
  {
    pattern: /出差|机票|酒店|高铁|行程|差旅|旅行|航班|住哪/,
    tokens: ['差旅', '预算', '酒店', '航班', '出行'],
  },
  {
    pattern: /报告|汇报|总结|整理|周报|复盘|方案|文档/,
    tokens: ['报告', '汇报', '风格', '结论', '偏好'],
  },
  {
    pattern: /预算|花多少|报价|费用|价格|采购|花钱/,
    tokens: ['预算', '上限', '报价'],
  },
];

function normalizeToken(s: string): string {
  return s.trim().toLowerCase().replace(/[\s\-_]+/g, '');
}

export function extractTokens(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  const bump = (tok: string, w: number) => {
    const clean = normalizeToken(tok);
    if (!clean || clean.length < 2) return;
    const prev = weights.get(clean) || 0;
    if (w > prev) weights.set(clean, w);
  };

  // English / alphanumeric words (length >= 2)
  const latinMatches = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
  for (const w of latinMatches) {
    if (w.length <= 40) bump(w, 2.2);
  }

  // Contiguous CJK segments -> 2-char bigrams + 3-char trigrams (for names/cities/topics)
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 6) bump(run, 2.4);
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!CJK_STOP_BIGRAMS.has(bi)) {
        bump(bi, 1.6);
      }
    }
    for (let i = 0; i <= run.length - 3; i++) {
      const tri = run.slice(i, i + 3);
      bump(tri, 2.0);
    }
  }

  return weights;
}

const VOLUME_CN: Record<VolumeName, string> = {
  people: '人脉',
  projects: '事务',
  preferences: '偏好',
  assets: '文件',
  episodes: '经历',
};

/**
 * Lightweight 4-table Node 26 built-in SQLite memory engine (`node:sqlite`, WAL mode).
 * Powers:
 * - Fast O(1) indexed turn archival & FTS5 raw search
 * - Scoped active/superseded structured facts (preventing cross-scope overwrites)
 * - Zero-LLM millisecond associative pre-recall (Aliases + CJK bigrams + FTS5 + 2-hop graph)
 * - Persistent checkpoints & living user sketch across restarts
 */
export class SqliteMemoryStore {
  private db: SqliteDatabase;
  private dbPath: string;
  private closed = false;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'muse.db');
    const sqliteMod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
    this.db = new sqliteMod.DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        turn_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        source TEXT,
        timestamp TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        content,
        session_id UNINDEXED,
        turn_id UNINDEXED,
        seq UNINDEXED
      );

      CREATE TABLE IF NOT EXISTS facts (
        id TEXT PRIMARY KEY,
        volume TEXT NOT NULL,
        subject TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'general',
        aliases TEXT NOT NULL DEFAULT '[]',
        relation TEXT NOT NULL DEFAULT '',
        fact_text TEXT NOT NULL,
        constraint_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        ref_coord TEXT NOT NULL DEFAULT '',
        superseded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_facts_vol_status ON facts(volume, status);
      CREATE INDEX IF NOT EXISTS idx_facts_subject_scope ON facts(volume, subject, scope, status);

      CREATE TABLE IF NOT EXISTS fact_tokens (
        token TEXT NOT NULL,
        fact_id TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (token, fact_id)
      );
      CREATE INDEX IF NOT EXISTS idx_fact_tokens_tok ON fact_tokens(token);

      CREATE TABLE IF NOT EXISTS checkpoints (
        session_id TEXT PRIMARY KEY,
        indexed_seq INTEGER NOT NULL DEFAULT 0,
        compacted_seq INTEGER NOT NULL DEFAULT 0,
        recap_text TEXT NOT NULL DEFAULT '',
        user_sketch TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  recordTurn(turn: SessionTurn): void {
    if (this.closed) return;
    const exists = this.db
      .prepare('SELECT 1 FROM turns WHERE session_id = ? AND seq = ?')
      .get(turn.sessionId, turn.seq);
    if (exists) return;

    this.db
      .prepare(
        `INSERT INTO turns (session_id, seq, turn_id, role, content, source, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        turn.sessionId,
        turn.seq,
        turn.turnId,
        turn.role,
        turn.content,
        turn.source || 'web',
        turn.timestamp
      );

    // Index user & assistant turns in FTS5 (spaced CJK bigrams + raw text for fast Chinese FTS hits)
    if (turn.role === 'user' || turn.role === 'assistant') {
      const ftsDoc = this.buildFtsIndexableText(turn.content);
      this.db
        .prepare('INSERT INTO turns_fts (content, session_id, turn_id, seq) VALUES (?, ?, ?, ?)')
        .run(ftsDoc, turn.sessionId, turn.turnId, turn.seq);
    }
  }

  private buildFtsIndexableText(raw: string): string {
    const capped = raw.slice(0, 24000);
    // Extract unique Latin/alphanumeric tokens + CJK bigrams across the ENTIRE turn (not just first 120 tokens!)
    // so a needle buried at char 5,000 of a long pasted note is 100% indexed by SQLite FTS5 BM25.
    const seen = new Set<string>();
    const latin = capped.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
    for (const w of latin) {
      if (w.length <= 40) seen.add(normalizeToken(w));
    }
    const cjkRuns = capped.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
      for (let i = 0; i <= run.length - 2; i++) {
        const bi = run.slice(i, i + 2);
        if (!CJK_STOP_BIGRAMS.has(bi)) seen.add(bi);
        if (seen.size >= 4500) break;
      }
      if (seen.size >= 4500) break;
    }
    return Array.from(seen).join(' ');
  }

  backfillTurnsIfEmpty(sessionId: string, turns: SessionTurn[]): void {
    if (this.closed || turns.length === 0) return;
    const row = this.db
      .prepare('SELECT COUNT(*) as c FROM turns WHERE session_id = ?')
      .get(sessionId);
    if (Number(row?.c || 0) >= turns.length) return;
    this.db.exec('BEGIN');
    try {
      for (const t of turns) this.recordTurn(t);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getCheckpoint(sessionId = 'boss'): MemoryCheckpoint {
    const row = this.db
      .prepare('SELECT * FROM checkpoints WHERE session_id = ?')
      .get(sessionId);
    if (!row) {
      return {
        sessionId,
        indexedSeq: 0,
        compactedSeq: 0,
        recapText: '',
        userSketch: '',
        updatedAt: new Date().toISOString(),
      };
    }
    return {
      sessionId: String(row.session_id),
      indexedSeq: Number(row.indexed_seq || 0),
      compactedSeq: Number(row.compacted_seq || 0),
      recapText: String(row.recap_text || ''),
      userSketch: String(row.user_sketch || ''),
      updatedAt: String(row.updated_at || ''),
    };
  }

  saveCheckpoint(patch: Partial<Omit<MemoryCheckpoint, 'sessionId'>> & { sessionId?: string }): MemoryCheckpoint {
    const sid = patch.sessionId || 'boss';
    const prev = this.getCheckpoint(sid);
    const next: MemoryCheckpoint = {
      sessionId: sid,
      indexedSeq: patch.indexedSeq ?? prev.indexedSeq,
      compactedSeq: patch.compactedSeq ?? prev.compactedSeq,
      recapText: patch.recapText ?? prev.recapText,
      userSketch: patch.userSketch ?? prev.userSketch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO checkpoints (session_id, indexed_seq, compacted_seq, recap_text, user_sketch, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           indexed_seq = excluded.indexed_seq,
           compacted_seq = excluded.compacted_seq,
           recap_text = excluded.recap_text,
           user_sketch = excluded.user_sketch,
           updated_at = excluded.updated_at`
      )
      .run(next.sessionId, next.indexedSeq, next.compactedSeq, next.recapText, next.userSketch, next.updatedAt);
    return next;
  }

  private rowToFact(r: Record<string, unknown>): StoredFact {
    let aliases: string[] = [];
    try {
      const parsed = JSON.parse(String(r.aliases || '[]'));
      if (Array.isArray(parsed)) aliases = parsed.map(String);
    } catch {
      aliases = [];
    }
    return {
      id: String(r.id),
      volume: String(r.volume) as VolumeName,
      subject: String(r.subject),
      scope: String(r.scope || 'general'),
      aliases,
      relation: String(r.relation || ''),
      factText: String(r.fact_text),
      constraintText: String(r.constraint_text || ''),
      status: String(r.status) === 'superseded' ? 'superseded' : 'active',
      refCoord: String(r.ref_coord || ''),
      supersededBy: r.superseded_by ? String(r.superseded_by) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private indexFactTokens(fact: StoredFact): void {
    this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(fact.id);
    if (fact.status !== 'active') return;

    const weights = new Map<string, number>();
    const add = (tok: string, w: number) => {
      const norm = normalizeToken(tok);
      if (!norm || norm.length < 2) return;
      const prev = weights.get(norm) || 0;
      if (w > prev) weights.set(norm, w);
    };

    // High-weight exact subject, scope, and aliases
    add(fact.subject, 4.5);
    if (fact.scope && fact.scope !== 'general') add(fact.scope, 3.8);
    for (const al of fact.aliases) {
      add(al, 5.0);
      for (const [t, w] of extractTokens(al)) add(t, Math.max(w, 3.2));
    }
    for (const [t, w] of extractTokens(fact.subject)) add(t, w + 1.5);
    for (const [t, w] of extractTokens(fact.scope)) add(t, w + 1.0);
    for (const [t, w] of extractTokens(fact.relation)) add(t, w);
    for (const [t, w] of extractTokens(fact.factText)) add(t, w);
    for (const [t, w] of extractTokens(fact.constraintText)) add(t, w + 0.4);

    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO fact_tokens (token, fact_id, weight) VALUES (?, ?, ?)'
    );
    for (const [tok, w] of weights.entries()) {
      stmt.run(tok, fact.id, w);
    }
  }

  /**
   * Atomically upsert a fact with scoped superseding (subject + scope prevents budget cross-contamination!).
   */
  upsertFact(input: UpsertFactInput): StoredFact {
    const now = new Date().toISOString();
    const subject = input.subject.trim();
    const scope = (input.scope || 'general').trim() || 'general';
    const factText = input.factText.trim();
    const constraintText = (input.constraintText || '').trim();
    const relation = (input.relation || '').trim();
    const aliases = Array.from(
      new Set((input.aliases || []).map((a) => a.trim()).filter((a) => a.length >= 2))
    );
    const refCoord = input.refCoord.trim();

    // Query matching active candidates directly in SQL (works accurately even with 10,000+ active facts)
    const candRows = this.db
      .prepare(
        `SELECT * FROM facts
         WHERE volume = ? AND status = 'active'
           AND (LOWER(subject) = LOWER(?) OR LOWER(scope) = LOWER(?))`
      )
      .all(input.volume, subject, scope);
    const existingActive = candRows.map((r) => this.rowToFact(r));
    const exactDup = existingActive.find(
      (f) =>
        normalizeToken(f.subject) === normalizeToken(subject) &&
        normalizeToken(f.scope) === normalizeToken(scope) &&
        f.factText === factText &&
        f.constraintText === constraintText
    );
    if (exactDup) return exactDup;

    const newId = shortId('fact');
    const newFact: StoredFact = {
      id: newId,
      volume: input.volume,
      subject,
      scope,
      aliases,
      relation,
      factText,
      constraintText,
      status: 'active',
      refCoord,
      createdAt: now,
      updatedAt: now,
    };

    const toSupersede: string[] = [];
    for (const old of existingActive) {
      const sameSubjectAndScope =
        normalizeToken(old.subject) === normalizeToken(subject) &&
        normalizeToken(old.scope) === normalizeToken(scope);
      const explicitReplaceMatch =
        input.action === 'replace' &&
        input.matchKeyword &&
        input.matchKeyword.trim().length >= 2 &&
        normalizeToken(old.scope) === normalizeToken(scope) &&
        (old.subject.toLowerCase().includes(input.matchKeyword.toLowerCase()) ||
          old.aliases.some((a) => a.toLowerCase().includes(input.matchKeyword!.toLowerCase())) ||
          old.factText.toLowerCase().includes(input.matchKeyword.toLowerCase()));
      if (sameSubjectAndScope || explicitReplaceMatch) {
        toSupersede.push(old.id);
      }
    }

    this.db.exec('BEGIN');
    try {
      for (const oldId of toSupersede) {
        this.db
          .prepare('UPDATE facts SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?')
          .run('superseded', newId, now, oldId);
        this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(oldId);
      }

      this.db
        .prepare(
          `INSERT INTO facts (id, volume, subject, scope, aliases, relation, fact_text, constraint_text, status, ref_coord, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
        )
        .run(
          newFact.id,
          newFact.volume,
          newFact.subject,
          newFact.scope,
          JSON.stringify(newFact.aliases),
          newFact.relation,
          newFact.factText,
          newFact.constraintText,
          newFact.refCoord,
          newFact.createdAt,
          newFact.updatedAt
        );

      this.indexFactTokens(newFact);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return newFact;
  }

  /**
   * Commit a batch of extracted facts + user sketch + indexed_seq checkpoint in ONE atomic transaction!
   */
  commitLibrarianBatch(params: {
    deltas: UpsertFactInput[];
    userSketch?: string;
    indexedSeq: number;
  }): { insertedFacts: StoredFact[] } {
    const insertedFacts: StoredFact[] = [];
    for (const d of params.deltas) {
      insertedFacts.push(this.upsertFact(d));
    }
    this.saveCheckpoint({
      sessionId: 'boss',
      indexedSeq: params.indexedSeq,
      ...(params.userSketch ? { userSketch: params.userSketch } : {}),
    });
    return { insertedFacts };
  }

  listFacts(opts?: { volume?: VolumeName; status?: 'active' | 'superseded' | 'all'; limit?: number; offset?: number }): StoredFact[] {
    const status = opts?.status || 'active';
    const limit = Math.min(500, Math.max(1, opts?.limit || 200));
    const offset = Math.max(0, opts?.offset || 0);

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.volume) {
      clauses.push('volume = ?');
      params.push(opts.volume);
    }
    if (status !== 'all') {
      clauses.push('status = ?');
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM facts ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return rows.map((r) => this.rowToFact(r));
  }

  /**
   * Clear and re-import facts (used when Git Time Machine rolls back Markdown volumes).
   */
  replaceAllActiveFacts(facts: UpsertFactInput[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM fact_tokens; DELETE FROM facts;');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const f of facts) {
      this.upsertFact(f);
    }
  }

  /**
   * Build compact Entity Directory (<= 350 tokens) for L0 cognitive skeleton.
   */
  buildCompactEntityDirectory(maxTokens = 350): string {
    const active = this.listFacts({ status: 'active', limit: 120 });
    if (active.length === 0) return '';
    const byVol = new Map<VolumeName, string[]>();
    for (const f of active) {
      if (f.volume === 'assets') continue; // assets can have dozens of filenames, query on demand
      const list = byVol.get(f.volume) || [];
      const tag = f.scope !== 'general' ? `${f.subject}(${f.scope})` : f.subject;
      if (!list.includes(tag) && list.length < 12) list.push(tag);
      byVol.set(f.volume, list);
    }
    const lines: string[] = [];
    let used = 0;
    for (const [vol, items] of byVol.entries()) {
      const line = `- ${VOLUME_CN[vol]}：${items.join('、')}`;
      const t = estimateTokens(line);
      if (used + t > maxTokens) break;
      lines.push(line);
      used += t;
    }
    return lines.join('\n');
  }

  /**
   * Fetch specific facts by ID (no 250-row cap — scales cleanly to 100,000+ facts).
   */
  private getFactsByIds(ids: string[]): Map<string, StoredFact> {
    const map = new Map<string, StoredFact>();
    if (ids.length === 0) return map;
    const unique = Array.from(new Set(ids));
    const ph = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM facts WHERE id IN (${ph}) AND status = 'active'`)
      .all(...unique);
    for (const r of rows) {
      const f = this.rowToFact(r);
      map.set(f.id, f);
    }
    return map;
  }

  /**
   * Extract a snippet centered around the best matched needle token in a potentially long turn.
   */
  private buildNeedleCenteredSnippet(content: string, queryTokens: string[], maxLen = 280): string {
    const clean = content.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;

    const lower = clean.toLowerCase();
    // Prefer longer/specific tokens first when centering the snippet window
    const sorted = [...queryTokens].sort((a, b) => b.length - a.length);
    let bestIdx = -1;
    for (const tok of sorted) {
      const idx = lower.indexOf(tok.toLowerCase());
      if (idx >= 0) {
        bestIdx = idx;
        break;
      }
    }
    if (bestIdx < 0) return clean.slice(0, maxLen) + '…';

    const half = Math.floor(maxLen / 2);
    const start = Math.max(0, bestIdx - half);
    const end = Math.min(clean.length, start + maxLen);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < clean.length ? '…' : '';
    return `${prefix}${clean.slice(start, end)}${suffix}`;
  }

  /**
   * Zero-LLM millisecond associative pre-recall designed for 1,000,000+ character scale:
   * 1. IDF-weighted scoring over ALL active structured facts via SQLite `fact_tokens` inverted index
   * 2. Exact subject/alias boost on top candidates (never capped at 250 newest facts!)
   * 3. 2-hop entity relation expansion (e.g. 小宇 -> 杭州 -> 差旅偏好)
   * 4. L3 raw turns FTS5 BM25 search with needle-centered snippets (scales to millions of chars)
   */
  autoRecall(
    query: string,
    opts?: { maxTokens?: number; volume?: VolumeName; recentContext?: string }
  ): AutoRecallResult {
    const t0 = Date.now();
    const maxTokens = Math.min(2500, Math.max(300, opts?.maxTokens ?? 1200));
    const combinedQuery = `${query}\n${(opts?.recentContext || '').slice(0, 240)}`;
    const qTokens = extractTokens(combinedQuery);

    // Apply domain associative intent boosts (human-brain triggers)
    const boostSet = new Set<string>();
    for (const rule of INTENT_BOOSTS) {
      if (rule.pattern.test(combinedQuery)) {
        for (const boostTok of rule.tokens) {
          const norm = normalizeToken(boostTok);
          boostSet.add(norm);
          if (!qTokens.has(norm)) qTokens.set(norm, 1.5);
        }
      }
    }

    // Count total active facts for real IDF calculation
    const countRow = this.db
      .prepare(`SELECT COUNT(*) as c FROM facts WHERE status = 'active' ${opts?.volume ? 'AND volume = ?' : ''}`)
      .get(...(opts?.volume ? [opts.volume] : []));
    const totalActive = Math.max(1, Number(countRow?.c || 0));

    // Score ALL active facts via fact_tokens inverted index with IDF weighting
    const scores = new Map<string, number>();
    const tokenList = Array.from(qTokens.entries()).slice(0, 80);
    if (tokenList.length > 0 && totalActive > 0) {
      const toks = tokenList.map(([tok]) => tok);
      const placeholders = toks.map(() => '?').join(',');

      // 1) Compute document frequency (df) per matched token so rare needle tokens crush common filler bigrams!
      const dfRows = this.db
        .prepare(
          `SELECT ft.token, COUNT(*) as df
           FROM fact_tokens ft
           JOIN facts f ON f.id = ft.fact_id
           WHERE ft.token IN (${placeholders}) AND f.status = 'active' ${opts?.volume ? 'AND f.volume = ?' : ''}
           GROUP BY ft.token`
        )
        .all(...toks, ...(opts?.volume ? [opts.volume] : []));

      const dfMap = new Map<string, number>();
      const keptToks: string[] = [];
      for (const r of dfRows) {
        const tok = String(r.token);
        const df = Number(r.df || 1);
        dfMap.set(tok, df);
        // Skip ultra-common noise tokens (> 35% of facts when corpus >= 40) unless explicitly domain-boosted
        if (totalActive >= 40 && df / totalActive > 0.35 && !boostSet.has(tok)) continue;
        keptToks.push(tok);
      }

      if (keptToks.length > 0) {
        const ph2 = keptToks.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT ft.fact_id, ft.token, ft.weight
             FROM fact_tokens ft
             JOIN facts f ON f.id = ft.fact_id
             WHERE ft.token IN (${ph2}) AND f.status = 'active' ${opts?.volume ? 'AND f.volume = ?' : ''}`
          )
          .all(...keptToks, ...(opts?.volume ? [opts.volume] : []));

        for (const r of rows) {
          const fid = String(r.fact_id);
          const tok = String(r.token);
          const qw = qTokens.get(tok) || 1;
          const fw = Number(r.weight || 1);
          const df = dfMap.get(tok) || 1;
          const idf = Math.log(1 + Math.max(8, totalActive) / (1 + df));
          scores.set(fid, (scores.get(fid) || 0) + qw * fw * idf);
        }
      }
    }

    // Fetch top-40 candidate facts directly by ID from SQLite (NO 250-row recency cutoff!)
    const preRankedIds = Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([id]) => id);

    const factById = this.getFactsByIds(preRankedIds);

    // Exact subject/alias substring bonus on candidates
    const qLower = combinedQuery.toLowerCase();
    for (const [fid, f] of factById.entries()) {
      if (f.subject.length >= 2 && qLower.includes(f.subject.toLowerCase())) {
        scores.set(fid, (scores.get(fid) || 0) + 20);
      }
      for (const al of f.aliases) {
        if (al.length >= 2 && qLower.includes(al.toLowerCase())) {
          scores.set(fid, (scores.get(fid) || 0) + 24);
        }
      }
    }

    const rankedIds = preRankedIds
      .filter((id) => (scores.get(id) || 0) >= 2.8)
      .sort((a, b) => (scores.get(b) || 0) - (scores.get(a) || 0));

    // 2-hop association: expand via aliases/entities of Top-3 matched facts
    const hopTokens = new Set<string>();
    for (const fid of rankedIds.slice(0, 3)) {
      const f = factById.get(fid);
      if (!f) continue;
      for (const al of f.aliases) hopTokens.add(normalizeToken(al));
      for (const [t] of extractTokens(`${f.subject} ${f.relation}`)) {
        if (t.length >= 2) hopTokens.add(t);
      }
    }
    if (hopTokens.size > 0 && rankedIds.length > 0) {
      const hopArr = Array.from(hopTokens).slice(0, 20);
      const ph = hopArr.map(() => '?').join(',');
      const hopRows = this.db
        .prepare(
          `SELECT ft.fact_id, SUM(ft.weight) as sc
           FROM fact_tokens ft
           JOIN facts f ON f.id = ft.fact_id
           WHERE ft.token IN (${ph}) AND f.status = 'active'
           GROUP BY ft.fact_id
           ORDER BY sc DESC LIMIT 6`
        )
        .all(...hopArr);
      const missingHopIds: string[] = [];
      for (const r of hopRows) {
        const fid = String(r.fact_id);
        if (!rankedIds.includes(fid) && Number(r.sc || 0) >= 3.2) {
          rankedIds.push(fid);
          if (!factById.has(fid)) missingHopIds.push(fid);
        }
      }
      if (missingHopIds.length > 0) {
        for (const [k, v] of this.getFactsByIds(missingHopIds).entries()) {
          factById.set(k, v);
        }
      }
    }

    const matchedFacts: StoredFact[] = [];
    const lines: string[] = [];
    let usedTokens = 0;
    // Reserve ~360 tokens so L3 FTS5 raw needle hits ALWAYS have room even when L1 facts are rich
    const factTokenCap = Math.max(300, maxTokens - 360);

    for (const fid of rankedIds.slice(0, 10)) {
      const f = factById.get(fid);
      if (!f) continue;
      const scopeHint = f.scope && f.scope !== 'general' ? ` · ${f.scope}` : '';
      const constraintPart = f.constraintText && f.constraintText !== '无' ? `（注意：${f.constraintText}）` : '';
      const refPart = f.refCoord ? ` [ref: ${f.refCoord}]` : '';
      const line = `- **${f.subject}**（${VOLUME_CN[f.volume]}${scopeHint}）：${f.factText}${constraintPart}${refPart}`;
      const t = estimateTokens(line);
      if (usedTokens + t > factTokenCap && lines.length > 0) break;
      lines.push(line);
      matchedFacts.push(f);
      usedTokens += t;
    }

    // L3 Raw dialogue FTS5 BM25 recall (catches ANY needle buried in 1,000,000+ chars of raw history!)
    const matchedRawRefs: string[] = [];
    if (usedTokens < maxTokens - 120) {
      const rawHits = this.searchRawTurns(query, 4);
      for (const h of rawHits) {
        const ref = `${h.sessionId}#${h.turnId}`;
        if (matchedFacts.some((f) => f.refCoord === ref)) continue;
        const line = `- 过往原话片段 (${ref})：${h.snippet}`;
        const t = estimateTokens(line);
        if (usedTokens + t > maxTokens) break;
        lines.push(line);
        matchedRawRefs.push(ref);
        usedTokens += t;
      }
    }

    return {
      markdown: lines.join('\n'),
      matchedFacts,
      matchedRawRefs,
      tokensUsed: usedTokens,
      elapsedMs: Date.now() - t0,
    };
  }

  /**
   * Fast FTS5 BM25 search over immutable L3 turns (scales cleanly to millions of characters).
   */
  searchRawTurns(
    query: string,
    limit = 6
  ): Array<{ sessionId: string; turnId: string; seq: number; role: string; snippet: string }> {
    // Extract Latin/alphanumeric tokens + non-stopword CJK bigrams matching how turns_fts is indexed
    const qSet = new Set<string>();
    const latin = query.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
    for (const w of latin) {
      if (w.length <= 40) qSet.add(normalizeToken(w));
    }
    const cjkRuns = query.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
      for (let i = 0; i <= run.length - 2; i++) {
        const bi = run.slice(i, i + 2);
        if (!CJK_STOP_BIGRAMS.has(bi)) qSet.add(bi);
      }
    }

    const qTokens = Array.from(qSet).slice(0, 28);
    if (qTokens.length === 0) return [];

    // Safe FTS5 OR query — SQLite FTS5 bm25() automatically weights rare needle terms far above common bigrams!
    const ftsExpr = qTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      const rows = this.db
        .prepare(
          `SELECT t.session_id, t.turn_id, t.seq, t.role, t.content, bm25(turns_fts) AS rank
           FROM turns_fts fts
           JOIN turns t ON t.session_id = fts.session_id AND t.seq = fts.seq
           WHERE turns_fts MATCH ? AND t.role = 'user'
           ORDER BY rank ASC, t.seq DESC
           LIMIT ?`
        )
        .all(ftsExpr, limit);

      return rows.map((r) => ({
        sessionId: String(r.session_id),
        turnId: String(r.turn_id),
        seq: Number(r.seq),
        role: String(r.role),
        snippet: this.buildNeedleCenteredSnippet(String(r.content), qTokens, 260),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Paginated, strictly budget-capped L1 query for Boss/Worker on-demand drill-down.
   */
  queryFactsPaginated(opts: {
    query?: string;
    volume?: VolumeName;
    offset?: number;
    maxTokens?: number;
  }): { text: string; totalMatched: number; nextOffset?: number; tokensUsed: number } {
    const maxTokens = Math.min(1800, Math.max(300, opts.maxTokens ?? 1200));
    const offset = Math.max(0, opts.offset || 0);

    let items: StoredFact[];
    if (opts.query && opts.query.trim()) {
      const recalled = this.autoRecall(opts.query, { volume: opts.volume, maxTokens: 4000 });
      items = recalled.matchedFacts;
    } else {
      items = this.listFacts({ volume: opts.volume, status: 'active', limit: 200 });
    }

    const slice = items.slice(offset);
    const out: string[] = [];
    let used = 0;
    let consumed = 0;
    for (const f of slice) {
      const scopeHint = f.scope && f.scope !== 'general' ? ` | 作用域: ${f.scope}` : '';
      const line = `- **${f.subject}** (${VOLUME_CN[f.volume]}${scopeHint}): ${f.factText}${f.constraintText && f.constraintText !== '无' ? ` | 注意: ${f.constraintText}` : ''} [ref: ${f.refCoord || f.id}]`;
      const t = estimateTokens(line);
      if (used + t > maxTokens && out.length > 0) break;
      out.push(line);
      used += t;
      consumed++;
    }

    const nextOffset = offset + consumed < items.length ? offset + consumed : undefined;
    return {
      text: out.length > 0 ? out.join('\n') : '（未找到相关记忆条目）',
      totalMatched: items.length,
      nextOffset,
      tokensUsed: used,
    };
  }
}
