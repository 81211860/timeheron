import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { Context, Service } from '@deepseek-ai/cordis';
import type { ChatMessage, DocReadStrategy } from '../types.js';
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

export interface KnowledgeSearchHit {
  docId: string;
  filePath: string;
  chunkIdx: number;
  heading: string;
  startLine: number;
  endLine: number;
  snippet: string;
  estTokens: number;
}

export interface KnowledgeSearchResult {
  query: string;
  folderPrefix?: string;
  totalHits: number;
  elapsedMs: number;
  hits: KnowledgeSearchHit[];
  markdown: string;
}

export interface IndexedFolderSummary {
  folder: string;
  indexed: number;
  skipped: number;
  failed: number;
  removed: number;
  warnings: string[];
}

interface RollingLedgerState {
  definitionsAndEntities: string[];
  causalTimeline: string[];
  openThreadsAndHooks: string[];
  relevantFindings: string[];
}

const MAX_INDEXABLE_FILE_BYTES = 20 * 1024 * 1024; // 20 MB guardrail

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.cache',
  '.idea',
  '.vscode',
]);

const INDEXABLE_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.log',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.sh',
  '.toml',
  '.ini',
  '.conf',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svg',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.7z',
  '.rar',
  '.dmg',
  '.pkg',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.bin',
  '.iso',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
]);

const CJK_STOP = new Set([
  '的是', '了我', '我的', '你的', '他的', '她的', '我们', '你们', '他们',
  '一下', '一个', '这个', '那个', '什么', '怎么', '可以', '需要', '帮我',
  '请问', '有没有', '是不是', '能不能', '就是', '因为', '所以', '但是',
  '如果', '已经', '现在', '刚才', '之前', '以后', '时候', '事情', '问题',
  '知道', '觉得', '顺便', '直接', '比较', '非常', '还是', '或者', '以及',
  '关于', '哪些', '哪里', '多少', '如何', '为什么', '并且', '而且', '然后',
  '没有', '不会', '不要', '不能', '应该', '可能', '大概', '其中', '相关',
]);

function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function normalizeTok(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, '');
}

