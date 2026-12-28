import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { MemoryFactItem, SessionTurn, VolumeName } from '../types.js';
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
  numericId: number;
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
  validFrom?: string;
  validTo?: string;
  importance: number;
  linkedFactIds: number[];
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
  validFrom?: string;
  validTo?: string;
  importance?: number;
  linkedFactIds?: number[];
  embedding?: Float32Array | number[] | null;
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

export type FactItemPatch = Partial<
  Pick<
    MemoryFactItem,
    | 'subject'
    | 'scope'
    | 'relation'
    | 'fact'
    | 'constraintText'
    | 'validFrom'
    | 'validTo'
    | 'importance'
    | 'linkedFactIds'
  >
>;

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

/**
 * Pure JS Float32Array <-> SQLite BLOB helpers (TECH-8: zero native sqlite-vec / ONNX).
 */
export function encodeEmbedding(vec: number[] | Float32Array): Uint8Array {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength).slice();
}

export function decodeEmbedding(blob: unknown): Float32Array | null {
  if (!blob) return null;
  if (blob instanceof Uint8Array) {
    if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
    const copy = blob.slice();
    return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
  }
  return null;
}

export function cosineSimilarity(a: Float32Array | number[], b: Float32Array | number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-12 ? dot / denom : 0;
}

/**
 * TECH-7 Bi-temporal validity check: date-only YYYY-MM-DD stays valid through end of that day.
 */
export function isFactCurrentlyValid(validTo?: string | null, nowIso?: string): boolean {
  if (!validTo || !validTo.trim()) return true;
  const trimmed = validTo.trim();
  const parsedEnd = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? Date.parse(`${trimmed}T23:59:59.999Z`)
    : Date.parse(trimmed);
  if (Number.isNaN(parsedEnd)) return true;
  const nowMs = nowIso ? Date.parse(nowIso) : Date.now();
  return parsedEnd >= nowMs;
}

function parseNumberList(raw: unknown): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((x) => Number(x))
          .filter((n) => Number.isInteger(n) && n > 0)
      )
    );
  } catch {
    return [];
  }
}

function clampImportance(val: number | undefined | null): number {
  if (typeof val !== 'number' || Number.isNaN(val)) return 0.5;
  return Math.max(0, Math.min(1, Number(val.toFixed(3))));
}

const VOLUME_CN: Record<VolumeName, string> = {
  people: '人脉',
  projects: '事务',
  preferences: '偏好',
  assets: '文件',
  episodes: '经历',
};

/**
 * Lightweight single-file Node built-in SQLite memory engine (`node:sqlite`, WAL mode).
 * Powers:
 * - Fast O(1) indexed turn archival & FTS5 raw search
 * - Bi-temporal active/superseded structured facts with ACID BEGIN IMMEDIATE transactions
 * - Hybrid retrieval: FTS5 BM25 + CJK bigram IDF + pure-JS Float32Array vector RRF + 2-hop light graph walk
 * - Sleep-time consolidation (expiration, deduplication, A-MEM bidirectional card linking)
 * - Persistent checkpoints & living user sketch across restarts
 */
