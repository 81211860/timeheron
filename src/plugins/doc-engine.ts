import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Context, Service } from '@deepseek-ai/cordis';
import type { DocReadStrategy } from '../types.js';
import { estimateTokens, extractJson } from '../utils/tokens.js';

const require = createRequire(import.meta.url);

declare module '@deepseek-ai/cordis' {
  interface Context {
    docs: DocEngineService;
  }
}

interface SqliteStatement {
  run: (...params: unknown[]) => { changes?: number };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

export interface DocEngineConfig {
  dataDir: string;
}

export interface DocChunkRecord {
  docId: string;
  chunkIdx: number;
  heading: string;
  startLine: number;
  endLine: number;
  content: string;
  estTokens: number;
  isDefinition: boolean;
}

export interface DocInspectResult {
  docId: string;
  filePath: string;
  sizeBytes: number;
  totalLines: number;
  totalChars: number;
  estTokens: number;
  chunkCount: number;
  toc: Array<{ chunkIdx: number; heading: string; startLine: number; endLine: number; estTokens: number }>;
  definitionChunks: number[];
  modelHardCeiling: number;
  strategy: DocReadStrategy;
  directSweetSpotTokens: number;
  recommendedForLookup: 'direct_full' | 'sniper_linked';
  recommendedForWholeDoc: 'direct_full' | 'rolling_ledger';
  indexMs: number;
  cached: boolean;
}

export interface DocSearchLinkedResult {
  filePath: string;
  mode: 'sniper_linked';
  totalDocTokens: number;
  selectedTokens: number;
  noiseReductionPct: number;
  seedChunkIds: number[];
  expandedChunkIds: number[];
  autoLinkedRefs: string[];
  elapsedMs: number;
  markdown: string;
}

export interface DocDeepReadResult {
  filePath: string;
  modeUsed: 'direct_full' | 'rolling_ledger';
  downgradedFromDirect: boolean;
  totalDocTokens: number;
  directSweetSpotTokens: number;
  windowsProcessed: number;
  backRefQueries: string[];
  backFlipChunksCount: number;
  peakWindowTokens: number;
  elapsedMs: number;
  answer: string;
}

interface RollingLedgerState {
  definitionsAndEntities: string[];
  causalTimeline: string[];
  openThreadsAndHooks: string[];
  relevantFindings: string[];
}

const CJK_STOP = new Set([
  '的是', '了我', '我的', '你的', '他的', '她的', '我们', '你们', '他们',
  '一下', '一个', '这个', '那个', '什么', '怎么', '可以', '需要', '帮我',
  '请问', '有没有', '是不是', '能不能', '就是', '因为', '所以', '但是',
  '如果', '已经', '现在', '刚才', '之前', '以后', '时候', '事情', '问题',
  '知道', '觉得', '顺便', '直接', '比较', '非常', '还是', '或者', '以及',
  '关于', '哪些', '哪里', '多少', '如何', '为什么', '并且', '而且', '然后',
  '没有', '不会', '不要', '不能', '应该', '可能', '大概', '其中', '相关',
]);

function normalizeTok(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, '');
}

function buildFtsTokens(text: string, maxTokens = 4500): string[] {
  const seen = new Set<string>();
  const latin = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
  for (const w of latin) {
    if (w.length <= 40) seen.add(normalizeTok(w));
    // Also add hyphen-split parts like C-4 -> c4, appendix
    if (w.includes('-')) {
      const compact = w.replace(/-/g, '');
      if (compact.length >= 2) seen.add(compact);
    }
  }
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i++) {
      const bi = run.slice(i, i + 2);
      if (!CJK_STOP.has(bi)) seen.add(bi);
      if (seen.size >= maxTokens) break;
    }
    if (seen.size >= maxTokens) break;
  }
  return Array.from(seen);
}