function buildFtsTokens(text: string, maxTokens = 4500): string[] {
  const seen = new Set<string>();
  const latin = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
  for (const w of latin) {
    if (w.length <= 40) seen.add(normalizeTok(w));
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

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTagTexts(xml: string, tagRegex: RegExp): string {
  let out = '';
  let m: RegExpExecArray | null;
  tagRegex.lastIndex = 0;
  while ((m = tagRegex.exec(xml)) !== null) {
    if (m[1]) out += decodeXmlEntities(m[1]);
  }
  return out;
}

/**
 * Pure JS `.docx` extractor via `jszip` (`word/document.xml` paragraphs, headings, and tables -> Markdown).
 */
export async function parseDocxBuffer(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const docFile = zip.file('word/document.xml');
  if (!docFile) return '';
  const xml = await docFile.async('string');

  const lines: string[] = [];

  const extractParagraphText = (pXml: string): { headingLevel: number; text: string } => {
    let headingLevel = 0;
    const styleMatch = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
    if (styleMatch && styleMatch[1]) {
      const val = styleMatch[1];
      const hMatch = val.match(/^(?:Heading|标题|Title)\s*([1-6])?$/i) || val.match(/^([1-6])$/);
      if (hMatch) {
        headingLevel = hMatch[1] ? Math.min(6, Math.max(1, Number(hMatch[1]))) : 1;
      }
    }

    const withBreaks = pXml
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<w:cr\b[^>]*\/>/g, '\n');

    const parts: string[] = [];
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|(\n|\t)/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(withBreaks)) !== null) {
      if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]));
      else if (tm[2] !== undefined) parts.push(tm[2]);
    }
    return { headingLevel, text: parts.join('').trim() };
  };

  // Extract body block elements in document order: tables (<w:tbl>) and top-level paragraphs (<w:p>)
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let bm: RegExpExecArray | null;
  while ((bm = blockRe.exec(bodyXml)) !== null) {
    const block = bm[0];
    if (block.startsWith('<w:tbl')) {
      const rows: string[][] = [];
      const trRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let trm: RegExpExecArray | null;
      while ((trm = trRe.exec(block)) !== null) {
        const cells: string[] = [];
        const tcRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        let tcm: RegExpExecArray | null;
        while ((tcm = tcRe.exec(trm[1])) !== null) {
          const cellParas: string[] = [];
          const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
          let pm: RegExpExecArray | null;
          while ((pm = pRe.exec(tcm[1])) !== null) {
            const { text } = extractParagraphText(pm[0]);
            if (text) cellParas.push(text);
          }
          cells.push(cellParas.join(' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
        }
        if (cells.some((c) => c.length > 0)) {
          rows.push(cells);
        }
      }
      if (rows.length > 0) {
        const colCount = Math.max(...rows.map((r) => r.length));
        const padRow = (r: string[]) => {
          const out = [...r];
          while (out.length < colCount) out.push('');
          return `| ${out.join(' | ')} |`;
        };
        lines.push('');
        lines.push(padRow(rows[0]));
        lines.push(`| ${Array(colCount).fill('---').join(' | ')} |`);
        for (let rIdx = 1; rIdx < rows.length; rIdx++) {
          lines.push(padRow(rows[rIdx]));
        }
        lines.push('');
      }
    } else {
      const { headingLevel, text } = extractParagraphText(block);
      if (!text) continue;
      if (headingLevel > 0) {
        lines.push(`${'#'.repeat(headingLevel)} ${text}`);
      } else {
        lines.push(text);
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function excelColRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

/**
 * Pure JS `.xlsx` extractor via `jszip` (`sharedStrings.xml` + workbook sheets -> Markdown tables).
 */
export async function parseXlsxBuffer(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);

  // 1. Parse sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let sim: RegExpExecArray | null;
    while ((sim = siRe.exec(ssXml)) !== null) {
      const text = extractXmlTagTexts(sim[1], /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g);
      sharedStrings.push(text);
    }
  }

  // 2. Discover sheet names & XML targets via workbook.xml + workbook.xml.rels
  const relTargets = new Map<string, string>();
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');
  if (relsFile) {
    const relsXml = await relsFile.async('string');
    const relRe = /<Relationship\b([^>]+)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const attrs = rm[1];
      const idM = attrs.match(/\bId="([^"]+)"/);
      const targetM = attrs.match(/\bTarget="([^"]+)"/);
      if (idM && targetM) {
        let target = targetM[1].replace(/^\/+/, '');
        if (!target.startsWith('xl/')) target = `xl/${target}`;
        relTargets.set(idM[1], target);
      }
    }
  }

  const sheets: Array<{ name: string; filePath: string }> = [];
  const wbFile = zip.file('xl/workbook.xml');
  if (wbFile) {
    const wbXml = await wbFile.async('string');
    const sheetRe = /<sheet\b([^>]+)\/?>/g;
    let sm: RegExpExecArray | null;
    let idx = 1;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const attrs = sm[1];
      const nameM = attrs.match(/\bname="([^"]+)"/);
      const rIdM = attrs.match(/\br:id="([^"]+)"/);
      const name = nameM ? decodeXmlEntities(nameM[1]) : `Sheet${idx}`;
      const target = (rIdM && relTargets.get(rIdM[1])) || `xl/worksheets/sheet${idx}.xml`;
      sheets.push({ name, filePath: target });
      idx++;
    }
  }

  if (sheets.length === 0) {
    const sheetFiles = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/(\d+)/)?.[1] || 0);
        const nb = Number(b.match(/(\d+)/)?.[1] || 0);
        return na - nb;
      });
    for (let i = 0; i < sheetFiles.length; i++) {
      sheets.push({ name: `Sheet${i + 1}`, filePath: sheetFiles[i] });
    }
  }

  // 3. Extract each sheet as Markdown table
  const sections: string[] = [];
  for (const sheet of sheets) {
    const f = zip.file(sheet.filePath);
    if (!f) continue;
    const xml = await f.async('string');

    const rows: string[][] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowCells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
      let cm: RegExpExecArray | null;
      let sequentialCol = 0;

      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1] ?? cm[3] ?? '';
        const inner = cm[2] ?? '';
        const refM = attrs.match(/\br="([^"]+)"/);
        const typeM = attrs.match(/\bt="([^"]+)"/);
        const colIdx = refM ? excelColRefToIndex(refM[1]) : sequentialCol;
        sequentialCol = colIdx + 1;

        let val = '';
        const cellType = typeM ? typeM[1] : '';
        if (cellType === 'inlineStr') {
          val = extractXmlTagTexts(inner, /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g);
        } else {
          const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
          if (cellType === 's') {
            const ssIdx = Number(rawV);
            val = Number.isInteger(ssIdx) && ssIdx >= 0 && ssIdx < sharedStrings.length
              ? sharedStrings[ssIdx]
              : rawV;
          } else if (cellType === 'b') {
            val = rawV === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = rawV;
          }
        }

        const safeCell = val.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
        if (colIdx < 120) {
          while (rowCells.length <= colIdx) rowCells.push('');
          rowCells[colIdx] = safeCell;
        }
      }

      // Trim trailing empty cells
      while (rowCells.length > 0 && rowCells[rowCells.length - 1] === '') {
        rowCells.pop();
      }
      if (rowCells.length > 0 && rowCells.some((c) => c.length > 0)) {
        rows.push(rowCells);
      }
    }

    if (rows.length === 0) continue;
    const colCount = Math.min(80, Math.max(...rows.map((r) => r.length)));
    const formatRow = (r: string[]) => {
      const padded = r.slice(0, colCount);
      while (padded.length < colCount) padded.push('');
      return `| ${padded.join(' | ')} |`;
    };

    const mdLines: string[] = [
      `## Sheet: ${sheet.name}`,
      '',
      formatRow(rows[0]),
      `| ${Array(colCount).fill('---').join(' | ')} |`,
    ];
    for (let i = 1; i < rows.length; i++) {
      mdLines.push(formatRow(rows[i]));
    }
    sections.push(mdLines.join('\n'));
  }

  return sections.join('\n\n').trim();
}

/**
 * Pure JS `.pptx` extractor via `jszip` (numerically ordered slides + speaker notes -> Markdown).
 */
export async function parsePptxBuffer(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const slideEntries = Object.keys(zip.files)
    .map((name) => {
      const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { name, num: Number(m[1]) } : null;
    })
    .filter((x): x is { name: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num);

  const extractDrawingParagraphs = (xml: string): string[] => {
    const out: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pRe.exec(xml)) !== null) {
      const withBr = pm[1].replace(/<a:br\b[^>]*\/>/g, '\n');
      const parts: string[] = [];
      const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|(\n)/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(withBr)) !== null) {
        if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]));
        else if (tm[2] !== undefined) parts.push('\n');
      }
      const line = parts.join('').trim();
      if (line) out.push(line);
    }
    return out;
  };

  const slidesOut: string[] = [];
  for (const s of slideEntries) {
    const file = zip.file(s.name);
    if (!file) continue;
    const xml = await file.async('string');
    const paras = extractDrawingParagraphs(xml);

    const notesFile = zip.file(`ppt/notesSlides/notesSlide${s.num}.xml`);
    let notes: string[] = [];
    if (notesFile) {
      const nXml = await notesFile.async('string');
      notes = extractDrawingParagraphs(nXml).filter((l) => l !== String(s.num));
    }

    const lines: string[] = [`## Slide ${s.num}`];
    if (paras.length > 0) {
      lines.push(...paras);
    } else {
      lines.push('（此页无文字内容）');
    }
    if (notes.length > 0) {
      lines.push(`[演讲备注] ${notes.join(' ')}`);
    }
    slidesOut.push(lines.join('\n'));
  }

  return slidesOut.join('\n\n').trim();
}