export class SqliteMemoryStore {
  private db: SqliteDatabase;
  private dbPath: string;
  private closed = false;
  private txDepth = 0;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'muse.db');
    const sqliteMod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
    this.db = new sqliteMod.DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private withTransaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.txDepth = 1;
      try {
        const res = fn();
        this.db.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback errors
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const spName = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${spName}`);
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      return res;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // ignore savepoint rollback errors
      }
      throw err;
    } finally {
      this.txDepth--;
    }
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
        valid_from TEXT,
        valid_to TEXT,
        importance REAL DEFAULT 0.5,
        linked_fact_ids TEXT,
        embedding BLOB,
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

      CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
        tokens_text,
        fact_id UNINDEXED,
        volume UNINDEXED
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        session_id TEXT PRIMARY KEY,
        indexed_seq INTEGER NOT NULL DEFAULT 0,
        compacted_seq INTEGER NOT NULL DEFAULT 0,
        recap_text TEXT NOT NULL DEFAULT '',
        user_sketch TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);

    // TECH-7: Backward-compatible ALTER TABLE migrations for existing databases
    this.migrateFactsColumns();
    this.backfillFactsFtsIfNeeded();
  }

  private migrateFactsColumns(): void {
    const cols = this.db.prepare('PRAGMA table_info(facts)').all();
    const existing = new Set(cols.map((c) => String(c.name)));
    const migrations: Array<[string, string]> = [
      ['valid_from', 'ALTER TABLE facts ADD COLUMN valid_from TEXT'],
      ['valid_to', 'ALTER TABLE facts ADD COLUMN valid_to TEXT'],
      ['importance', 'ALTER TABLE facts ADD COLUMN importance REAL DEFAULT 0.5'],
      ['linked_fact_ids', 'ALTER TABLE facts ADD COLUMN linked_fact_ids TEXT'],
      ['embedding', 'ALTER TABLE facts ADD COLUMN embedding BLOB'],
    ];
    for (const [colName, ddl] of migrations) {
      if (!existing.has(colName)) {
        this.db.exec(ddl);
      }
    }
  }

  private backfillFactsFtsIfNeeded(): void {
    const activeRow = this.db
      .prepare("SELECT COUNT(*) as c FROM facts WHERE status = 'active'")
      .get();
    const activeCount = Number(activeRow?.c || 0);
    if (activeCount === 0) return;

    const ftsRow = this.db.prepare('SELECT COUNT(*) as c FROM facts_fts').get();
    const ftsCount = Number(ftsRow?.c || 0);
    if (ftsCount > 0) return;

    this.withTransaction(() => {
      const rows = this.db
        .prepare("SELECT rowid AS numeric_id, * FROM facts WHERE status = 'active'")
        .all();
      for (const r of rows) {
        const f = this.rowToFact(r);
        this.indexFactFtsOnly(f);
      }
    });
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

    if (turn.role === 'user' || turn.role === 'assistant') {
      const ftsDoc = this.buildFtsIndexableText(turn.content);
      this.db
        .prepare('INSERT INTO turns_fts (content, session_id, turn_id, seq) VALUES (?, ?, ?, ?)')
        .run(ftsDoc, turn.sessionId, turn.turnId, turn.seq);
    }
  }

  private buildFtsIndexableText(raw: string): string {
    const capped = raw.slice(0, 24000);
    const seen = new Set<string>();
    const latin = capped.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
    for (const w of latin) {
      if (w.length <= 40) seen.add(normalizeToken(w));
    }
    const cjkRuns = capped.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
      if (run.length <= 6) seen.add(run);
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
    this.withTransaction(() => {
      for (const t of turns) this.recordTurn(t);
    });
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

  saveCheckpoint(
    patch: Partial<Omit<MemoryCheckpoint, 'sessionId'>> & { sessionId?: string }
  ): MemoryCheckpoint {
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
      .run(
        next.sessionId,
        next.indexedSeq,
        next.compactedSeq,
        next.recapText,
        next.userSketch,
        next.updatedAt
      );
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
      numericId: Number(r.numeric_id ?? r.rowid ?? 0),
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
      validFrom: r.valid_from ? String(r.valid_from) : undefined,
      validTo: r.valid_to ? String(r.valid_to) : undefined,
      importance: clampImportance(typeof r.importance === 'number' ? r.importance : 0.5),
      linkedFactIds: parseNumberList(r.linked_fact_ids),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private factToItem(f: StoredFact): MemoryFactItem {
    return {
      id: f.numericId,
      volume: f.volume,
      subject: f.subject,
      scope: f.scope,
      relation: f.relation || undefined,
      fact: f.factText,
      constraintText: f.constraintText || undefined,
      ref: f.refCoord || undefined,
      superseded: f.status === 'superseded',
      replacedDate: f.status === 'superseded' ? f.updatedAt.slice(0, 10) : undefined,
      validFrom: f.validFrom,
      validTo: f.validTo,
      importance: f.importance,
      linkedFactIds: f.linkedFactIds.length > 0 ? f.linkedFactIds : undefined,
      updatedAt: f.updatedAt,
    };
  }

  private indexFactFtsOnly(fact: StoredFact): void {
    this.db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(fact.id);
    if (fact.status !== 'active') return;
    const raw = [
      fact.subject,
      fact.scope !== 'general' ? fact.scope : '',
      fact.aliases.join(' '),
      fact.relation,
      fact.factText,
      fact.constraintText,
    ]
      .filter(Boolean)
      .join(' ');
    const ftsText = this.buildFtsIndexableText(raw);
    if (ftsText) {
      this.db
        .prepare('INSERT INTO facts_fts (tokens_text, fact_id, volume) VALUES (?, ?, ?)')
        .run(ftsText, fact.id, fact.volume);
    }
  }

  private indexFactTokens(fact: StoredFact): void {
    this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(fact.id);
    this.indexFactFtsOnly(fact);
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
    return this.withTransaction(() => {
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
      const validFrom = input.validFrom?.trim() || null;
      const validTo = input.validTo?.trim() || null;
      const importance = clampImportance(input.importance);
      const linkedFactIds = Array.from(
        new Set((input.linkedFactIds || []).filter((n) => Number.isInteger(n) && n > 0))
      );
      const embeddingBlob =
        input.embedding && input.embedding.length > 0 ? encodeEmbedding(input.embedding) : null;

      const candRows = this.db
        .prepare(
          `SELECT rowid AS numeric_id, * FROM facts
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
          f.constraintText === constraintText &&
          (f.validTo || null) === validTo
      );
      if (exactDup) {
        // Merge any newly supplied aliases or embedding onto existing exact duplicate
        if (embeddingBlob) {
          this.db.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(embeddingBlob, exactDup.id);
        }
        return exactDup;
      }

      const newId = shortId('fact');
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

      for (const oldId of toSupersede) {
        this.db
          .prepare('UPDATE facts SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?')
          .run('superseded', newId, now, oldId);
        this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(oldId);
        this.db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(oldId);
      }

      const runRes = this.db
        .prepare(
          `INSERT INTO facts (
             id, volume, subject, scope, aliases, relation, fact_text, constraint_text,
             status, ref_coord, valid_from, valid_to, importance, linked_fact_ids, embedding,
             created_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newId,
          input.volume,
          subject,
          scope,
          JSON.stringify(aliases),
          relation,
          factText,
          constraintText,
          refCoord,
          validFrom,
          validTo,
          importance,
          linkedFactIds.length > 0 ? JSON.stringify(linkedFactIds) : null,
          embeddingBlob,
          now,
          now
        );

      const numericId = Number(runRes.lastInsertRowid || 0);
      const newFact: StoredFact = {
        id: newId,
        numericId,
        volume: input.volume,
        subject,
        scope,
        aliases,
        relation,
        factText,
        constraintText,
        status: 'active',
        refCoord,
        validFrom: validFrom || undefined,
        validTo: validTo || undefined,
        importance,
        linkedFactIds,
        createdAt: now,
        updatedAt: now,
      };

      this.indexFactTokens(newFact);
      return newFact;
    });
  }

  /**
   * P1-12: Commit a batch of extracted facts + user sketch + indexed_seq checkpoint
   * in ONE atomic `BEGIN IMMEDIATE ... COMMIT / ROLLBACK` transaction!
   */
  commitLibrarianBatch(params: {
    deltas: UpsertFactInput[];
    userSketch?: string;
    indexedSeq: number;
  }): { insertedFacts: StoredFact[] } {
    return this.withTransaction(() => {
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
    });
  }

  listFacts(opts?: {
    volume?: VolumeName;
    status?: 'active' | 'superseded' | 'all';
    limit?: number;
    offset?: number;
  }): StoredFact[] {
    const status = opts?.status || 'active';
    const limit = Math.min(2000, Math.max(1, opts?.limit || 200));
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
      .prepare(`SELECT rowid AS numeric_id, * FROM facts ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return rows.map((r) => this.rowToFact(r));
  }

  /**
   * UX-3: List facts as `MemoryFactItem[]` with optional volume, superseded toggle, and search filter.
   */
  listFactItems(
    volume?: VolumeName,
    includeSuperseded = false,
    query?: string
  ): MemoryFactItem[] {
    const facts = this.listFacts({
      volume,
      status: includeSuperseded ? 'all' : 'active',
      limit: 1000,
    });
    const q = (query || '').trim().toLowerCase();
    if (!q) {
      return facts.map((f) => this.factToItem(f));
    }

    const qTokens = Array.from(extractTokens(q).keys());
    const filtered = facts.filter((f) => {
      const hay = `${f.subject} ${f.scope} ${f.aliases.join(' ')} ${f.relation} ${f.factText} ${f.constraintText} ${f.refCoord}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (qTokens.length > 0) {
        return qTokens.some((tok) => hay.includes(tok));
      }
      return false;
    });
    return filtered.map((f) => this.factToItem(f));
  }

  getFactItemById(id: number): MemoryFactItem | null {
    if (!Number.isInteger(id) || id <= 0) return null;
    const row = this.db
      .prepare('SELECT rowid AS numeric_id, * FROM facts WHERE rowid = ?')
      .get(id);
    if (!row) return null;
    return this.factToItem(this.rowToFact(row));
  }

  /**
   * UX-3: Edit a single fact item atomically and re-index tokens & FTS5.
   */
  updateFactItem(id: number, patch: FactItemPatch): MemoryFactItem | null {
    if (!Number.isInteger(id) || id <= 0) return null;
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT rowid AS numeric_id, * FROM facts WHERE rowid = ?')
        .get(id);
      if (!row) return null;

      const cur = this.rowToFact(row);
      const now = new Date().toISOString();
      const nextSubject = patch.subject !== undefined ? patch.subject.trim() : cur.subject;
      const nextScope = patch.scope !== undefined ? (patch.scope.trim() || 'general') : cur.scope;
      const nextRelation = patch.relation !== undefined ? patch.relation.trim() : cur.relation;
      const nextFactText = patch.fact !== undefined ? patch.fact.trim() : cur.factText;
      const nextConstraint =
        patch.constraintText !== undefined ? patch.constraintText.trim() : cur.constraintText;
      const nextValidFrom =
        patch.validFrom !== undefined ? (patch.validFrom?.trim() || null) : (cur.validFrom || null);
      const nextValidTo =
        patch.validTo !== undefined ? (patch.validTo?.trim() || null) : (cur.validTo || null);
      const nextImportance =
        patch.importance !== undefined ? clampImportance(patch.importance) : cur.importance;
      const nextLinked =
        patch.linkedFactIds !== undefined
          ? Array.from(
              new Set(
                patch.linkedFactIds.filter((n) => Number.isInteger(n) && n > 0 && n !== id)
              )
            )
          : cur.linkedFactIds;

      const textChanged =
        nextSubject !== cur.subject ||
        nextRelation !== cur.relation ||
        nextFactText !== cur.factText ||
        nextConstraint !== cur.constraintText;

      this.db
        .prepare(
          `UPDATE facts
           SET subject = ?,
               scope = ?,
               relation = ?,
               fact_text = ?,
               constraint_text = ?,
               valid_from = ?,
               valid_to = ?,
               importance = ?,
               linked_fact_ids = ?,
               embedding = CASE WHEN ? THEN NULL ELSE embedding END,
               updated_at = ?
           WHERE rowid = ?`
        )
        .run(
          nextSubject,
          nextScope,
          nextRelation,
          nextFactText,
          nextConstraint,
          nextValidFrom,
          nextValidTo,
          nextImportance,
          nextLinked.length > 0 ? JSON.stringify(nextLinked) : null,
          textChanged ? 1 : 0,
          now,
          id
        );

      const updated: StoredFact = {
        ...cur,
        subject: nextSubject,
        scope: nextScope,
        relation: nextRelation,
        factText: nextFactText,
        constraintText: nextConstraint,
        validFrom: nextValidFrom || undefined,
        validTo: nextValidTo || undefined,
        importance: nextImportance,
        linkedFactIds: nextLinked,
        updatedAt: now,
      };
      this.indexFactTokens(updated);
      return this.factToItem(updated);
    });
  }

  /**
   * UX-3: Delete a single fact item atomically and clean up inverted index, FTS5, and inbound links.
   */
  deleteFactItem(id: number): { deleted: boolean; volume?: VolumeName } {
    if (!Number.isInteger(id) || id <= 0) return { deleted: false };
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT rowid AS numeric_id, * FROM facts WHERE rowid = ?')
        .get(id);
      if (!row) return { deleted: false };
      const fact = this.rowToFact(row);

      this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(fact.id);
      this.db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(fact.id);
      this.db.prepare('DELETE FROM facts WHERE rowid = ?').run(id);

      // Scrub deleted ID from other facts' linked_fact_ids
      const linkedRows = this.db
        .prepare("SELECT rowid AS numeric_id, linked_fact_ids FROM facts WHERE linked_fact_ids IS NOT NULL AND linked_fact_ids != ''")
        .all();
      const updStmt = this.db.prepare('UPDATE facts SET linked_fact_ids = ? WHERE rowid = ?');
      for (const lr of linkedRows) {
        const ids = parseNumberList(lr.linked_fact_ids);
        if (ids.includes(id)) {
          const next = ids.filter((x) => x !== id);
          updStmt.run(next.length > 0 ? JSON.stringify(next) : null, Number(lr.numeric_id));
        }
      }

      return { deleted: true, volume: fact.volume };
    });
  }

  /**
   * TECH-8: Store optional Float32Array embedding BLOB for a fact.
   */
  setFactEmbedding(factIdOrRowId: string | number, vec: number[] | Float32Array): void {
    if (this.closed || !vec || vec.length === 0) return;
    const blob = encodeEmbedding(vec);
    if (typeof factIdOrRowId === 'number') {
      this.db.prepare('UPDATE facts SET embedding = ? WHERE rowid = ?').run(blob, factIdOrRowId);
    } else {
      this.db.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(blob, factIdOrRowId);
    }
  }

  listActiveFactsMissingEmbeddings(limit = 20): StoredFact[] {
    const rows = this.db
      .prepare(
        `SELECT rowid AS numeric_id, * FROM facts
         WHERE status = 'active' AND embedding IS NULL AND volume != 'assets'
         ORDER BY importance DESC, updated_at DESC
         LIMIT ?`
      )
      .all(limit);
    return rows.map((r) => this.rowToFact(r));
  }

  /**
   * P1-12: Clear and atomically re-import facts (+ optional checkpoint restore) in ONE single transaction!
   * Used when Git Time Machine rolls back Markdown volumes.
   */
  replaceAllActiveFacts(
    facts: UpsertFactInput[],
    checkpointRestore?: { userSketch?: string; recapText?: string }
  ): void {
    this.withTransaction(() => {
      this.db.exec('DELETE FROM fact_tokens; DELETE FROM facts_fts; DELETE FROM facts;');
      for (const f of facts) {
        this.upsertFact(f);
      }
      if (checkpointRestore) {
        this.saveCheckpoint({
          sessionId: 'boss',
          ...(checkpointRestore.userSketch !== undefined
            ? { userSketch: checkpointRestore.userSketch }
            : {}),
          ...(checkpointRestore.recapText !== undefined
            ? { recapText: checkpointRestore.recapText }
            : {}),
        });
      }
    });
  }

  /**
   * TECH-7: Sleep-time low-cost consolidation (zero LLM calls!):
   * 1. Expire active temporary facts past `valid_to`
   * 2. Deduplicate & merge redundant facts in the same volume+scope
   * 3. Build A-MEM bidirectional `linked_fact_ids` cards via shared entity/token overlap or vector cosine
   */
  runSleepConsolidation(): {
    deduped: number;
    expired: number;
    linked: number;
    touchedVolumes: VolumeName[];
  } {
    return this.withTransaction(() => {
      const now = new Date().toISOString();
      const touched = new Set<VolumeName>();
      let expired = 0;
      let deduped = 0;
      let linked = 0;

      const allRows = this.db
        .prepare("SELECT rowid AS numeric_id, * FROM facts WHERE status = 'active' ORDER BY updated_at DESC, rowid DESC")
        .all();

      const active: Array<{ fact: StoredFact; embedding: Float32Array | null }> = [];

      // Step 1: Mark expired temporary facts
      for (const r of allRows) {
        const f = this.rowToFact(r);
        if (!isFactCurrentlyValid(f.validTo, now)) {
          this.db
            .prepare("UPDATE facts SET status = 'superseded', superseded_by = 'expired', updated_at = ? WHERE id = ?")
            .run(now, f.id);
          this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(f.id);
          this.db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(f.id);
          expired++;
          touched.add(f.volume);
        } else {
          active.push({ fact: f, embedding: decodeEmbedding(r.embedding) });
        }
      }

      // Step 2: Deduplicate redundant facts in same volume + scope
      const kept: Array<{ fact: StoredFact; embedding: Float32Array | null; tokSet: Set<string> }> = [];
      const toTokenSet = (f: StoredFact) =>
        new Set(extractTokens(`${f.subject} ${f.aliases.join(' ')} ${f.factText} ${f.constraintText}`).keys());

      for (const item of active) {
        const tokSet = toTokenSet(item.fact);
        const dupKeeper = kept.find((k) => {
          if (k.fact.volume !== item.fact.volume) return false;
          if (normalizeToken(k.fact.scope) !== normalizeToken(item.fact.scope)) return false;
          const sameSubject = normalizeToken(k.fact.subject) === normalizeToken(item.fact.subject);
          const sameText = normalizeToken(k.fact.factText) === normalizeToken(item.fact.factText);
          if (sameSubject && sameText) return true;
          if (tokSet.size >= 3 && k.tokSet.size >= 3) {
            let inter = 0;
            for (const t of tokSet) if (k.tokSet.has(t)) inter++;
            const jaccard = inter / (tokSet.size + k.tokSet.size - inter);
            if (sameSubject && jaccard >= 0.78) return true;
            if (jaccard >= 0.9) return true;
          }
          return false;
        });

        if (dupKeeper) {
          // Merge aliases, linked IDs, and boost importance on the newer keeper
          const mergedAliases = Array.from(
            new Set([...dupKeeper.fact.aliases, ...item.fact.aliases])
          );
          const mergedLinks = Array.from(
            new Set([
              ...dupKeeper.fact.linkedFactIds,
              ...item.fact.linkedFactIds.filter((x) => x !== dupKeeper.fact.numericId),
            ])
          );
          const mergedImportance = Math.max(dupKeeper.fact.importance, item.fact.importance);
          dupKeeper.fact.aliases = mergedAliases;
          dupKeeper.fact.linkedFactIds = mergedLinks;
          dupKeeper.fact.importance = mergedImportance;

          this.db
            .prepare(
              'UPDATE facts SET aliases = ?, linked_fact_ids = ?, importance = ?, updated_at = ? WHERE id = ?'
            )
            .run(
              JSON.stringify(mergedAliases),
              mergedLinks.length > 0 ? JSON.stringify(mergedLinks) : null,
              mergedImportance,
              now,
              dupKeeper.fact.id
            );
          this.indexFactTokens(dupKeeper.fact);

          this.db
            .prepare("UPDATE facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?")
            .run(dupKeeper.fact.id, now, item.fact.id);
          this.db.prepare('DELETE FROM fact_tokens WHERE fact_id = ?').run(item.fact.id);
          this.db.prepare('DELETE FROM facts_fts WHERE fact_id = ?').run(item.fact.id);

          deduped++;
          touched.add(item.fact.volume);
        } else {
          kept.push({ ...item, tokSet });
        }
      }

      // Step 3: Build A-MEM card links between related non-asset active facts (capped to 350 for ms latency)
      const graphNodes = kept.filter((k) => k.fact.volume !== 'assets').slice(0, 350);
      const linkSets = new Map<number, Set<number>>();
      const initialLinkCounts = new Map<number, number>();
      for (const n of graphNodes) {
        const s = new Set(n.fact.linkedFactIds.filter((id) => id !== n.fact.numericId));
        linkSets.set(n.fact.numericId, s);
        initialLinkCounts.set(n.fact.numericId, s.size);
      }

      const candidateLinks = new Map<number, Array<{ targetId: number; score: number }>>();
      for (let i = 0; i < graphNodes.length; i++) {
        const a = graphNodes[i];
        const aSubjLower = a.fact.subject.toLowerCase();
        const aTextLower = `${a.fact.subject} ${a.fact.relation} ${a.fact.factText} ${a.fact.aliases.join(' ')}`.toLowerCase();

        for (let j = i + 1; j < graphNodes.length; j++) {
          const b = graphNodes[j];
          const bSubjLower = b.fact.subject.toLowerCase();
          const bTextLower = `${b.fact.subject} ${b.fact.relation} ${b.fact.factText} ${b.fact.aliases.join(' ')}`.toLowerCase();

          let affinity = 0;

          // Strong explicit mention of each other's subject or aliases
          if (aSubjLower.length >= 2 && bTextLower.includes(aSubjLower)) affinity += 0.65;
          if (bSubjLower.length >= 2 && aTextLower.includes(bSubjLower)) affinity += 0.65;
          for (const al of a.fact.aliases) {
            if (al.length >= 2 && bTextLower.includes(al.toLowerCase())) {
              affinity += 0.5;
              break;
            }
          }
          for (const al of b.fact.aliases) {
            if (al.length >= 2 && aTextLower.includes(al.toLowerCase())) {
              affinity += 0.5;
              break;
            }
          }

          // Shared token Jaccard overlap
          if (a.tokSet.size >= 2 && b.tokSet.size >= 2) {
            let shared = 0;
            for (const t of a.tokSet) {
              if (b.tokSet.has(t)) shared++;
            }
            const jaccard = shared / (a.tokSet.size + b.tokSet.size - shared);
            if (shared >= 2 && jaccard >= 0.2) {
              affinity += Math.min(0.6, jaccard * 1.5);
            }
          }

          // Pure JS Float32Array vector similarity if both facts carry embeddings
          if (a.embedding && b.embedding && a.embedding.length === b.embedding.length) {
            const cos = cosineSimilarity(a.embedding, b.embedding);
            if (cos >= 0.78) {
              affinity += cos;
            }
          }

          if (affinity >= 0.5) {
            const listA = candidateLinks.get(a.fact.numericId) || [];
            listA.push({ targetId: b.fact.numericId, score: affinity });
            candidateLinks.set(a.fact.numericId, listA);

            const listB = candidateLinks.get(b.fact.numericId) || [];
            listB.push({ targetId: a.fact.numericId, score: affinity });
            candidateLinks.set(b.fact.numericId, listB);
          }
        }
      }

      const updLinkStmt = this.db.prepare('UPDATE facts SET linked_fact_ids = ? WHERE rowid = ?');
      for (const n of graphNodes) {
        const nid = n.fact.numericId;
        const cands = (candidateLinks.get(nid) || [])
          .sort((x, y) => y.score - x.score)
          .slice(0, 6);
        const curSet = linkSets.get(nid)!;
        const beforeSize = initialLinkCounts.get(nid) || 0;
        for (const c of cands) {
          if (curSet.size >= 8) break;
          curSet.add(c.targetId);
        }
        if (curSet.size > beforeSize) {
          const added = curSet.size - beforeSize;
          linked += added;
          updLinkStmt.run(JSON.stringify(Array.from(curSet)), nid);
          touched.add(n.fact.volume);
        }
      }

      return {
        deduped,
        expired,
        linked,
        touchedVolumes: Array.from(touched),
      };
    });
  }

  /**
   * Build compact Entity Directory (<= 350 tokens) for L0 cognitive skeleton.
   */
  buildCompactEntityDirectory(maxTokens = 350): string {
    const active = this.listFacts({ status: 'active', limit: 120 }).filter((f) =>
      isFactCurrentlyValid(f.validTo)
    );
    if (active.length === 0) return '';
    const byVol = new Map<VolumeName, string[]>();
    for (const f of active) {
      if (f.volume === 'assets') continue;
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

  private getFactsByIds(ids: string[]): Map<string, StoredFact> {
    const map = new Map<string, StoredFact>();
    if (ids.length === 0) return map;
    const unique = Array.from(new Set(ids));
    const ph = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT rowid AS numeric_id, * FROM facts WHERE id IN (${ph}) AND status = 'active'`)
      .all(...unique);
    for (const r of rows) {
      const f = this.rowToFact(r);
      if (isFactCurrentlyValid(f.validTo)) {
        map.set(f.id, f);
      }
    }
    return map;
  }

  private getFactsByNumericIds(numericIds: number[], volume?: VolumeName): Map<number, StoredFact> {
    const map = new Map<number, StoredFact>();
    if (numericIds.length === 0) return map;
    const unique = Array.from(new Set(numericIds.filter((n) => Number.isInteger(n) && n > 0)));
    if (unique.length === 0) return map;
    const ph = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT rowid AS numeric_id, * FROM facts
         WHERE rowid IN (${ph}) AND status = 'active' ${volume ? 'AND volume = ?' : ''}`
      )
      .all(...unique, ...(volume ? [volume] : []));
    for (const r of rows) {
      const f = this.rowToFact(r);
      if (isFactCurrentlyValid(f.validTo)) {
        map.set(f.numericId, f);
      }
    }
    return map;
  }

  private searchFactsFts(queryTokens: string[], volume?: VolumeName, limit = 30): string[] {
    const toks = queryTokens.slice(0, 28);
    if (toks.length === 0) return [];
    const ftsExpr = toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      const rows = this.db
        .prepare(
          `SELECT fts.fact_id, bm25(facts_fts) AS rank
           FROM facts_fts fts
           JOIN facts f ON f.id = fts.fact_id
           WHERE facts_fts MATCH ? AND f.status = 'active' ${volume ? 'AND f.volume = ?' : ''}
           ORDER BY rank ASC
           LIMIT ?`
        )
        .all(ftsExpr, ...(volume ? [volume] : []), limit);
      return rows.map((r) => String(r.fact_id));
    } catch {
      return [];
    }
  }

  /**
   * TECH-8: Pure JS Float32Array vector scan over active facts with stored BLOB embeddings.
   */
  private searchFactsByVector(
    queryVec: Float32Array | number[],
    volume?: VolumeName,
    limit = 30
  ): Array<{ factId: string; sim: number }> {
    if (!queryVec || queryVec.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT id, valid_to, embedding FROM facts
         WHERE status = 'active' AND embedding IS NOT NULL ${volume ? 'AND volume = ?' : ''}`
      )
      .all(...(volume ? [volume] : []));

    const hits: Array<{ factId: string; sim: number }> = [];
    for (const r of rows) {
      if (!isFactCurrentlyValid(r.valid_to ? String(r.valid_to) : null)) continue;
      const vec = decodeEmbedding(r.embedding);
      if (!vec || vec.length !== queryVec.length) continue;
      const sim = cosineSimilarity(queryVec, vec);
      if (sim >= 0.25) {
        hits.push({ factId: String(r.id), sim });
      }
    }
    hits.sort((a, b) => b.sim - a.sim);
    return hits.slice(0, limit);
  }

  private buildNeedleCenteredSnippet(content: string, queryTokens: string[], maxLen = 280): string {
    const clean = content.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;

    const lower = clean.toLowerCase();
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
   * TECH-7 + TECH-8 Single-File Local Hybrid Retrieval:
   * 1. Channel A: IDF-weighted `fact_tokens` inverted index (CJK bigrams + trigrams + exact aliases)
   * 2. Channel B: SQLite FTS5 BM25 over `facts_fts`
   * 3. Channel C: Pure-JS `Float32Array` cosine similarity (when `queryEmbedding` is provided)
   * 4. Reciprocal Rank Fusion (RRF) + exact subject/alias needle boost + importance weighting
   * 5. Bi-temporal expiration filter (`valid_to`)
   * 6. 2-Hop Light Graph Walk over `linked_fact_ids` + implicit alias/entity 2-hop expansion
   * 7. L3 Raw turns FTS5 BM25 recall with needle-centered snippets
   */
  autoRecall(
    query: string,
    opts?: {
      maxTokens?: number;
      volume?: VolumeName;
      recentContext?: string;
      queryEmbedding?: number[] | Float32Array | null;
    }
  ): AutoRecallResult {
    const t0 = Date.now();
    const maxTokens = Math.min(2500, Math.max(300, opts?.maxTokens ?? 1200));
    const combinedQuery = `${query}\n${(opts?.recentContext || '').slice(0, 240)}`;
    const qTokens = extractTokens(combinedQuery);

    // Apply domain associative intent boosts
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

    const countRow = this.db
      .prepare(`SELECT COUNT(*) as c FROM facts WHERE status = 'active' ${opts?.volume ? 'AND volume = ?' : ''}`)
      .get(...(opts?.volume ? [opts.volume] : []));
    const totalActive = Math.max(1, Number(countRow?.c || 0));

    // Channel A: IDF-weighted `fact_tokens` inverted index
    const lexicalScores = new Map<string, number>();
    const tokenList = Array.from(qTokens.entries()).slice(0, 80);
    if (tokenList.length > 0 && totalActive > 0) {
      const toks = tokenList.map(([tok]) => tok);
      const placeholders = toks.map(() => '?').join(',');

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
          lexicalScores.set(fid, (lexicalScores.get(fid) || 0) + qw * fw * idf);
        }
      }
    }

    const lexicalRanked = Array.from(lexicalScores.entries())
      .filter(([, sc]) => sc >= 2.2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([id]) => id);

    // Channel B: SQLite FTS5 BM25 over `facts_fts`
    const ftsRanked = this.searchFactsFts(
      tokenList.map(([t]) => t),
      opts?.volume,
      30
    );

    // Channel C: Optional Pure JS Float32Array vector cosine similarity
    const vectorHits =
      opts?.queryEmbedding && opts.queryEmbedding.length > 0
        ? this.searchFactsByVector(opts.queryEmbedding, opts?.volume, 30)
        : [];
    const vectorRanked = vectorHits.map((v) => v.factId);
    const vectorSimMap = new Map(vectorHits.map((v) => [v.factId, v.sim]));

    // Fetch all candidate facts (automatically filtering out expired facts via getFactsByIds!)
    const allCandidateIds = Array.from(new Set([...lexicalRanked, ...ftsRanked, ...vectorRanked]));
    const factById = this.getFactsByIds(allCandidateIds);

    // Reciprocal Rank Fusion (RRF, K = 60)
    const RRF_K = 60;
    const fusedScores = new Map<string, number>();
    const addRrf = (fid: string, delta: number) => {
      if (!factById.has(fid)) return;
      fusedScores.set(fid, (fusedScores.get(fid) || 0) + delta);
    };

    lexicalRanked.forEach((fid, idx) => addRrf(fid, 1.0 / (RRF_K + idx + 1)));
    ftsRanked.forEach((fid, idx) => addRrf(fid, 0.9 / (RRF_K + idx + 1)));
    vectorRanked.forEach((fid, idx) => {
      const sim = vectorSimMap.get(fid) || 0.3;
      addRrf(fid, (1.15 * Math.min(1, sim + 0.15)) / (RRF_K + idx + 1));
    });

    // Exact subject/alias needle boost + importance weighting
    const qLower = combinedQuery.toLowerCase();
    for (const [fid, f] of factById.entries()) {
      let sc = fusedScores.get(fid) || 0;
      const lex = lexicalScores.get(fid) || 0;
      const exactSubj = f.subject.length >= 2 && qLower.includes(f.subject.toLowerCase());
      const exactAlias = f.aliases.some((al) => al.length >= 2 && qLower.includes(al.toLowerCase()));
      const vecSim = vectorSimMap.get(fid) || 0;

      // Filter weak lexical-only noise unless supported by FTS5/vector/exact match
      if (lex < 2.8 && !exactSubj && !exactAlias && vecSim < 0.35 && !ftsRanked.includes(fid)) {
        fusedScores.delete(fid);
        continue;
      }

      if (exactSubj) sc += 0.045;
      if (exactAlias) sc += 0.055;
      sc *= 0.85 + 0.3 * clampImportance(f.importance);
      fusedScores.set(fid, sc);
    }

    const seedIds = Array.from(fusedScores.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);

    // 2-Hop Light Graph Walk over explicit `linked_fact_ids` (A-MEM graph)
    const graphScores = new Map<string, number>(fusedScores);
    const seedTop = seedIds.slice(0, 4);

    if (seedTop.length > 0) {
      // Hop 1
      const hop1Targets = new Map<number, number>(); // numericId -> propagated weight
      for (const sid of seedTop) {
        const sf = factById.get(sid);
        const baseScore = fusedScores.get(sid) || 0;
        if (!sf || sf.linkedFactIds.length === 0) continue;
        for (const targetNumId of sf.linkedFactIds) {
          hop1Targets.set(
            targetNumId,
            Math.max(hop1Targets.get(targetNumId) || 0, baseScore * 0.55)
          );
        }
      }

      if (hop1Targets.size > 0) {
        const hop1Facts = this.getFactsByNumericIds(Array.from(hop1Targets.keys()), opts?.volume);
        const hop2Targets = new Map<number, number>();

        for (const [numId, hf] of hop1Facts.entries()) {
          factById.set(hf.id, hf);
          const propScore = hop1Targets.get(numId) || 0;
          graphScores.set(hf.id, (graphScores.get(hf.id) || 0) + propScore);

          // Hop 2
          for (const target2 of hf.linkedFactIds) {
            if (target2 === numId) continue;
            hop2Targets.set(
              target2,
              Math.max(hop2Targets.get(target2) || 0, propScore * 0.35)
            );
          }
        }

        if (hop2Targets.size > 0) {
          const hop2Facts = this.getFactsByNumericIds(Array.from(hop2Targets.keys()), opts?.volume);
          for (const [numId2, hf2] of hop2Facts.entries()) {
            factById.set(hf2.id, hf2);
            const propScore2 = hop2Targets.get(numId2) || 0;
            graphScores.set(hf2.id, (graphScores.get(hf2.id) || 0) + propScore2);
          }
        }
      }
    }

    // Also retain implicit alias/entity 2-hop association for newly added facts not yet sleep-linked
    const hopTokens = new Set<string>();
    for (const fid of seedIds.slice(0, 3)) {
      const f = factById.get(fid);
      if (!f) continue;
      for (const al of f.aliases) hopTokens.add(normalizeToken(al));
      for (const [t] of extractTokens(`${f.subject} ${f.relation}`)) {
        if (t.length >= 2) hopTokens.add(t);
      }
    }
    if (hopTokens.size > 0 && seedIds.length > 0) {
      const hopArr = Array.from(hopTokens).slice(0, 20);
      const ph = hopArr.map(() => '?').join(',');
      const hopRows = this.db
        .prepare(
          `SELECT ft.fact_id, SUM(ft.weight) as sc
           FROM fact_tokens ft
           JOIN facts f ON f.id = ft.fact_id
           WHERE ft.token IN (${ph}) AND f.status = 'active' ${opts?.volume ? 'AND f.volume = ?' : ''}
           GROUP BY ft.fact_id
           ORDER BY sc DESC LIMIT 6`
        )
        .all(...hopArr, ...(opts?.volume ? [opts.volume] : []));
      const missingHopIds: string[] = [];
      for (const r of hopRows) {
        const fid = String(r.fact_id);
        if (!graphScores.has(fid) && Number(r.sc || 0) >= 3.2) {
          graphScores.set(fid, 0.008);
          if (!factById.has(fid)) missingHopIds.push(fid);
        }
      }
      if (missingHopIds.length > 0) {
        for (const [k, v] of this.getFactsByIds(missingHopIds).entries()) {
          factById.set(k, v);
        }
      }
    }

    const rankedIds = Array.from(graphScores.entries())
      .filter(([id]) => factById.has(id))
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);

    const matchedFacts: StoredFact[] = [];
    const lines: string[] = [];
    let usedTokens = 0;
    const factTokenCap = Math.max(300, maxTokens - 360);

    for (const fid of rankedIds.slice(0, 12)) {
      const f = factById.get(fid);
      if (!f) continue;
      const scopeHint = f.scope && f.scope !== 'general' ? ` · ${f.scope}` : '';
      const constraintPart = f.constraintText && f.constraintText !== '无' ? `（注意：${f.constraintText}）` : '';
      const temporalPart = f.validTo ? ` [有效至 ${f.validTo}]` : '';
      const refPart = f.refCoord ? ` [ref: ${f.refCoord}]` : '';
      const line = `- **${f.subject}**（${VOLUME_CN[f.volume]}${scopeHint}）：${f.factText}${constraintPart}${temporalPart}${refPart}`;
      const t = estimateTokens(line);
      if (usedTokens + t > factTokenCap && lines.length > 0) break;
      lines.push(line);
      matchedFacts.push(f);
      usedTokens += t;
    }

    // L3 Raw dialogue FTS5 BM25 recall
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
      items = this.listFacts({ volume: opts.volume, status: 'active', limit: 200 }).filter((f) =>
        isFactCurrentlyValid(f.validTo)
      );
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