function detectHeading(line: string): string | null {
  const t = line.trim();
  if (!t || t.length > 110) return null;
  if (/^#{1,6}\s+.+/.test(t)) return t.replace(/^#+\s*/, '').trim();
  if (/^第[一二三四五六七八九十百千0-9]+[章回节部篇卷][\s：:、.\-].*/.test(t)) return t;
  if (/^第[一二三四五六七八九十百千0-9]+[章回节部篇卷]$/.test(t)) return t;
  if (/^附录\s*[A-Za-z0-9一二三四五六七八九十]+(?:-[A-Za-z0-9]+)?[\s：:、.\-]*.*/.test(t)) return t;
  if (/^(?:Chapter|Section|Appendix|Part)\s+[A-Za-z0-9.\-]+/i.test(t)) return t;
  if (/^(?:export\s+)?(?:async\s+)?(?:class|interface|function)\s+[A-Za-z_][A-Za-z0-9_]*/.test(t)) return t;
  return null;
}

function isDefinitionHeadingOrText(heading: string, content: string): boolean {
  const sample = `${heading}\n${content.slice(0, 350)}`;
  return /(?:术语定义|名词定义|关键定义|人物表|角色表|总则|背景设定|核心设定|Definitions|Glossary)/i.test(sample);
}

/**
 * Extract explicit cross-references inside a chunk so Sniper mode automatically
 * follows links like "附录 C-4", "星澜条款", "第 3.2 条", "Section 4.1", "「破扇子」".
 */
function extractCrossReferences(text: string): string[] {
  const refs = new Set<string>();
  const verbPrefix = /^(?:自动|直接|同时|立即|强制|分别|或者|以及|并且|根据|按照|依据|遵循|适用|触发|执行|违反|详见|参见|参考|见|按|依|据)+/;
  const patterns: RegExp[] = [
    /附录\s*[A-Za-z0-9一二三四五六七八九十]+(?:-[A-Za-z0-9]+)?/g,
    /第\s*[一二三四五六七八九十百0-9]+(?:\.[0-9]+)?\s*[条款章节回]/g,
    /(?:Section|Clause|Appendix|Chapter)\s+[A-Za-z0-9.\-]+/gi,
    /[\u4e00-\u9fff]{2,8}(?:条款|协议|规则|法则|标准|机制|方案|豁免)/g,
    /「([^」]{2,14})」/g,
    /《([^》]{2,18})》/g,
  ];
  for (const pat of patterns) {
    let m: RegExpExecArray | null;
    while ((m = pat.exec(text)) !== null) {
      let val = (m[1] || m[0] || '').trim();
      val = val.replace(verbPrefix, '').trim();
      if (val.length >= 2 && val.length <= 24) {
        refs.add(val);
      }
      if (refs.size >= 14) return Array.from(refs);
    }
  }
  return Array.from(refs);
}

export function computeDirectSweetSpot(
  hardCeilingTokens: number,
  strategy: DocReadStrategy = 'auto'
): { directSweetSpotTokens: number; ratio: number } {
  const ceiling = Math.max(16000, hardCeilingTokens || 200000);
  const ratio = strategy === 'full_first' ? 0.7 : strategy === 'economical' ? 0.25 : 0.55;
  // Reserve at least 8K for system prompt + output tokens even on small 32K models
  const directSweetSpotTokens = Math.max(8000, Math.min(ceiling - 8000, Math.floor(ceiling * ratio)));
  return { directSweetSpotTokens, ratio };
}

/**
 * Open-source-grade Adaptive Large-Document Cognition Engine (Node 26 built-in `node:sqlite`, zero external deps).
 * Solves BOTH:
 * 1. Low-signal massive files (500KB-50MB logs/docs) -> Zero-LLM SQLite FTS5 Sniper + Auto Cross-Reference Expansion
 * 2. Cross-chapter strong-link massive files (novels/contracts/annual reports):
 *    - Automatically uses Elastic Direct Full Read when doc fits model's sweet spot (e.g., <=550K on a 1M model)
 *    - Automatically uses Stateful Rolling Ledger + Live Back-Flip Verification when doc exceeds sweet spot (or on 32K/128K models, or on upstream timeout downgrade)
 */
export class DocEngineService extends Service {
  static inject = ['llm'];

  private db: SqliteDatabase;
  private closed = false;

  constructor(ctx: Context, public config: DocEngineConfig) {
    super(ctx, 'docs');
    fs.mkdirSync(config.dataDir, { recursive: true });
    const dbPath = path.join(config.dataDir, 'doc_index.db');
    const sqliteMod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
    this.db = new sqliteMod.DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS docs (
        doc_id TEXT PRIMARY KEY,
        file_path TEXT UNIQUE NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        total_lines INTEGER NOT NULL,
        total_chars INTEGER NOT NULL,
        est_tokens INTEGER NOT NULL,
        toc_json TEXT NOT NULL,
        definition_chunk_ids TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS doc_chunks (
        doc_id TEXT NOT NULL,
        chunk_idx INTEGER NOT NULL,
        heading TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        content TEXT NOT NULL,
        est_tokens INTEGER NOT NULL,
        is_definition INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (doc_id, chunk_idx)
      );
      CREATE INDEX IF NOT EXISTS idx_doc_chunks_doc ON doc_chunks(doc_id, chunk_idx);

      CREATE VIRTUAL TABLE IF NOT EXISTS doc_chunks_fts USING fts5(
        tokens_text,
        doc_id UNINDEXED,
        chunk_idx UNINDEXED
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

  private async readFullFileText(resolvedPath: string): Promise<string> {
    const ext = path.extname(resolvedPath).toLowerCase();
    if (ext === '.pdf') {
      const pdfParse = require('pdf-parse') as (b: Buffer) => Promise<{ text: string }>;
      const buf = fs.readFileSync(resolvedPath);
      const parsed = await pdfParse(buf);
      return parsed.text || '';
    }
    return fs.readFileSync(resolvedPath, 'utf8');
  }

  private chunkTextStructurally(docId: string, rawText: string): DocChunkRecord[] {
    const lines = rawText.split('\n');
    const TARGET_CHUNK_CHARS = 1800;
    const MAX_CHUNK_CHARS = 2600;

    const chunks: DocChunkRecord[] = [];
    let currentHeading = '开篇 / 文档头部';
    let bufLines: string[] = [];
    let bufStartLine = 1;
    let bufChars = 0;

    const flush = (endLine: number) => {
      if (bufLines.length === 0) return;
      const content = bufLines.join('\n').trim();
      if (!content) {
        bufLines = [];
        bufChars = 0;
        return;
      }
      chunks.push({
        docId,
        chunkIdx: chunks.length,
        heading: currentHeading,
        startLine: bufStartLine,
        endLine,
        content,
        estTokens: estimateTokens(content),
        isDefinition: isDefinitionHeadingOrText(currentHeading, content),
      });
      bufLines = [];
      bufChars = 0;
    };

    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i];
      const detected = detectHeading(line);

      if (detected && bufLines.length > 0 && bufChars >= 80) {
        flush(lineNo - 1);
        currentHeading = detected;
        bufStartLine = lineNo;
      } else if (detected && bufLines.length === 0) {
        currentHeading = detected;
        bufStartLine = lineNo;
      }

      if (bufLines.length === 0) bufStartLine = lineNo;
      bufLines.push(line);
      bufChars += line.length + 1;

      const atParagraphBreak = line.trim() === '' && bufChars >= TARGET_CHUNK_CHARS;
      if (atParagraphBreak || bufChars >= MAX_CHUNK_CHARS) {
        flush(lineNo);
      }
    }

    flush(lines.length);
    return chunks;
  }

  /**
   * Stage 0: Zero-LLM millisecond structural recon + cached SQLite FTS5 indexing.
   */
  async inspectDocument(filePath: string): Promise<DocInspectResult> {
    const t0 = Date.now();
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`文件不存在或不可读: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    const mtimeMs = Math.floor(stat.mtimeMs);
    const sizeBytes = stat.size;

    const cfg = this.ctx.llm.getConfig();
    const hardCeiling = cfg.budgets.hardCeilingTokens || 200000;
    const strategy: DocReadStrategy = cfg.budgets.docReadStrategy || 'auto';
    const { directSweetSpotTokens } = computeDirectSweetSpot(hardCeiling, strategy);

    const existing = this.db
      .prepare('SELECT * FROM docs WHERE file_path = ?')
      .get(resolved);

    if (
      existing &&
      Number(existing.mtime_ms) === mtimeMs &&
      Number(existing.size_bytes) === sizeBytes
    ) {
      const estTokens = Number(existing.est_tokens || 0);
      const toc = JSON.parse(String(existing.toc_json || '[]')) as DocInspectResult['toc'];
      const defIds = JSON.parse(String(existing.definition_chunk_ids || '[]')) as number[];
      return {
        docId: String(existing.doc_id),
        filePath: resolved,
        sizeBytes,
        totalLines: Number(existing.total_lines || 0),
        totalChars: Number(existing.total_chars || 0),
        estTokens,
        chunkCount: toc.length,
        toc: toc.slice(0, 80),
        definitionChunks: defIds,
        modelHardCeiling: hardCeiling,
        strategy,
        directSweetSpotTokens,
        recommendedForLookup: estTokens <= 16000 ? 'direct_full' : 'sniper_linked',
        recommendedForWholeDoc: estTokens <= directSweetSpotTokens ? 'direct_full' : 'rolling_ledger',
        indexMs: Date.now() - t0,
        cached: true,
      };
    }

    const rawText = await this.readFullFileText(resolved);
    const docId = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 14);
    const totalLines = rawText.split('\n').length;
    const totalChars = rawText.length;
    const estTokens = estimateTokens(rawText);
    const chunks = this.chunkTextStructurally(docId, rawText);

    const toc = chunks.map((c) => ({
      chunkIdx: c.chunkIdx,
      heading: c.heading,
      startLine: c.startLine,
      endLine: c.endLine,
      estTokens: c.estTokens,
    }));
    const defIds = chunks.filter((c) => c.isDefinition).map((c) => c.chunkIdx);

    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM doc_chunks WHERE doc_id = ?').run(docId);
      this.db.prepare('DELETE FROM doc_chunks_fts WHERE doc_id = ?').run(docId);
      this.db
        .prepare(
          `INSERT INTO docs (doc_id, file_path, mtime_ms, size_bytes, total_lines, total_chars, est_tokens, toc_json, definition_chunk_ids, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_id) DO UPDATE SET
             file_path = excluded.file_path,
             mtime_ms = excluded.mtime_ms,
             size_bytes = excluded.size_bytes,
             total_lines = excluded.total_lines,
             total_chars = excluded.total_chars,
             est_tokens = excluded.est_tokens,
             toc_json = excluded.toc_json,
             definition_chunk_ids = excluded.definition_chunk_ids,
             indexed_at = excluded.indexed_at`
        )
        .run(
          docId,
          resolved,
          mtimeMs,
          sizeBytes,
          totalLines,
          totalChars,
          estTokens,
          JSON.stringify(toc),
          JSON.stringify(defIds),
          new Date().toISOString()
        );

      const insChunk = this.db.prepare(
        `INSERT INTO doc_chunks (doc_id, chunk_idx, heading, start_line, end_line, content, est_tokens, is_definition)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insFts = this.db.prepare(
        `INSERT INTO doc_chunks_fts (tokens_text, doc_id, chunk_idx) VALUES (?, ?, ?)`
      );

      for (const c of chunks) {
        insChunk.run(
          c.docId,
          c.chunkIdx,
          c.heading,
          c.startLine,
          c.endLine,
          c.content,
          c.estTokens,
          c.isDefinition ? 1 : 0
        );
        const ftsDoc = buildFtsTokens(`${c.heading}\n${c.content}`, 3200).join(' ');
        insFts.run(ftsDoc, c.docId, c.chunkIdx);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      docId,
      filePath: resolved,
      sizeBytes,
      totalLines,
      totalChars,
      estTokens,
      chunkCount: chunks.length,
      toc: toc.slice(0, 80),
      definitionChunks: defIds,
      modelHardCeiling: hardCeiling,
      strategy,
      directSweetSpotTokens,
      recommendedForLookup: estTokens <= 16000 ? 'direct_full' : 'sniper_linked',
      recommendedForWholeDoc: estTokens <= directSweetSpotTokens ? 'direct_full' : 'rolling_ledger',
      indexMs: Date.now() - t0,
      cached: false,
    };
  }

  private getChunksByIndices(docId: string, indices: number[]): DocChunkRecord[] {
    if (indices.length === 0) return [];
    const unique = Array.from(new Set(indices)).sort((a, b) => a - b);
    const ph = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM doc_chunks WHERE doc_id = ? AND chunk_idx IN (${ph}) ORDER BY chunk_idx ASC`)
      .all(docId, ...unique);
    return rows.map((r) => ({
      docId: String(r.doc_id),
      chunkIdx: Number(r.chunk_idx),
      heading: String(r.heading),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      content: String(r.content),
      estTokens: Number(r.est_tokens || 0),
      isDefinition: Number(r.is_definition || 0) === 1,
    }));
  }

  private getAllChunks(docId: string): DocChunkRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM doc_chunks WHERE doc_id = ? ORDER BY chunk_idx ASC')
      .all(docId);
    return rows.map((r) => ({
      docId: String(r.doc_id),
      chunkIdx: Number(r.chunk_idx),
      heading: String(r.heading),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      content: String(r.content),
      estTokens: Number(r.est_tokens || 0),
      isDefinition: Number(r.is_definition || 0) === 1,
    }));
  }

  private searchChunksFts(docId: string, query: string, limit = 6, preferAnd = false): number[] {
    const toks = buildFtsTokens(query, 28).slice(0, 24);
    if (toks.length === 0) return [];
    const runExpr = (expr: string): number[] => {
      try {
        const rows = this.db
          .prepare(
            `SELECT chunk_idx, bm25(doc_chunks_fts) AS rank
             FROM doc_chunks_fts
             WHERE doc_chunks_fts MATCH ? AND doc_id = ?
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(expr, docId, limit);
        return rows.map((r) => Number(r.chunk_idx));
      } catch {
        return [];
      }
    };
    if (preferAnd && toks.length >= 2 && toks.length <= 6) {
      const andHits = runExpr(toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' AND '));
      if (andHits.length > 0) return andHits;
    }
    return runExpr(toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR '));
  }

  /**
   * Mode A: Zero-LLM Millisecond Sniper + Automatic Anti-Amnesia Expansion.
   * Built specifically for huge low-signal files (500KB-50MB) where 95%+ is noise
   * yet hidden cross-references / definitions MUST NOT be lost!
   */
  async searchLinked(
    filePath: string,
    query: string,
    opts?: { maxHits?: number; maxTokens?: number }
  ): Promise<DocSearchLinkedResult> {
    const t0 = Date.now();
    const info = await this.inspectDocument(filePath);
    const maxHits = Math.min(8, Math.max(2, opts?.maxHits ?? 4));
    const maxTokens = Math.min(20000, Math.max(2500, opts?.maxTokens ?? 6500));

    const seedIds = this.searchChunksFts(info.docId, query, maxHits);
    const selectedMap = new Map<number, string>(); // chunkIdx -> reason tag
    for (const id of seedIds) {
      selectedMap.set(id, '核心命中');
    }

    // 1) Attach document definition/glossary chunks (up to 2) so domain terms are never orphaned!
    for (const defId of info.definitionChunks.slice(0, 2)) {
      if (!selectedMap.has(defId)) {
        selectedMap.set(defId, '文档术语/总则定义');
      }
    }

    // 2) Cross-reference following (up to 2 hops across explicit clause/appendix/term references!)
    const autoLinkedRefs: string[] = [];
    const visitedRefs = new Set<string>();
    let frontierIds = [...seedIds];

    for (let hop = 0; hop < 2 && frontierIds.length > 0; hop++) {
      const frontierChunks = this.getChunksByIndices(info.docId, frontierIds);
      const nextFrontier: number[] = [];

      for (const ch of frontierChunks) {
        const refs = extractCrossReferences(`${ch.heading}\n${ch.content}`);
        for (const ref of refs) {
          if (visitedRefs.has(ref)) continue;
          visitedRefs.add(ref);
          const refHits = this.searchChunksFts(info.docId, ref, 2, true);
          for (const rid of refHits) {
            if (!selectedMap.has(rid)) {
              selectedMap.set(rid, `自动追踪关联: ${ref}`);
              autoLinkedRefs.push(ref);
              nextFrontier.push(rid);
            }
          }
          if (selectedMap.size >= 14) break;
        }
        if (selectedMap.size >= 14) break;
      }
      frontierIds = nextFrontier;
    }

    // 3) Neighborhood expansion (±1 chunk) around top-2 seed hits so trailing exceptions aren't cut off
    for (const sid of seedIds.slice(0, 2)) {
      if (sid > 0 && !selectedMap.has(sid - 1) && selectedMap.size < 16) {
        selectedMap.set(sid - 1, '命中前文邻接');
      }
      if (sid + 1 < info.chunkCount && !selectedMap.has(sid + 1) && selectedMap.size < 16) {
        selectedMap.set(sid + 1, '命中后文邻接');
      }
    }

    // Prioritize: core seeds -> definitions -> auto-linked cross-refs -> neighbors, strictly within maxTokens
    const priorityOrder = (idx: number): number => {
      const tag = selectedMap.get(idx) || '';
      if (tag === '核心命中') return 0;
      if (tag === '文档术语/总则定义') return 1;
      if (tag.startsWith('自动追踪关联')) return 2;
      return 3;
    };

    const allCandidateChunks = this.getChunksByIndices(info.docId, Array.from(selectedMap.keys()));
    const prioritized = [...allCandidateChunks].sort((a, b) => priorityOrder(a.chunkIdx) - priorityOrder(b.chunkIdx));

    const kept: DocChunkRecord[] = [];
    let usedTokens = 0;
    for (const ch of prioritized) {
      if (usedTokens + ch.estTokens > maxTokens && kept.length > 0) continue;
      kept.push(ch);
      usedTokens += ch.estTokens;
    }

    // Present kept chunks in original document reading order!
    kept.sort((a, b) => a.chunkIdx - b.chunkIdx);
    const expandedChunkIds = kept.map((c) => c.chunkIdx).filter((id) => !seedIds.includes(id));

    const header = [
      `## 精准狙击与关联扩展结果（零模型噪声过滤）`,
      `- **文件**：${info.filePath}（总计 ${info.totalLines} 行 / 约 ${info.estTokens.toLocaleString()} tokens）`,
      `- **本次提纯**：选出 ${kept.length}/${info.chunkCount} 块（约 ${usedTokens.toLocaleString()} tokens，已过滤 ${Math.max(0, Math.round((1 - usedTokens / Math.max(1, info.estTokens)) * 100))}% 无关噪声）`,
      autoLinkedRefs.length > 0
        ? `- **自动追踪跨段关联**：${Array.from(new Set(autoLinkedRefs)).slice(0, 8).join('、')}`
        : `- **自动追踪跨段关联**：无额外跨段引用`,
      '',
    ].join('\n');

    const body = kept
      .map((c) => {
        const tag = selectedMap.get(c.chunkIdx) || '关联片段';
        return `### [${tag}] ${c.heading} (L${c.startLine}-L${c.endLine})\n${c.content}`;
      })
      .join('\n\n---\n\n');

    const noiseReductionPct = Math.max(0, Math.min(99, Math.round((1 - usedTokens / Math.max(1, info.estTokens)) * 100)));

    return {
      filePath: info.filePath,
      mode: 'sniper_linked',
      totalDocTokens: info.estTokens,
      selectedTokens: usedTokens,
      noiseReductionPct,
      seedChunkIds: seedIds,
      expandedChunkIds,
      autoLinkedRefs: Array.from(new Set(autoLinkedRefs)),
      elapsedMs: Date.now() - t0,
      markdown: kept.length > 0 ? `${header}\n${body}` : `未在 ${info.filePath} 中命中与「${query}」相关的片段。`,
    };
  }

  /**
   * Mode B & C: Adaptive Whole-Document Reader.
   * - Automatically chooses Direct Elastic Full Read if `estTokens <= directSweetSpotTokens`
   *   (with automatic graceful downgrade to Rolling Ledger on upstream timeout/502/context error!)
   * - Automatically uses Stateful Rolling Ledger + Live Back-Flip Verification when `estTokens > directSweetSpotTokens`
   *   so even a 128K (or 32K) model reads a 500K-token novel/contract without losing Half-1 <-> Half-2 links!
   */
  async deepRead(
    filePath: string,
    question: string,
    opts?: {
      forceMode?: 'auto' | 'direct_full' | 'rolling_ledger';
      signal?: AbortSignal;
      onProgress?: (msg: string) => void;
    }
  ): Promise<DocDeepReadResult> {
    const t0 = Date.now();
    const info = await this.inspectDocument(filePath);
    const modePref = opts?.forceMode || 'auto';

    const shouldTryDirect =
      modePref === 'direct_full' ||
      (modePref === 'auto' && info.estTokens <= info.directSweetSpotTokens);

    let downgradedFromDirect = false;

    if (shouldTryDirect) {
      try {
        const rawText = await this.readFullFileText(info.filePath);
        const numberedLines = rawText
          .split('\n')
          .map((l, idx) => `${idx + 1}: ${l}`)
          .join('\n');

        const res = await this.ctx.llm.streamChat({
          role: 'worker',
          messages: [
            {
              role: 'system',
              content:
                '你是顶级长文档精读专家。请通读整份原文，彻底吃透前后文因果、定义、伏笔与矛盾，并准确回答用户的问题。每条关键结论请尽量标注原文行号范围（如 [L12-L35]），严禁编造原文不存在的信息。',
            },
            {
              role: 'user',
              content: `## 阅读任务\n${question}\n\n## 完整原文（${info.filePath}，共 ${info.totalLines} 行）\n${numberedLines}`,
            },
          ],
          temperature: 0.2,
          maxTokens: 4096,
          signal: opts?.signal,
        });

        return {
          filePath: info.filePath,
          modeUsed: 'direct_full',
          downgradedFromDirect: false,
          totalDocTokens: info.estTokens,
          directSweetSpotTokens: info.directSweetSpotTokens,
          windowsProcessed: 1,
          backRefQueries: [],
          backFlipChunksCount: 0,
          peakWindowTokens: info.estTokens,
          elapsedMs: Date.now() - t0,
          answer: res.content.trim(),
        };
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        // Graceful automatic downgrade when proxy/model chokes on large direct prefill!
        console.warn('[DocEngine] Direct full read failed, auto-downgrading to Rolling Ledger:', err instanceof Error ? err.message : err);
        downgradedFromDirect = true;
      }
    }

    // =========================================================================
    // Mode B: Stateful Rolling Ledger + Live Back-Flip Verification
    // =========================================================================
    const allChunks = this.getAllChunks(info.docId);

    // Group chunks into adaptive sequential windows safely inside librarian's calibrated budget:
    // Leave generous room for 1.8x proxy multiplier + 4K rolling ledger + 3K JSON output so Stage 4 NEVER truncates!
    const librarianCap = Math.min(96000, info.modelHardCeiling);
    const WINDOW_TARGET_CHARS = Math.min(28000, Math.max(9000, Math.floor((librarianCap - 10000) / 2.8)));
    const windows: DocChunkRecord[][] = [];
    let curWin: DocChunkRecord[] = [];
    let curChars = 0;

    for (const ch of allChunks) {
      if (curWin.length > 0 && curChars + ch.content.length > WINDOW_TARGET_CHARS) {
        windows.push(curWin);
        curWin = [];
        curChars = 0;
      }
      curWin.push(ch);
      curChars += ch.content.length;
    }
    if (curWin.length > 0) windows.push(curWin);

    let ledger: RollingLedgerState = {
      definitionsAndEntities: [],
      causalTimeline: [],
      openThreadsAndHooks: [],
      relevantFindings: [],
    };
    const collectedBackRefs = new Map<string, number>(); // query -> triggering chunkIdx
    let peakWindowTokens = 0;

    const scannerSystemPrompt = `你是「长文档滚动精读器」的连续阅读状态机。你正在从头到尾顺序通读一份超长文档，**绝不能割裂上下文**！
请严格只输出一个完整闭合的合法 JSON 对象（不要任何多余解释），**每条精炼控制在 40 字以内**，合并保留前情账本的重要内容，绝不丢弃前面尚未闭环的伏笔、人物誓言、术语定义与因果线索：
{
  "definitionsAndEntities": ["保留关键人物/定义/条款 + 本段新增或变化，每条<=40字带[L起-L止]，最多 10 条"],
  "causalTimeline": ["按顺序概括核心事件节点，合并压缩旧流水账，每条<=40字带[L起-L止]，最多 10 条"],
  "openThreadsAndHooks": ["所有伏笔、关键物件、承诺、矛盾、异常信号，每条<=40字带[L起-L止]，最多 10 条"],
  "relevantFindings": ["直接回答用户阅读目标的已核实发现与跨段因果，每条<=50字带[L起-L止]，最多 12 条"],
  "backRefQueries": ["如果本段出现或呼应前文某个物件/条款/人名/地点，列 1~4 个 2~8 字精准关键词（如 '旧折扇'、'青玉虎符'、'藏书楼暗匙'），没有则空数组"]
}`;

    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      if (opts?.signal?.aborted) throw new Error('长文档精读已取消');
      const win = windows[wIdx];
      const startL = win[0].startLine;
      const endL = win[win.length - 1].endLine;
      opts?.onProgress?.(`正在滚动精读第 ${wIdx + 1}/${windows.length} 段 (L${startL}-L${endL})…`);
      const winText = win
        .map((c) => `### [Chunk ${c.chunkIdx} · ${c.heading} · L${c.startLine}-L${c.endLine}]\n${c.content}`)
        .join('\n\n');

      const ledgerJsonStr = JSON.stringify(ledger, null, 2).slice(0, 3200);
      const userPrompt = `## 当前进度：第 ${wIdx + 1}/${windows.length} 段（行号 L${startL}-L${endL}）

## 用户的最终阅读目标
${question}

## 已累积的《前情动态账本》（来自第 1～${wIdx} 段，必须继承并合并更新）
${wIdx === 0 ? '（当前为开篇第一段，请开始建立账本）' : ledgerJsonStr}

## 本段原文（L${startL}-L${endL}）
${winText}`;

      peakWindowTokens = Math.max(peakWindowTokens, estimateTokens(scannerSystemPrompt) + estimateTokens(userPrompt));

      let parsed: Partial<RollingLedgerState & { backRefQueries?: string[] }> | null = null;
      let rawFallbackText = '';
      for (let retry = 0; retry < 2; retry++) {
        try {
          const retryHint =
            retry === 1
              ? '\n\n⚠️ 上一次 JSON 未完整闭合，请务必把每条压到 35 字以内，直接输出完整闭合的合法 JSON！'
              : '';
          const res = await this.ctx.llm.streamChat({
            role: 'librarian',
            messages: [
              { role: 'system', content: scannerSystemPrompt },
              { role: 'user', content: userPrompt + retryHint },
            ],
            temperature: 0.1,
            maxTokens: 4096,
            signal: opts?.signal,
          });
          rawFallbackText = res.content.trim();
          parsed = extractJson<Partial<RollingLedgerState & { backRefQueries?: string[] }>>(rawFallbackText);
          if (parsed) break;
          console.warn(`[DocEngine] Rolling window ${wIdx + 1}/${windows.length} JSON parse failed (attempt ${retry + 1}), len=${rawFallbackText.length}`);
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          if (retry === 1) {
            console.warn(`[DocEngine] Rolling window ${wIdx + 1} failed, keeping previous ledger:`, err);
          }
        }
      }

      if (parsed) {
        const cleanArr = (arr: unknown, fallback: string[], cap: number) =>
          Array.isArray(arr) && arr.length > 0
            ? arr.map((x) => String(x).trim().slice(0, 140)).filter(Boolean).slice(0, cap)
            : fallback;

        ledger = {
          definitionsAndEntities: cleanArr(parsed.definitionsAndEntities, ledger.definitionsAndEntities, 12),
          causalTimeline: cleanArr(parsed.causalTimeline, ledger.causalTimeline, 12),
          openThreadsAndHooks: cleanArr(parsed.openThreadsAndHooks, ledger.openThreadsAndHooks, 12),
          relevantFindings: cleanArr(parsed.relevantFindings, ledger.relevantFindings, 14),
        };

        if (Array.isArray(parsed.backRefQueries)) {
          for (const q of parsed.backRefQueries) {
            const cleanQ = String(q || '').trim();
            if (cleanQ.length >= 2 && cleanQ.length <= 24 && !collectedBackRefs.has(cleanQ)) {
              collectedBackRefs.set(cleanQ, win[0].chunkIdx);
            }
          }
        }
      } else if (rawFallbackText) {
        // Never silently drop a window's discoveries even if JSON was malformed!
        ledger.relevantFindings = [
          ...ledger.relevantFindings.slice(0, 12),
          `[L${startL}-L${endL} 摘要] ${rawFallbackText.replace(/\s+/g, ' ').slice(0, 220)}`,
        ];
      }
    }

    // =========================================================================
    // Pass 2: Millisecond Back-Flip Verification (Priority-Ranked Side-by-Side Original Quotes!)
    // =========================================================================
    const backRefList = Array.from(collectedBackRefs.keys()).slice(0, 10);
    const backFlipScores = new Map<number, number>();
    const bumpFlip = (idx: number, score: number) => {
      if (idx < 0 || idx >= allChunks.length) return;
      backFlipScores.set(idx, (backFlipScores.get(idx) || 0) + score);
    };

    // High priority: direct question hits + scanner-triggered backRefQueries (prefer AND precision!)
    for (const qh of this.searchChunksFts(info.docId, question, 4, false)) bumpFlip(qh, 6);
    for (const q of backRefList) {
      for (const h of this.searchChunksFts(info.docId, q, 3, true)) {
        bumpFlip(h, 5);
      }
    }
    // Also anchor definitions, opening chunk, and closing chunk so beginning <-> end links are never missed!
    for (const d of info.definitionChunks.slice(0, 2)) bumpFlip(d, 4);
    if (allChunks.length > 0) bumpFlip(0, 3);
    if (allChunks.length > 1) bumpFlip(allChunks.length - 1, 4);

    // Rank by relevance score FIRST, select within VERBATIM_BUDGET_TOKENS, THEN sort chronologically!
    const rankedFlipIds = Array.from(backFlipScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([id]) => id);
    const flipChunkMap = new Map(this.getChunksByIndices(info.docId, rankedFlipIds).map((c) => [c.chunkIdx, c]));

    const VERBATIM_BUDGET_TOKENS = 10000;
    const keptBackFlip: DocChunkRecord[] = [];
    let verbatimUsed = 0;
    for (const id of rankedFlipIds) {
      const ch = flipChunkMap.get(id);
      if (!ch) continue;
      if (verbatimUsed + ch.estTokens > VERBATIM_BUDGET_TOKENS && keptBackFlip.length >= 2) continue;
      keptBackFlip.push(ch);
      verbatimUsed += ch.estTokens;
      if (keptBackFlip.length >= 8) break;
    }
    keptBackFlip.sort((a, b) => a.chunkIdx - b.chunkIdx);

    const verbatimSection = keptBackFlip
      .map((c) => `### [原文核对 · ${c.heading} · L${c.startLine}-L${c.endLine}]\n${c.content}`)
      .join('\n\n---\n\n');

    // =========================================================================
    // Pass 3: Strong Model Final Cross-Chapter Synthesis
    // =========================================================================
    const synthesisPrompt = `你是顶级长文档精读分析师。你已通过「滚动前情账本 + 双向回翻原文」完整通读了超长文档 ${info.filePath}（共 ${info.totalLines} 行，分 ${windows.length} 段顺序读完）。

## 用户的阅读问题
${question}

## 全篇《动态阅读账本》汇总
### 1. 人物、定义与核心条款
${ledger.definitionsAndEntities.map((x) => `- ${x}`).join('\n') || '- （无）'}

### 2. 全篇因果主线
${ledger.causalTimeline.map((x) => `- ${x}`).join('\n') || '- （无）'}

### 3. 伏笔、悬念与前后呼应线索
${ledger.openThreadsAndHooks.map((x) => `- ${x}`).join('\n') || '- （无）'}

### 4. 已收集的关键发现
${ledger.relevantFindings.map((x) => `- ${x}`).join('\n') || '- （无）'}

## 双向回翻调出的前后文原始对照段落（供你 100% 无损逐字核验前后因果！）
${verbatimSection || '（无额外回翻段落）'}

## 输出要求
1. 把上半部与下半部的因果联系、伏笔回收、条款冲突或人物演变彻底讲透，逻辑清晰、说人话，**控制在 500～1,000 字以内直接讲清核心事实并完整收尾**。
2. 关键事实、引用或伏笔尽量附上原文行号坐标（如 \`[L24-L38]\`），严禁编造原文中不存在的细节。`;

    peakWindowTokens = Math.max(peakWindowTokens, estimateTokens(synthesisPrompt));

    const finalRes = await this.ctx.llm.streamChat({
      role: 'worker',
      messages: [{ role: 'user', content: synthesisPrompt }],
      temperature: 0.25,
      maxTokens: 12288,
      signal: opts?.signal,
    });

    let answerText = finalRes.content.trim();
    const looksTruncated = answerText.length > 0 && !/[。！？.!?」』”"）)\*`]$/.test(answerText);
    if (!answerText || looksTruncated) {
      // Safeguard if a reasoning model spent its output budget inside reasoning_content
      const fallbackRes = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: synthesisPrompt }],
        temperature: 0.2,
        maxTokens: 4096,
        signal: opts?.signal,
      });
      if (fallbackRes.content.trim().length > answerText.length) {
        answerText = fallbackRes.content.trim();
      } else if (!answerText) {
        answerText = finalRes.reasoning.trim();
      }
    }

    return {
      filePath: info.filePath,
      modeUsed: 'rolling_ledger',
      downgradedFromDirect,
      totalDocTokens: info.estTokens,
      directSweetSpotTokens: info.directSweetSpotTokens,
      windowsProcessed: windows.length,
      backRefQueries: backRefList,
      backFlipChunksCount: keptBackFlip.length,
      peakWindowTokens,
      elapsedMs: Date.now() - t0,
      answer: answerText,
    };
  }
}