function detectHeading(line: string): string | null {
  const t = line.trim();
  if (!t || t.length > 110) return null;
  if (/^#{1,6}\s+.+/.test(t)) return t.replace(/^#+\s*/, '').trim();
  if (/^第[一二三四五六七八九十百千0-9]+[章回节部篇卷][\s：:、.\-].*/.test(t)) return t;
  if (/^第[一二三四五六七八九十百千0-9]+[章回节部篇卷]$/.test(t)) return t;
  if (/^附录\s*[A-Za-z0-9一二三四五六七八九十]+(?:-[A-Za-z0-9]+)?[\s：:、.\-]*.*/.test(t)) return t;
  if (/^(?:Chapter|Section|Appendix|Part|Slide|Sheet)\s+[A-Za-z0-9.\-:]+/i.test(t)) return t;
  if (/^(?:export\s+)?(?:async\s+)?(?:class|interface|function)\s+[A-Za-z_][A-Za-z0-9_]*/.test(t)) return t;
  return null;
}

function isDefinitionHeadingOrText(heading: string, content: string): boolean {
  const sample = `${heading}\n${content.slice(0, 350)}`;
  return /(?:术语定义|名词定义|关键定义|人物表|角色表|总则|背景设定|核心设定|Definitions|Glossary)/i.test(sample);
}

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
  const ceiling = Math.max(4096, hardCeilingTokens || 200000);
  const ratio = strategy === 'full_first' ? 0.7 : strategy === 'economical' ? 0.25 : 0.55;
  const reserve = Math.min(8000, Math.max(1536, Math.floor(ceiling * 0.35)));
  const directSweetSpotTokens = Math.max(2048, Math.min(ceiling - reserve, Math.floor(ceiling * ratio)));
  return { directSweetSpotTokens, ratio };
}

/**
 * P1-13: Dynamically compute Rolling Ledger window target chars from the actual context window
 * and calibrated token multiplier (small 8K/16K/24K windows are no longer hard-locked at 9000!).
 */
export function computeRollingWindowTargetChars(
  hardCeilingTokens: number,
  modelMultiplier = 1.25
): number {
  const effectiveCap = Math.min(96000, Math.max(4096, hardCeilingTokens || 24000));
  const reserveTokens = Math.min(
    Math.floor(effectiveCap * 0.45),
    Math.max(2048, Math.floor(effectiveCap * 0.32))
  );
  const availableTokens = Math.max(800, effectiveCap - reserveTokens);
  const safeChars = Math.floor(availableTokens / (1.35 * Math.max(1.08, modelMultiplier)));
  return Math.min(28000, Math.max(1200, safeChars));
}

function isPathIgnoredOrUnindexable(filePath: string): boolean {
  const parts = filePath.split(path.sep);
  for (const part of parts) {
    if (!part) continue;
    if (IGNORED_DIRS.has(part)) return true;
  }
  const base = path.basename(filePath);
  if (base.startsWith('.') || base.startsWith('~$')) return true;
  const ext = path.extname(base).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  if (!INDEXABLE_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Adaptive Large-Document Cognition Engine + Managed Knowledge Folder Indexer (`node:sqlite`, WAL mode).
 * Supports:
 * - Pure JS Office parsing (`.docx`, `.xlsx`, `.pptx`) via `jszip` + `.pdf` + Markdown/text/code
 * - Zero-LLM SQLite FTS5 Sniper + Auto Cross-Reference Expansion
 * - Adaptive Direct Full Read with calibrated Stage 4 overflow protection (auto-downgrades instead of silently truncating)
 * - Dynamic Rolling Ledger sized to the real context window
 * - Debounced incremental folder watchers (`authorizedFolders`) with 20MB guardrail & prefix-scoped knowledge search
 */
export class DocEngineService extends Service {
  static inject = ['llm'];

  private db: SqliteDatabase;
  private closed = false;
  private watchers = new Map<string, fs.FSWatcher>();
  private pendingChanges = new Set<string>();
  private watcherDebounceTimer: NodeJS.Timeout | null = null;
  private flushQueue: Promise<void> = Promise.resolve();
  private unsubConfig: (() => void) | null = null;

  constructor(ctx: Context, public config: DocEngineConfig) {
    super(ctx, 'docs');
    fs.mkdirSync(config.dataDir, { recursive: true });
    const dbPath = path.join(config.dataDir, 'doc_index.db');
    const sqliteMod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
    this.db = new sqliteMod.DatabaseSync(dbPath);
    this.initSchema();

    // FEAT-4: Auto-sync authorized folder watchers on startup and config changes; clean up on disposal
    ctx.effect(() => {
      try {
        this.syncAuthorizedFolderWatchers();
      } catch (err) {
        console.warn('[DocEngine] initial watcher sync warning:', err instanceof Error ? err.message : err);
      }

      if (typeof this.ctx.llm.onConfigUpdated === 'function') {
        this.unsubConfig = this.ctx.llm.onConfigUpdated((cfg) => {
          try {
            this.syncAuthorizedFolderWatchers(cfg.proactive?.authorizedFolders || []);
          } catch (err) {
            console.warn('[DocEngine] watcher resync failed:', err instanceof Error ? err.message : err);
          }
        });
      }

      return () => {
        if (this.unsubConfig) {
          this.unsubConfig();
          this.unsubConfig = null;
        }
        this.stopAllWatchers();
      };
    });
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

  stopAllWatchers(): void {
    if (this.watcherDebounceTimer) {
      clearTimeout(this.watcherDebounceTimer);
      this.watcherDebounceTimer = null;
    }
    this.pendingChanges.clear();
    for (const [, watcher] of this.watchers.entries()) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.unsubConfig) {
      this.unsubConfig();
      this.unsubConfig = null;
    }
    this.stopAllWatchers();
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
    if (ext === '.docx') {
      return parseDocxBuffer(fs.readFileSync(resolvedPath));
    }
    if (ext === '.xlsx') {
      return parseXlsxBuffer(fs.readFileSync(resolvedPath));
    }
    if (ext === '.pptx') {
      return parsePptxBuffer(fs.readFileSync(resolvedPath));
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
   * Supports `~/` expansion and pure JS `.docx`/`.xlsx`/`.pptx` + `.pdf` + text files.
   */
  async inspectDocument(filePath: string): Promise<DocInspectResult> {
    const t0 = Date.now();
    const resolved = path.resolve(expandHomePath(filePath));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(`无权限访问文件 (${code}): ${resolved}`);
      }
      throw new Error(`文件不存在或不可读: ${resolved}`);
    }
    if (!stat.isFile()) {
      throw new Error(`目标路径不是常规文件: ${resolved}`);
    }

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

    this.db.exec('BEGIN IMMEDIATE');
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
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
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

  /**
   * FEAT-4: Remove a deleted/unindexed document from `doc_index.db`.
   */
  removeDocumentFromIndex(filePath: string): boolean {
    if (this.closed) return false;
    const resolved = path.resolve(expandHomePath(filePath));
    const existing = this.db
      .prepare('SELECT doc_id FROM docs WHERE file_path = ?')
      .get(resolved);
    if (!existing) return false;

    const docId = String(existing.doc_id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM doc_chunks_fts WHERE doc_id = ?').run(docId);
      this.db.prepare('DELETE FROM doc_chunks WHERE doc_id = ?').run(docId);
      this.db.prepare('DELETE FROM docs WHERE doc_id = ?').run(docId);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * FEAT-4: Incrementally index an authorized folder into `doc_index.db`.
   * Ignores `node_modules`/`.git`/hidden/binary files and enforces the 20MB single-file guardrail.
   * Gracefully skips macOS `EACCES`/`EPERM` subdirectories with warnings without aborting!
   */
  async indexAuthorizedFolder(
    folderPath: string,
    opts?: { maxFiles?: number }
  ): Promise<IndexedFolderSummary> {
    const resolved = path.resolve(expandHomePath(folderPath));
    const maxFiles = Math.max(1, Math.min(2000, opts?.maxFiles ?? 500));
    const warnings: string[] = [];
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    let removed = 0;

    let rootStat: fs.Stats;
    try {
      rootStat = fs.statSync(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
      const msg = `无法访问知识目录 (${code}): ${resolved}`;
      warnings.push(msg);
      console.warn(`[DocEngine] ${msg}`);
      return { folder: resolved, indexed, skipped, failed, removed, warnings };
    }
    if (!rootStat.isDirectory()) {
      warnings.push(`目标路径不是目录: ${resolved}`);
      return { folder: resolved, indexed, skipped, failed, removed, warnings };
    }

    const discoveredFiles: string[] = [];
    const seenOnDisk = new Set<string>();

    const walk = (dir: string) => {
      if (discoveredFiles.length >= maxFiles) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
        if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
          const msg = `跳过无权限或不可读取目录 (${code}): ${dir}`;
          warnings.push(msg);
          console.warn(`[DocEngine] ${msg}`);
          return;
        }
        throw err;
      }

      for (const ent of entries) {
        if (discoveredFiles.length >= maxFiles) break;
        if (ent.name.startsWith('.') || IGNORED_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          if (isPathIgnoredOrUnindexable(full)) {
            skipped++;
            continue;
          }
          let st: fs.Stats;
          try {
            st = fs.statSync(full);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
            if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') {
              warnings.push(`跳过不可访问文件 (${code}): ${full}`);
              skipped++;
              continue;
            }
            throw err;
          }
          if (st.size > MAX_INDEXABLE_FILE_BYTES) {
            skipped++;
            continue;
          }
          seenOnDisk.add(full);
          discoveredFiles.push(full);
        }
      }
    };

    walk(resolved);

    for (const file of discoveredFiles) {
      if (this.closed) break;
      try {
        await this.inspectDocument(file);
        indexed++;
      } catch (err) {
        failed++;
        warnings.push(`索引失败 ${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Remove stale DB entries under this folder that no longer exist on disk
    if (!this.closed) {
      const prefixLike = `${escapeSqlLike(resolved + path.sep)}%`;
      const existingRows = this.db
        .prepare("SELECT file_path FROM docs WHERE file_path LIKE ? ESCAPE '\\'")
        .all(prefixLike);
      for (const row of existingRows) {
        const fp = String(row.file_path);
        if (!seenOnDisk.has(fp) && !fs.existsSync(fp)) {
          if (this.removeDocumentFromIndex(fp)) removed++;
        }
      }
    }

    return { folder: resolved, indexed, skipped, failed, removed, warnings };
  }

  /**
   * FEAT-4: Synchronize debounced incremental fs.watch listeners across `authorizedFolders`.
   */
  syncAuthorizedFolderWatchers(folders?: string[]): { watchedFolders: string[]; warnings: string[] } {
    if (this.closed) return { watchedFolders: [], warnings: [] };
    const rawList = folders ?? this.ctx.llm.getConfig().proactive?.authorizedFolders ?? [];
    const desired = new Set<string>();
    const warnings: string[] = [];

    for (const f of rawList) {
      if (!f || !f.trim()) continue;
      desired.add(path.resolve(expandHomePath(f)));
    }

    // Close watchers for folders no longer authorized
    for (const [dir, w] of this.watchers.entries()) {
      if (!desired.has(dir)) {
        try {
          w.close();
        } catch {
          // ignore
        }
        this.watchers.delete(dir);
      }
    }

    // Attach watchers for newly authorized folders
    for (const dir of desired) {
      if (this.watchers.has(dir)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(dir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
        warnings.push(`无法监听目录 (${code}): ${dir}`);
        continue;
      }
      if (!st.isDirectory()) continue;

      const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
        if (this.closed || !filename) return;
        const rel = filename.toString();
        const full = path.resolve(dir, rel);
        if (isPathIgnoredOrUnindexable(full)) return;
        this.enqueueIncrementalPath(full);
      };

      try {
        let watcher: fs.FSWatcher;
        try {
          watcher = fs.watch(dir, { recursive: true }, onFsEvent);
        } catch {
          watcher = fs.watch(dir, onFsEvent);
        }
        watcher.on('error', (err) => {
          console.warn(`[DocEngine] watcher error on ${dir}:`, err instanceof Error ? err.message : err);
        });
        this.watchers.set(dir, watcher);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code || 'ERR';
        warnings.push(`目录监听启动失败 (${code}): ${dir}`);
      }
    }

    return {
      watchedFolders: Array.from(this.watchers.keys()),
      warnings,
    };
  }

  private enqueueIncrementalPath(fullPath: string, debounceMs = 800): void {
    if (this.closed) return;
    this.pendingChanges.add(fullPath);
    if (this.watcherDebounceTimer) clearTimeout(this.watcherDebounceTimer);
    this.watcherDebounceTimer = setTimeout(() => {
      this.watcherDebounceTimer = null;
      const batch = Array.from(this.pendingChanges);
      this.pendingChanges.clear();
      this.flushQueue = this.flushQueue
        .catch(() => {})
        .then(() => this.processIncrementalBatch(batch));
    }, debounceMs);
    this.watcherDebounceTimer.unref();
  }

  private async processIncrementalBatch(paths: string[]): Promise<void> {
    for (const fullPath of paths) {
      if (this.closed) return;
      if (isPathIgnoredOrUnindexable(fullPath)) continue;
      try {
        if (!fs.existsSync(fullPath)) {
          this.removeDocumentFromIndex(fullPath);
          continue;
        }
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > MAX_INDEXABLE_FILE_BYTES) {
          this.removeDocumentFromIndex(fullPath);
          continue;
        }
        await this.inspectDocument(fullPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          this.removeDocumentFromIndex(fullPath);
        } else if (code !== 'EACCES' && code !== 'EPERM') {
          console.warn(
            `[DocEngine] incremental index skipped for ${fullPath}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }
  }

  getWatcherStatus(): { watchedFolders: string[]; indexedDocCount: number; pendingChanges: number } {
    const row = this.db.prepare('SELECT COUNT(*) as c FROM docs').get();
    return {
      watchedFolders: Array.from(this.watchers.keys()),
      indexedDocCount: Number(row?.c || 0),
      pendingChanges: this.pendingChanges.size,
    };
  }

  /**
   * FEAT-4: List indexed documents in `doc_index.db`, optionally scoped to a directory prefix.
   */
  listIndexedDocuments(
    folderPrefix?: string,
    limit = 200
  ): Array<{
    docId: string;
    filePath: string;
    sizeBytes: number;
    estTokens: number;
    chunkCount: number;
    indexedAt: string;
  }> {
    const cap = Math.max(1, Math.min(1000, limit));
    let rows: Array<Record<string, unknown>>;
    if (folderPrefix && folderPrefix.trim()) {
      const resolvedPrefix = path.resolve(expandHomePath(folderPrefix));
      const likePattern = `${escapeSqlLike(resolvedPrefix + path.sep)}%`;
      rows = this.db
        .prepare(
          `SELECT doc_id, file_path, size_bytes, est_tokens, toc_json, indexed_at
           FROM docs
           WHERE file_path = ? OR file_path LIKE ? ESCAPE '\\'
           ORDER BY indexed_at DESC
           LIMIT ?`
        )
        .all(resolvedPrefix, likePattern, cap);
    } else {
      rows = this.db
        .prepare(
          `SELECT doc_id, file_path, size_bytes, est_tokens, toc_json, indexed_at
           FROM docs
           ORDER BY indexed_at DESC
           LIMIT ?`
        )
        .all(cap);
    }

    return rows.map((r) => {
      let chunkCount = 0;
      try {
        const toc = JSON.parse(String(r.toc_json || '[]'));
        if (Array.isArray(toc)) chunkCount = toc.length;
      } catch {
        chunkCount = 0;
      }
      return {
        docId: String(r.doc_id),
        filePath: String(r.file_path),
        sizeBytes: Number(r.size_bytes || 0),
        estTokens: Number(r.est_tokens || 0),
        chunkCount,
        indexedAt: String(r.indexed_at || ''),
      };
    });
  }

  /**
   * FEAT-4: Search across the indexed knowledge base (`doc_index.db`) with optional exact directory-prefix filtering.
   */
  searchKnowledgeBase(
    query: string,
    opts?: { folderPrefix?: string; maxHits?: number; maxTokens?: number }
  ): KnowledgeSearchResult {
    const t0 = Date.now();
    const maxHits = Math.max(1, Math.min(20, opts?.maxHits ?? 8));
    const maxTokens = Math.max(800, Math.min(16000, opts?.maxTokens ?? 4500));
    const resolvedPrefix =
      opts?.folderPrefix && opts.folderPrefix.trim()
        ? path.resolve(expandHomePath(opts.folderPrefix))
        : undefined;

    const toks = buildFtsTokens(query, 28).slice(0, 24);
    if (toks.length === 0) {
      return {
        query,
        folderPrefix: resolvedPrefix,
        totalHits: 0,
        elapsedMs: Date.now() - t0,
        hits: [],
        markdown: '请输入有效的检索关键词。',
      };
    }

    const ftsExpr = toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    let rows: Array<Record<string, unknown>> = [];
    try {
      if (resolvedPrefix) {
        const likePattern = `${escapeSqlLike(resolvedPrefix + path.sep)}%`;
        rows = this.db
          .prepare(
            `SELECT d.doc_id, d.file_path, c.chunk_idx, c.heading, c.start_line, c.end_line, c.content, c.est_tokens,
                    bm25(doc_chunks_fts) AS rank
             FROM doc_chunks_fts fts
             JOIN docs d ON d.doc_id = fts.doc_id
             JOIN doc_chunks c ON c.doc_id = fts.doc_id AND c.chunk_idx = fts.chunk_idx
             WHERE doc_chunks_fts MATCH ?
               AND (d.file_path = ? OR d.file_path LIKE ? ESCAPE '\\')
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(ftsExpr, resolvedPrefix, likePattern, maxHits * 2);
      } else {
        rows = this.db
          .prepare(
            `SELECT d.doc_id, d.file_path, c.chunk_idx, c.heading, c.start_line, c.end_line, c.content, c.est_tokens,
                    bm25(doc_chunks_fts) AS rank
             FROM doc_chunks_fts fts
             JOIN docs d ON d.doc_id = fts.doc_id
             JOIN doc_chunks c ON c.doc_id = fts.doc_id AND c.chunk_idx = fts.chunk_idx
             WHERE doc_chunks_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?`
          )
          .all(ftsExpr, maxHits * 2);
      }
    } catch {
      rows = [];
    }

    const hits: KnowledgeSearchHit[] = [];
    let usedTokens = 0;
    for (const r of rows) {
      if (hits.length >= maxHits) break;
      const fullContent = String(r.content || '');
      const snippet = fullContent.length > 900 ? `${fullContent.slice(0, 900)}…` : fullContent;
      const t = estimateTokens(snippet);
      if (usedTokens + t > maxTokens && hits.length > 0) break;
      usedTokens += t;
      hits.push({
        docId: String(r.doc_id),
        filePath: String(r.file_path),
        chunkIdx: Number(r.chunk_idx),
        heading: String(r.heading || ''),
        startLine: Number(r.start_line || 1),
        endLine: Number(r.end_line || 1),
        snippet,
        estTokens: t,
      });
    }

    const markdown =
      hits.length > 0
        ? [
            `## 知识库检索结果（命中 ${hits.length} 处${resolvedPrefix ? ` · 目录限定: ${resolvedPrefix}` : ''}）`,
            '',
            ...hits.map(
              (h, idx) =>
                `### ${idx + 1}. ${path.basename(h.filePath)} · ${h.heading} (L${h.startLine}-L${h.endLine})\n- 路径：\`${h.filePath}\`\n\n${h.snippet}`
            ),
          ].join('\n\n')
        : `未在${resolvedPrefix ? `目录 ${resolvedPrefix} 的` : ''}知识库索引中命中与「${query}」相关的内容。`;

    return {
      query,
      folderPrefix: resolvedPrefix,
      totalHits: hits.length,
      elapsedMs: Date.now() - t0,
      hits,
      markdown,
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
    const selectedMap = new Map<number, string>();
    for (const id of seedIds) {
      selectedMap.set(id, '核心命中');
    }

    for (const defId of info.definitionChunks.slice(0, 2)) {
      if (!selectedMap.has(defId)) {
        selectedMap.set(defId, '文档术语/总则定义');
      }
    }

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

    for (const sid of seedIds.slice(0, 2)) {
      if (sid > 0 && !selectedMap.has(sid - 1) && selectedMap.size < 16) {
        selectedMap.set(sid - 1, '命中前文邻接');
      }
      if (sid + 1 < info.chunkCount && !selectedMap.has(sid + 1) && selectedMap.size < 16) {
        selectedMap.set(sid + 1, '命中后文邻接');
      }
    }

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

    const noiseReductionPct = Math.max(
      0,
      Math.min(99, Math.round((1 - usedTokens / Math.max(1, info.estTokens)) * 100))
    );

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
   * Build an outline + targeted section-retrieval fallback when direct full read exceeds the calibrated window
   * (eliminating silent Stage 4 truncation).
   */
  private async buildOutlineAndSectionFallback(
    info: DocInspectResult,
    question: string,
    reason: string
  ): Promise<string> {
    const tocLines = info.toc
      .slice(0, 40)
      .map((t) => `- [Chunk ${t.chunkIdx}] ${t.heading} (L${t.startLine}-L${t.endLine}, ~${t.estTokens} tokens)`)
      .join('\n');

    const sniper = await this.searchLinked(info.filePath, question, {
      maxHits: 4,
      maxTokens: Math.min(4500, Math.max(2500, Math.floor(info.modelHardCeiling * 0.25))),
    }).catch(() => null);

    return [
      `⚠️ **直读超限自动降级（已防止上下文 Stage 4 静默截断）**`,
      `- 原因：${reason}`,
      `- 文件：\`${info.filePath}\`（共 ${info.totalLines} 行 / ${info.chunkCount} 节 / 约 ${info.estTokens.toLocaleString()} tokens，当前窗口上限 ${info.modelHardCeiling.toLocaleString()} tokens）`,
      '',
      `### 文档结构大纲（前 ${Math.min(40, info.toc.length)}/${info.chunkCount} 节）`,
      tocLines || '- （无显式章节标题）',
      '',
      `### 按节精准检索提示`,
      `- 建议按上述章节标题或关键术语使用 \`doc_search_linked\` 分节定位，或使用 \`rolling_ledger\` 分段精读。`,
      ...(sniper && sniper.seedChunkIds.length > 0 ? ['', sniper.markdown] : []),
    ].join('\n');
  }

  /**
   * Mode B & C: Adaptive Whole-Document Reader.
   * - Pre-checks calibrated prompt tokens against `ContextBudgetGate` BEFORE sending direct full read,
   *   preventing Stage 4 silent truncation (auto-downgrades to Rolling Ledger in `auto` mode, or to
   *   TOC outline + section-retrieval hints if direct read is forced beyond window capacity!)
   * - Dynamically computes `WINDOW_TARGET_CHARS` from the real context window & multiplier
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
      const rawText = await this.readFullFileText(info.filePath);
      const numberedLines = rawText
        .split('\n')
        .map((l, idx) => `${idx + 1}: ${l}`)
        .join('\n');

      const directMessages: ChatMessage[] = [
        {
          role: 'system',
          content:
            '你是顶级长文档精读专家。请通读整份原文，彻底吃透前后文因果、定义、伏笔与矛盾，并准确回答用户的问题。每条关键结论请尽量标注原文行号范围（如 [L12-L35]），严禁编造原文不存在的信息。',
        },
        {
          role: 'user',
          content: `## 阅读任务\n${question}\n\n## 完整原文（${info.filePath}，共 ${info.totalLines} 行）\n${numberedLines}`,
        },
      ];

      // P1-13: Detect Stage 4 overflow BEFORE sending so direct full read NEVER silently truncates!
      const workerRoute = this.ctx.llm.getRoleRouteInfo('worker');
      const directMaxOut = Math.min(4096, Math.max(1024, Math.floor(info.modelHardCeiling * 0.25)));
      const calibratedDirectPrompt = this.ctx.llm.budgetGate.countCalibratedTokens(
        workerRoute.model,
        directMessages
      );
      const safeDirectPromptCap = Math.max(2048, info.modelHardCeiling - directMaxOut);

      if (calibratedDirectPrompt > safeDirectPromptCap) {
        downgradedFromDirect = true;
        if (modePref === 'direct_full') {
          const outlineAnswer = await this.buildOutlineAndSectionFallback(
            info,
            question,
            `校准后直读输入约 ${calibratedDirectPrompt.toLocaleString()} tokens，超出模型安全输入上限 ${safeDirectPromptCap.toLocaleString()} tokens`
          );
          return {
            filePath: info.filePath,
            modeUsed: 'direct_full',
            downgradedFromDirect: true,
            totalDocTokens: info.estTokens,
            directSweetSpotTokens: info.directSweetSpotTokens,
            windowsProcessed: 0,
            backRefQueries: [],
            backFlipChunksCount: 0,
            peakWindowTokens: calibratedDirectPrompt,
            elapsedMs: Date.now() - t0,
            answer: outlineAnswer,
          };
        }
        // In `auto` mode, seamlessly downgrade to Rolling Ledger instead of silently truncating
        console.warn(
          `[DocEngine] Direct full read (${calibratedDirectPrompt} calibrated tokens > ${safeDirectPromptCap}) would trigger Stage 4 truncation; auto-downgrading to Rolling Ledger.`
        );
      } else {
        try {
          const res = await this.ctx.llm.streamChat({
            role: 'worker',
            messages: directMessages,
            temperature: 0.2,
            maxTokens: directMaxOut,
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
            peakWindowTokens: calibratedDirectPrompt,
            elapsedMs: Date.now() - t0,
            answer: res.content.trim(),
          };
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          console.warn(
            '[DocEngine] Direct full read failed, auto-downgrading to Rolling Ledger:',
            err instanceof Error ? err.message : err
          );
          downgradedFromDirect = true;
        }
      }
    }

    // =========================================================================
    // Mode B: Stateful Rolling Ledger + Live Back-Flip Verification
    // =========================================================================
    const allChunks = this.getAllChunks(info.docId);

    const librarianRoute = this.ctx.llm.getRoleRouteInfo('librarian');
    const librarianMultiplier = this.ctx.llm.budgetGate.getMultiplier(librarianRoute.model);
    const librarianCap = Math.min(96000, Math.max(4096, info.modelHardCeiling));
    // P1-13: Dynamic WINDOW_TARGET_CHARS scaled to actual context window (no hard 9000 floor!)
    const WINDOW_TARGET_CHARS = computeRollingWindowTargetChars(librarianCap, librarianMultiplier);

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
    const collectedBackRefs = new Map<string, number>();
    let peakWindowTokens = 0;
    let successfulWindows = 0;

    const scannerSystemPrompt = `你是「长文档滚动精读器」的连续阅读状态机。你正在从头到尾顺序通读一份超长文档，**绝不能割裂上下文**！
请严格只输出一个完整闭合的合法 JSON 对象（不要任何多余解释），**每条精炼控制在 40 字以内**，合并保留前情账本的重要内容，绝不丢弃前面尚未闭环的伏笔、人物誓言、术语定义与因果线索：
{
  "definitionsAndEntities": ["保留关键人物/定义/条款 + 本段新增或变化，每条<=40字带[L起-L止]，最多 10 条"],
  "causalTimeline": ["按顺序概括核心事件节点，合并压缩旧流水账，每条<=40字带[L起-L止]，最多 10 条"],
  "openThreadsAndHooks": ["所有伏笔、关键物件、承诺、矛盾、异常信号，每条<=40字带[L起-L止]，最多 10 条"],
  "relevantFindings": ["直接回答用户阅读目标的已核实发现与跨段因果，每条<=50字带[L起-L止]，最多 12 条"],
  "backRefQueries": ["如果本段出现或呼应前文某个物件/条款/人名/地点，列 1~4 个 2~8 字精准关键词（如 '旧折扇'、'青玉虎符'、'藏书楼暗匙'），没有则空数组"]
}`;

    const ledgerCharCap = Math.min(3200, Math.max(900, Math.floor(WINDOW_TARGET_CHARS * 0.45)));
    const pass1MaxTokens = Math.min(4096, Math.max(1024, Math.floor(librarianCap * 0.22)));

    for (let wIdx = 0; wIdx < windows.length; wIdx++) {
      if (opts?.signal?.aborted) throw new Error('长文档精读已取消');
      const win = windows[wIdx];
      const startL = win[0].startLine;
      const endL = win[win.length - 1].endLine;
      opts?.onProgress?.(`正在滚动精读第 ${wIdx + 1}/${windows.length} 段 (L${startL}-L${endL})…`);
      const winText = win
        .map((c) => `### [Chunk ${c.chunkIdx} · ${c.heading} · L${c.startLine}-L${c.endLine}]\n${c.content}`)
        .join('\n\n');

      const ledgerJsonStr = JSON.stringify(ledger, null, 2).slice(0, ledgerCharCap);
      const userPrompt = `## 当前进度：第 ${wIdx + 1}/${windows.length} 段（行号 L${startL}-L${endL}）

## 用户的最终阅读目标
${question}

## 已累积的《前情动态账本》（来自第 1～${wIdx} 段，必须继承并合并更新）
${wIdx === 0 ? '（当前为开篇第一段，请开始建立账本）' : ledgerJsonStr}

## 本段原文（L${startL}-L${endL}）
${winText}`;

      peakWindowTokens = Math.max(
        peakWindowTokens,
        estimateTokens(scannerSystemPrompt) + estimateTokens(userPrompt)
      );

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
            maxTokens: pass1MaxTokens,
            preferFast: retry === 0,
            useStrongFallback: retry === 1,
            signal: opts?.signal,
          });
          rawFallbackText = res.content.trim();
          parsed = extractJson<Partial<RollingLedgerState & { backRefQueries?: string[] }>>(rawFallbackText);
          if (parsed) {
            successfulWindows++;
            break;
          }
          console.warn(
            `[DocEngine] Rolling window ${wIdx + 1}/${windows.length} JSON parse failed (attempt ${retry + 1}), len=${rawFallbackText.length}`
          );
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
        successfulWindows++;
        ledger.relevantFindings = [
          ...ledger.relevantFindings.slice(0, 12),
          `[L${startL}-L${endL} 摘要] ${rawFallbackText.replace(/\s+/g, ' ').slice(0, 220)}`,
        ];
      }
    }

    // If every single Rolling Ledger window failed, degrade gracefully to TOC outline + section hints
    if (windows.length > 0 && successfulWindows === 0) {
      const outlineAnswer = await this.buildOutlineAndSectionFallback(
        info,
        question,
        '滚动精读所有窗口均调用失败，已自动降级为文档大纲与按节精准检索结果'
      );
      return {
        filePath: info.filePath,
        modeUsed: 'rolling_ledger',
        downgradedFromDirect,
        totalDocTokens: info.estTokens,
        directSweetSpotTokens: info.directSweetSpotTokens,
        windowsProcessed: windows.length,
        backRefQueries: [],
        backFlipChunksCount: 0,
        peakWindowTokens,
        elapsedMs: Date.now() - t0,
        answer: outlineAnswer,
      };
    }

    // =========================================================================
    // Pass 2: Millisecond Back-Flip Verification
    // =========================================================================
    const backRefList = Array.from(collectedBackRefs.keys()).slice(0, 10);
    const backFlipScores = new Map<number, number>();
    const bumpFlip = (idx: number, score: number) => {
      if (idx < 0 || idx >= allChunks.length) return;
      backFlipScores.set(idx, (backFlipScores.get(idx) || 0) + score);
    };

    for (const qh of this.searchChunksFts(info.docId, question, 4, false)) bumpFlip(qh, 6);
    for (const q of backRefList) {
      for (const h of this.searchChunksFts(info.docId, q, 3, true)) {
        bumpFlip(h, 5);
      }
    }
    for (const d of info.definitionChunks.slice(0, 2)) bumpFlip(d, 4);
    if (allChunks.length > 0) bumpFlip(0, 3);
    if (allChunks.length > 1) bumpFlip(allChunks.length - 1, 4);

    const rankedFlipIds = Array.from(backFlipScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([id]) => id);
    const flipChunkMap = new Map(this.getChunksByIndices(info.docId, rankedFlipIds).map((c) => [c.chunkIdx, c]));

    const VERBATIM_BUDGET_TOKENS = Math.min(10000, Math.max(1500, Math.floor(info.modelHardCeiling * 0.28)));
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

    const synthesisMaxTokens = Math.min(12288, Math.max(1536, Math.floor(info.modelHardCeiling * 0.3)));
    const finalRes = await this.ctx.llm.streamChat({
      role: 'worker',
      messages: [{ role: 'user', content: synthesisPrompt }],
      temperature: 0.25,
      maxTokens: synthesisMaxTokens,
      useStrongFallback: true,
      signal: opts?.signal,
    });

    let answerText = finalRes.content.trim();
    const looksTruncated = answerText.length > 0 && !/[。！？.!?」』”"）)\*`]$/.test(answerText);
    if (!answerText || looksTruncated) {
      const fallbackRes = await this.ctx.llm.streamChat({
        role: 'librarian',
        messages: [{ role: 'user', content: synthesisPrompt }],
        temperature: 0.2,
        maxTokens: Math.min(4096, synthesisMaxTokens),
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
