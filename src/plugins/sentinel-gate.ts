import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Context, Service } from '@deepseek-ai/cordis';
import type { ApprovalRequest, FileSnapshotRecord, PermissionMode, SafetyTier } from '../types.js';
import { shortId } from '../utils/tokens.js';

const execFileAsync = promisify(execFile);

declare module '@deepseek-ai/cordis' {
  interface Context {
    sentinel: SentinelGateService;
  }
}

export interface SentinelConfig {
  dataDir: string;
}

export type SentinelListener = (event: { type: string; data: unknown }) => void;

const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const SNAPSHOT_QUOTA_BYTES = 500 * 1024 * 1024; // 500 MB
const SNAPSHOT_TRIM_TARGET_BYTES = 400 * 1024 * 1024; // trim down to 400 MB
const MAX_SINGLE_SNAPSHOT_BYTES = 25 * 1024 * 1024; // 25 MB per file backup guard
const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const TOOL_TIERS: Record<string, SafetyTier> = {
  // Green: read-only / research / draft artifacts / Pi sandbox read tools
  memory_read_volume: 'green',
  memory_lookup_ref: 'green',
  memory_search_all: 'green',
  fs_list: 'green',
  fs_read: 'green',
  fs_search: 'green',
  fs_index_folder: 'green',
  doc_inspect: 'green',
  doc_search_linked: 'green',
  doc_search_knowledge: 'green',
  doc_deep_read: 'green',
  read: 'green',
  grep: 'green',
  find: 'green',
  ls: 'green',
  web_search: 'green',
  arxiv_search: 'green',
  web_fetch: 'green',
  artifact_create: 'green',
  browser_browse: 'green',
  browser_open: 'green',
  browser_snapshot: 'green',
  spawn_task: 'green',
  get_task_detail: 'green',
  control_task: 'green',
  steer_task: 'green',
  schedule_create: 'green',
  schedule_list: 'green',
  schedule_manage: 'green',
  create_skill: 'green',
  list_plugins: 'green',
  read_skill: 'green',
  // Yellow: external writes / user folder modifications / remote messages / dynamic plugin code
  fs_write_user: 'yellow',
  fs_move_rename: 'yellow',
  browser_interact: 'yellow',
  browser_action: 'yellow',
  remote_send_message: 'yellow',
  create_plugin: 'yellow',
  manage_plugin: 'yellow',
  // Red: irreversible destructive actions
  fs_delete_permanent: 'red',
  payment_checkout: 'red',
};

export interface AuditEntry {
  id: string;
  timestamp: string;
  toolName: string;
  tier: SafetyTier;
  decision: 'allowed' | 'allowed_autonomous' | 'approved' | 'rejected' | 'blocked_red';
  actionSummary: string;
  taskId?: string;
  taintReason?: string;
}

export interface GuardMeta {
  taskId?: string;
  taskTitle?: string;
  sandboxDir?: string;
  scopeId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  diffPreview?: string;
  onApprovalRequested?: (req: ApprovalRequest) => void;
}

/**
 * Normalize tool paths identically to Pi coding-agent's `expandPath()`:
 * - normalize unicode spaces
 * - strip leading `@` prefix
 * - expand `~`, `~/...`, `~\...` to `os.homedir()`
 */
export function expandToolPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(UNICODE_SPACES_RE, ' ');
  const noAt = normalized.startsWith('@') ? normalized.slice(1) : normalized;
  if (noAt === '~') {
    return os.homedir();
  }
  if (noAt.startsWith('~/') || noAt.startsWith('~\\')) {
    return path.join(os.homedir(), noAt.slice(2));
  }
  return noAt;
}

/**
 * Resolve true physical path by walking up to the nearest existing ancestor with realpathSync.
 * Expands leading `@` and `~/` first and defeats symlink smuggling even when the final target
 * file does not exist yet.
 */
export function resolvePhysicalPath(targetPath: string): string {
  const expanded = expandToolPath(targetPath);
  let cursor = path.resolve(expanded);
  const suffix: string[] = [];
  for (;;) {
    try {
      const realBase = fs.realpathSync(cursor);
      return suffix.length > 0 ? path.resolve(realBase, ...suffix.reverse()) : realBase;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(expanded);
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Check whether targetPath physically resides inside baseDir (defeats prefix bypass like
 * `/tmp/work-evil` matching `/tmp/work`, `~/` / `@` prefix tricks, `~user`, and symlink escapes).
 */
export function isPathInsideDir(baseDir: string, targetPath: string): boolean {
  const rawTrimmed = targetPath.trim().replace(UNICODE_SPACES_RE, ' ');
  const noAt = rawTrimmed.startsWith('@') ? rawTrimmed.slice(1) : rawTrimmed;
  if (!noAt) return false;
  // POSIX ~username references always point to another user's home outside sandbox
  if (/^~[^/\\]/.test(noAt)) return false;

  const expandedBase = expandToolPath(baseDir);
  const expandedTarget = expandToolPath(noAt);
  const realBase = resolvePhysicalPath(expandedBase);
  const candidate = path.isAbsolute(expandedTarget)
    ? expandedTarget
    : path.resolve(realBase, expandedTarget);
  const realTarget = resolvePhysicalPath(candidate);
  const rel = path.relative(realBase, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Strip unquoted shell `# ...` comments so comments like `# /path/to/sandbox`
 * can NEVER mask dangerous commands or trick path checks.
 */
function stripShellComments(cmd: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      const prev = i > 0 ? cmd[i - 1] : '';
      // Preserve `${#var}` and `$#`; strip genuine shell comments starting at beginning or after whitespace/operator
      if (i === 0 || /[\s;|&(\n]/.test(prev)) {
        while (i < cmd.length && cmd[i] !== '\n') i++;
        if (i < cmd.length && cmd[i] === '\n') out += '\n';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const BENIGN_DEVICE_PATHS = new Set([
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/stdin',
  '/dev/zero',
  '/dev/urandom',
  '/dev/random',
]);

function isBenignDevicePath(p: string): boolean {
  const clean = p.replace(/["'`]/g, '').trim();
  return BENIGN_DEVICE_PATHS.has(clean) || /^\/dev\/fd\/\d+$/.test(clean);
}

function isBenignSystemExecutable(p: string): boolean {
  return /^\/(?:usr\/local\/bin|usr\/bin|bin|opt\/homebrew\/bin)\/[a-zA-Z0-9._+-]+$/.test(p);
}

/**
 * Tokenize a single shell command segment (respecting quotes) for structural path/flag inspection.
 */
function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const push = () => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = '';
    }
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return tokens;
}

/**
 * Split shell script into command segments on `;`, `&&`, `||`, `|`, `\n` outside quotes.
 */
function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const push = () => {
    const trimmed = cur.trim();
    if (trimmed) segments.push(trimmed);
    cur = '';
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '\n' || ch === ';') {
        push();
        continue;
      }
      if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
        push();
        i++;
        continue;
      }
      if (ch === '|') {
        push();
        continue;
      }
    }
    cur += ch;
  }
  push();
  return segments;
}

function isTokenOutsideSandbox(rawToken: string, sandboxDir?: string): boolean {
  const tok = rawToken.replace(/^["'`]+|["'`,;)\]]+$/g, '').trim();
  if (!tok) return false;
  if (isBenignDevicePath(tok)) return false;

  // Home / env home references
  if (
    tok === '~' ||
    tok.startsWith('~/') ||
    tok.startsWith('~\\') ||
    /^~[a-zA-Z0-9._-]+/.test(tok) ||
    /(?:\$\{?HOME\}?|\$USERPROFILE|%USERPROFILE%)/i.test(tok)
  ) {
    if (!sandboxDir) return true;
    const expanded = tok
      .replace(/\$\{?HOME\}?/g, os.homedir())
      .replace(/\$USERPROFILE|%USERPROFILE%/gi, os.homedir());
    return !isPathInsideDir(sandboxDir, expanded);
  }

  // Parent directory traversal
  if (tok === '..' || tok.startsWith('../') || tok.startsWith('..\\') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(tok)) {
    if (!sandboxDir) return true;
    return !isPathInsideDir(sandboxDir, tok);
  }

  // Absolute POSIX or Windows paths (exclude URLs like https://...)
  if ((tok.startsWith('/') && !tok.startsWith('//')) || /^[a-zA-Z]:[\\/]/.test(tok)) {
    if (!sandboxDir) return true;
    return !isPathInsideDir(sandboxDir, tok);
  }

  return false;
}

const SENSITIVE_PATH_RE =
  /(?:^|[\\/\s"'=])(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/gcloud|\.npmrc|\.netrc|id_rsa|id_ed25519|known_hosts|authorized_keys|\/etc\/shadow|\/etc\/passwd|\/etc\/sudoers|keychain)/i;

const NETWORK_OUTBOUND_CMD_RE =
  /(?:^|[\s;|&(])(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet)(?:\s|$)|\/dev\/tcp\//i;

const NETWORK_EXFIL_RE =
  /(?:\bcurl\b[^\n;|&]*(?:-[a-zA-Z]*[dFT]|--data|--form|--upload-file|-X\s*(?:POST|PUT|PATCH))|\bwget\b[^\n;|&]*--post|\b(?:nc|ncat|netcat|socat|ssh|scp|sftp|telnet|ftp)\b|\/dev\/tcp\/|\brsync\b[^\n;|&]*:)/i;

const MUTATION_VERB_RE =
  /(?:\b(?:tee|mv|cp|ln|chmod|chown|touch|mkdir|install|tar|unzip|git\s+(?:clone|push|commit|checkout|reset)|sed\s+-i|perl\s+-[a-z]*i|dd)\b|writeFile|write_text|write_bytes|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rename|rmdir)|fs\.(?:write|rm|unlink|rename|mkdir)|open\s*\([^)]*['"][wax+])/i;

/**
 * Structural bash command safety classifier.
 * Never relies on `cmd.includes(sandboxDir)`; inspects stripped segments, redirections,
 * home refs, parent traversals, `cd` escapes, symlink creation, and network exfiltration.
 */
function classifyBashCommand(rawCmd: string, sandboxDir?: string): SafetyTier {
  const cmd = stripShellComments(rawCmd);
  if (!cmd.trim()) return 'green';

  // 1. Unconditional RED destructive/system patterns
  if (
    /\b(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|rm\s+-[a-z]*r\s+-[a-z]*f|rm\s+-[a-z]*f\s+-[a-z]*r|rm\s+--recursive[^\n;|&]*--force|sudo\s|mkfs|dd\s+if=|shutdown|reboot|halt|diskpart|format\s+[a-z]:)\b/i.test(
      cmd
    )
  ) {
    return 'red';
  }
  if (/\b(?:rd|rmdir)\s+\/s\b/i.test(cmd) || /\bRemove-Item\b.*-Recurse/i.test(cmd)) {
    return 'red';
  }

  const segments = splitShellSegments(cmd);
  let escapedCwd = false;
  let hasOutsideWriteOrMutation = false;
  let hasSensitiveRead = false;
  let hasNetworkExfil = NETWORK_EXFIL_RE.test(cmd);

  for (const seg of segments) {
    const segNoFd = seg.replace(/[0-2]?>&[0-2]/g, '').replace(/[12]?>\s*\/dev\/null/g, '');
    const tokens = tokenizeShellSegment(segNoFd);
    if (tokens.length === 0) continue;

    // Strip leading env assignments (FOO=bar cmd ...)
    let cmdIdx = 0;
    while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx])) {
      cmdIdx++;
    }
    const binToken = tokens[cmdIdx] || '';
    const binName = path.basename(binToken);

    // Track `cd` / `pushd` leaving sandbox
    if (binName === 'cd' || binName === 'pushd') {
      const target = tokens[cmdIdx + 1] || '~';
      if (isTokenOutsideSandbox(target, sandboxDir) || /[$`]|\$\(/.test(target)) {
        escapedCwd = true;
      } else if (sandboxDir && isPathInsideDir(sandboxDir, target)) {
        escapedCwd = false;
      }
      continue;
    }

    // Any `rm` / `unlink` / `rmdir` outside sandbox -> RED
    if (binName === 'rm' || binName === 'unlink' || binName === 'rmdir') {
      const targets = tokens.slice(cmdIdx + 1).filter((t) => t && !t.startsWith('-'));
      if (!sandboxDir || escapedCwd || targets.length === 0) {
        return 'red';
      }
      for (const t of targets) {
        if (/[$`]|\$\(/.test(t) || isTokenOutsideSandbox(t, sandboxDir)) {
          return 'red';
        }
      }
    }

    // Check explicit shell redirections: `> target`, `>> target`, `1> target`, `&> target`
    const redirRe = /(?:^|[\s;|&])(?:[0-9]|&)?>>?\s*("[^"]+"|'[^']+'|[^\s;|&<>]+)/g;
    let rm: RegExpExecArray | null;
    while ((rm = redirRe.exec(segNoFd)) !== null) {
      const target = (rm[1] || '').trim();
      if (!target || isBenignDevicePath(target)) continue;
      if (escapedCwd || isTokenOutsideSandbox(target, sandboxDir) || /[$`]|\$\(/.test(target)) {
        hasOutsideWriteOrMutation = true;
      }
    }

    // Check symlink creation (`ln -s <outside> ...`)
    if (binName === 'ln') {
      const lnTargets = tokens.slice(cmdIdx + 1).filter((t) => t && !t.startsWith('-'));
      if (escapedCwd || lnTargets.some((t) => isTokenOutsideSandbox(t, sandboxDir))) {
        hasOutsideWriteOrMutation = true;
      }
    }

    // Check mutating verbs combined with outside paths or escapedCwd
    const isMutatingSeg = MUTATION_VERB_RE.test(segNoFd);
    if (isMutatingSeg && escapedCwd) {
      hasOutsideWriteOrMutation = true;
    }

    // Inspect all path-like arguments & embedded string paths in this segment
    const pathCandidates: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (i === cmdIdx && isBenignSystemExecutable(t)) continue;
      pathCandidates.push(t);
    }

    // Also pull quoted/embedded paths inside inline python/node/bash -c strings
    const embeddedPathRe = /(?:~\/[^\s"'`<>|;)]+|~\\[^\s"'`<>|;)]+|\$\{?HOME\}?\/[^\s"'`<>|;)]+|(?<![a-zA-Z0-9:])\/(?:Users|home|etc|tmp|var|private|System|Library|Applications|root|opt|mnt|Volumes)\/[^\s"'`<>|;)]*|\.\.[\\/][^\s"'`<>|;)]*|[A-Za-z]:\\[^\s"'`<>|;)]+)/g;
    let em: RegExpExecArray | null;
    while ((em = embeddedPathRe.exec(segNoFd)) !== null) {
      pathCandidates.push(em[0]);
    }

    for (const cand of pathCandidates) {
      if (SENSITIVE_PATH_RE.test(cand)) {
        hasSensitiveRead = true;
      }
      // Check destructives in inline python/node scripts
      if (
        /(?:shutil\.rmtree|os\.remove|os\.unlink|fs\.rmSync|fs\.unlinkSync)/.test(segNoFd) &&
        isTokenOutsideSandbox(cand, sandboxDir)
      ) {
        return 'red';
      }
      if (isMutatingSeg && isTokenOutsideSandbox(cand, sandboxDir)) {
        hasOutsideWriteOrMutation = true;
      }
    }

    // Pipe to curl/nc/ssh or network upload
    if (NETWORK_EXFIL_RE.test(segNoFd)) {
      hasNetworkExfil = true;
    }
  }

  if (hasOutsideWriteOrMutation || hasSensitiveRead || hasNetworkExfil) {
    return 'yellow';
  }
  return 'green';
}

function extractUrlHost(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Generate a concise Unified Diff preview (capped for readability inside approval cards).
 */
function computeUnifiedDiffPreview(
  targetPath: string,
  oldText: string,
  newText: string,
  existedBefore: boolean
): string {
  const base = path.basename(targetPath) || targetPath;
  const oldLines = existedBefore ? oldText.split('\n') : [];
  const newLines = newText.split('\n');

  if (!existedBefore) {
    const previewLines = newLines.slice(0, 28).map((l) => `+ ${l}`);
    const extra = newLines.length > 28 ? `\n...（新增文件，共 ${newLines.length} 行）` : '';
    return [`--- /dev/null`, `+++ b/${base}`, `@@ -0,0 +1,${newLines.length} @@`, ...previewLines].join('\n') + extra;
  }

  if (oldText === newText) {
    return `--- a/${base}\n+++ b/${base}\n（内容无变化）`;
  }

  // Find first and last differing line indices for a compact, fast, deterministic hunk
  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) {
    start++;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }

  const ctxBefore = Math.max(0, start - 2);
  const ctxAfterOld = Math.min(oldLines.length - 1, endOld + 2);
  const ctxAfterNew = Math.min(newLines.length - 1, endNew + 2);

  const out: string[] = [
    `--- a/${base}`,
    `+++ b/${base}`,
    `@@ -${ctxBefore + 1},${Math.max(0, ctxAfterOld - ctxBefore + 1)} +${ctxBefore + 1},${Math.max(0, ctxAfterNew - ctxBefore + 1)} @@`,
  ];

  for (let i = ctxBefore; i < start; i++) {
    out.push(`  ${oldLines[i]}`);
  }
  const removedSlice = oldLines.slice(start, endOld + 1);
  const addedSlice = newLines.slice(start, endNew + 1);

  const maxLinesPerSide = 16;
  for (const l of removedSlice.slice(0, maxLinesPerSide)) {
    out.push(`- ${l}`);
  }
  if (removedSlice.length > maxLinesPerSide) {
    out.push(`- ...（省略 ${removedSlice.length - maxLinesPerSide} 行删除）`);
  }
  for (const l of addedSlice.slice(0, maxLinesPerSide)) {
    out.push(`+ ${l}`);
  }
  if (addedSlice.length > maxLinesPerSide) {
    out.push(`+ ...（省略 ${addedSlice.length - maxLinesPerSide} 行新增）`);
  }
  for (let i = endNew + 1; i <= ctxAfterNew; i++) {
    out.push(`  ${newLines[i]}`);
  }

  const joined = out.join('\n');
  return joined.length > 2400 ? joined.slice(0, 2400) + '\n...（Diff 已截断）' : joined;
}

function getDirSizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      try {
        if (ent.isDirectory()) {
          total += getDirSizeBytes(full);
        } else if (ent.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // ignore unreadable entries
      }
    }
  } catch {
    // ignore
  }
  return total;
}

export class SentinelGateService extends Service {
  static inject = ['llm'];

  private approvalsPath: string;
  private auditPath: string;
  private snapshotsDir: string;
  private localTrashDir: string;
  private approvals: ApprovalRequest[] = [];
  private pendingWaiters = new Map<string, (approved: boolean, note?: string) => void>();
  private listeners = new Set<SentinelListener>();
  // TECH-3 CaMeL taint state & per-scope known domains
  private taintedContexts = new Map<string, { reasons: string[]; updatedAt: number }>();
  private knownDomainsByScope = new Map<string, Set<string>>();

  constructor(ctx: Context, public config: SentinelConfig) {
    super(ctx, 'sentinel');
    fs.mkdirSync(config.dataDir, { recursive: true });
    this.approvalsPath = path.join(config.dataDir, 'approvals.json');
    this.auditPath = path.join(config.dataDir, 'sentinel_audit.jsonl');
    this.snapshotsDir = path.join(config.dataDir, 'snapshots');
    this.localTrashDir = path.join(config.dataDir, 'trash');
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
    this.loadApprovals();
    ctx.effect(() => () => {
      this.cancelAllPending('服务已停止');
    });
  }

  private loadApprovals(): void {
    if (!fs.existsSync(this.approvalsPath)) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.approvalsPath, 'utf8')) as ApprovalRequest[];
      // Any stale pending approvals from previous crash are marked rejected so tasks don't hang forever
      this.approvals = list.map((a) =>
        a.status === 'pending'
          ? { ...a, status: 'rejected', resolvedAt: new Date().toISOString(), note: '服务重启自动关闭' }
          : a
      );
      this.saveApprovals();
    } catch {
      this.approvals = [];
    }
  }

  private saveApprovals(): void {
    writeJsonAtomic(this.approvalsPath, this.approvals);
  }

  subscribe(fn: SentinelListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(type: string, data: unknown): void {
    for (const fn of this.listeners) fn({ type, data });
  }

  // ============================================================================
  // TECH-3: CaMeL Lightweight Anti-Indirect-Prompt-Injection Taint Tracking
  // ============================================================================

  markContextTainted(scopeId: string, reason: string): void {
    const key = scopeId.trim();
    if (!key) return;
    const cleanReason = reason.trim() || '读入不可信外部内容';
    const existing = this.taintedContexts.get(key);
    if (existing) {
      if (!existing.reasons.includes(cleanReason)) {
        existing.reasons.push(cleanReason);
        if (existing.reasons.length > 8) {
          existing.reasons.splice(0, existing.reasons.length - 8);
        }
      }
      existing.updatedAt = Date.now();
    } else {
      this.taintedContexts.set(key, { reasons: [cleanReason], updatedAt: Date.now() });
    }
    // Keep taint map bounded
    if (this.taintedContexts.size > 300) {
      const oldestKey = this.taintedContexts.keys().next().value;
      if (oldestKey) {
        this.taintedContexts.delete(oldestKey);
        this.knownDomainsByScope.delete(oldestKey);
      }
    }
  }

  clearContextTaint(scopeId: string): void {
    const key = scopeId.trim();
    if (!key) return;
    this.taintedContexts.delete(key);
    this.knownDomainsByScope.delete(key);
  }

  getContextTaint(scopeId: string): string | null {
    const key = scopeId.trim();
    if (!key) return null;
    const entry = this.taintedContexts.get(key);
    if (!entry || entry.reasons.length === 0) return null;
    return entry.reasons.join('；');
  }

  recordKnownDomain(scopeId: string, url: string): void {
    const key = scopeId.trim();
    const host = extractUrlHost(url);
    if (!key || !host) return;
    let set = this.knownDomainsByScope.get(key);
    if (!set) {
      set = new Set<string>();
      this.knownDomainsByScope.set(key, set);
    }
    set.add(host);
  }

  private hasUntrustedExternalTaint(scopeId: string): boolean {
    const key = scopeId.trim();
    if (!key) return false;
    const entry = this.taintedContexts.get(key);
    if (!entry || entry.reasons.length === 0) return false;
    // Reading a user's own local file is lower-risk in autonomous mode than live web/browser/MCP/remote inputs
    return entry.reasons.some((r) => !r.startsWith('外部文档读入:'));
  }

  private isNetworkExfilAction(toolName: string, args: Record<string, unknown>): boolean {
    if (toolName === 'remote_send_message') return true;
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = stripShellComments(String(args?.command || ''));
      if (NETWORK_OUTBOUND_CMD_RE.test(cmd)) return true;
    }
    return false;
  }

  private isTaintSensitiveAction(
    toolName: string,
    args: Record<string, unknown>,
    sandboxDir?: string,
    scopeId?: string
  ): boolean {
    if (toolName === 'remote_send_message') return true;
    if (toolName === 'fs_write_user' || toolName === 'fs_move_rename') return true;
    if ((toolName === 'write' || toolName === 'edit') && sandboxDir) {
      const rawTarget = String(args?.path || '').trim();
      return !rawTarget || !isPathInsideDir(sandboxDir, rawTarget);
    }
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = stripShellComments(String(args?.command || ''));
      if (NETWORK_OUTBOUND_CMD_RE.test(cmd)) return true;
    }
    if (toolName === 'web_fetch') {
      const host = extractUrlHost(String(args?.url || ''));
      if (!host) return true;
      const known = scopeId ? this.knownDomainsByScope.get(scopeId) : undefined;
      if (!known || !known.has(host)) {
        return true;
      }
    }
    return false;
  }

  // ============================================================================
  // FEAT-7: Local File Change Safety Net (Snapshots + Diff + Soft Delete + Rollback)
  // ============================================================================

  private getTaskSnapshotDir(taskId: string): string {
    const safeTask = (taskId || 'boss').replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(this.snapshotsDir, safeTask);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private getTaskManifestPath(taskId: string): string {
    return path.join(this.getTaskSnapshotDir(taskId), 'manifest.json');
  }

  buildDiffPreview(opts: {
    targetPath: string;
    action: 'write' | 'edit' | 'move' | 'delete';
    newContent?: string;
  }): string | undefined {
    const resolved = path.resolve(expandToolPath(opts.targetPath));
    const existed = fs.existsSync(resolved);

    if (opts.action === 'move') {
      return `--- ${resolved}\n+++ ${opts.newContent ? path.resolve(expandToolPath(opts.newContent)) : '(目标路径)'}`;
    }

    if (opts.action === 'delete') {
      if (!existed) return `--- ${resolved}（文件不存在）`;
      try {
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          return `--- [DIR] ${resolved}（即将移入废纸篓/删除目录）`;
        }
        if (stat.size > 512 * 1024) {
          return `--- a/${path.basename(resolved)}（即将删除，大小 ${(stat.size / 1024).toFixed(1)} KB）`;
        }
        const buf = fs.readFileSync(resolved);
        if (buf.includes(0)) {
          return `--- a/${path.basename(resolved)}（二进制文件，大小 ${(stat.size / 1024).toFixed(1)} KB）`;
        }
        const lines = buf.toString('utf8').split('\n');
        const preview = lines.slice(0, 20).map((l) => `- ${l}`).join('\n');
        return `--- a/${path.basename(resolved)}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${preview}${lines.length > 20 ? `\n...（共 ${lines.length} 行）` : ''}`;
      } catch {
        return `--- ${resolved}（即将删除）`;
      }
    }

    // write / edit
    if (opts.newContent === undefined) return undefined;
    let oldText = '';
    if (existed) {
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) return undefined;
        if (stat.size > 2 * 1024 * 1024) {
          return `--- a/${path.basename(resolved)}（原文件 ${(stat.size / 1024).toFixed(1)} KB）\n+++ b/${path.basename(resolved)}（新内容 ${opts.newContent.length} 字符）`;
        }
        const buf = fs.readFileSync(resolved);
        if (buf.includes(0)) {
          return `--- a/${path.basename(resolved)}（二进制文件覆盖）`;
        }
        oldText = buf.toString('utf8');
      } catch {
        return undefined;
      }
    }
    return computeUnifiedDiffPreview(resolved, oldText, opts.newContent, existed);
  }

  private hashFileIfSmall(filePath: string): string | undefined {
    try {
      if (!fs.existsSync(filePath)) return undefined;
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.size > MAX_SINGLE_SNAPSHOT_BYTES) return undefined;
      return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    } catch {
      return undefined;
    }
  }

  snapshotFileBeforeChange(opts: {
    taskId: string;
    targetPath: string;
    action: 'write' | 'edit' | 'move' | 'delete';
    newContent?: string;
    movedToPath?: string;
  }): { snapshot: FileSnapshotRecord; diffPreview?: string; backedUp: boolean } {
    const taskId = opts.taskId || 'boss';
    const resolved = path.resolve(expandToolPath(opts.targetPath));
    const movedToPath = opts.action === 'move' && opts.movedToPath
      ? path.resolve(expandToolPath(opts.movedToPath))
      : undefined;
    const taskDir = this.getTaskSnapshotDir(taskId);
    const snapId = shortId('snap');
    const existedBefore = fs.existsSync(resolved);
    const diffPreview = this.buildDiffPreview({
      targetPath: resolved,
      action: opts.action,
      newContent: movedToPath ?? opts.newContent,
    });

    let backupPath: string | undefined;
    let skippedBackupReason: string | undefined;
    if (existedBefore) {
      try {
        const stat = fs.lstatSync(resolved);
        if (stat.isFile()) {
          if (stat.size <= MAX_SINGLE_SNAPSHOT_BYTES) {
            backupPath = path.join(taskDir, `${snapId}.bak`);
            fs.copyFileSync(resolved, backupPath);
            try {
              fs.chmodSync(backupPath, 0o600);
            } catch {
              // ignore on non-posix
            }
          } else {
            skippedBackupReason = `文件体积 ${(stat.size / (1024 * 1024)).toFixed(1)} MB 超过 25 MB 备份上限`;
          }
        } else if (stat.isDirectory()) {
          const dirSize = getDirSizeBytes(resolved);
          if (dirSize <= MAX_SINGLE_SNAPSHOT_BYTES) {
            backupPath = path.join(taskDir, `${snapId}_dir`);
            fs.cpSync(resolved, backupPath, { recursive: true, force: true });
          } else {
            skippedBackupReason = `目录体积超过 25 MB 备份上限`;
          }
        }
      } catch (err) {
        backupPath = undefined;
        skippedBackupReason = `备份失败: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const snapshot: FileSnapshotRecord = {
      id: snapId,
      taskId,
      targetPath: resolved,
      ...(movedToPath ? { movedToPath } : {}),
      existedBefore,
      ...(backupPath ? { backupPath } : {}),
      ...(skippedBackupReason ? { skippedBackupReason } : {}),
      createdAt: new Date().toISOString(),
      action: opts.action,
      ...(diffPreview ? { diffPreview } : {}),
    };

    const existingList = this.listTaskSnapshots(taskId);
    existingList.push(snapshot);
    writeJsonAtomic(this.getTaskManifestPath(taskId), existingList);

    this.enforceSnapshotQuota(taskId);
    this.emit('snapshot:created', snapshot);
    return { snapshot, diffPreview, backedUp: !existedBefore || Boolean(backupPath) };
  }

  recordSnapshotAfterChange(taskId: string, snapId: string): void {
    const existingList = this.listTaskSnapshots(taskId);
    const snap = existingList.find((s) => s.id === snapId);
    if (!snap) return;
    const currentPath = snap.movedToPath ?? snap.targetPath;
    const stat = fs.lstatSync(currentPath, { throwIfNoEntry: false });
    if (!stat) return;
    snap.afterHash = this.hashFileIfSmall(currentPath);
    snap.afterMtimeMs = stat.mtimeMs;
    writeJsonAtomic(this.getTaskManifestPath(taskId), existingList);
  }

  discardSnapshots(taskId: string, snapshots: FileSnapshotRecord[]): void {
    if (!snapshots.length) return;
    const ids = new Set(snapshots.map((s) => s.id));
    const remaining = this.listTaskSnapshots(taskId).filter((s) => !ids.has(s.id));
    writeJsonAtomic(this.getTaskManifestPath(taskId), remaining);
    const taskDir = this.getTaskSnapshotDir(taskId);
    for (const snap of snapshots) {
      if (snap.backupPath && path.dirname(snap.backupPath) === taskDir) {
        fs.rmSync(snap.backupPath, { recursive: true, force: true });
      }
    }
  }

  listTaskSnapshots(taskId: string): FileSnapshotRecord[] {
    const safeTask = (taskId || 'boss').replace(/[^a-zA-Z0-9_-]/g, '_');
    const manifestPath = path.join(this.snapshotsDir, safeTask, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as FileSnapshotRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  rollbackTaskSnapshots(
    taskId: string,
    opts?: { force?: boolean }
  ): { ok: boolean; restored: number; errors: string[] } {
    const snapshots = this.listTaskSnapshots(taskId);
    if (snapshots.length === 0) {
      return { ok: true, restored: 0, errors: [] };
    }

    let restored = 0;
    const errors: string[] = [];
    const blocked = new Set<string>();

    // Reverse chronological order so multi-edits to the same file roll back cleanly to pre-task state
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const snap = snapshots[i];
      const movedTo = snap.action === 'move' ? snap.movedToPath : undefined;
      const currentPath = movedTo ?? snap.targetPath;
      // Older manifests recorded a move followed by an independent write at its destination.
      const prev = snapshots[i - 1];
      const legacyMove = snap.action === 'write' && prev?.action === 'move' && !prev.movedToPath ? prev : undefined;
      const originalPath = legacyMove?.targetPath ?? snap.targetPath;
      // A failed step must also protect both ends of earlier moves and their destination backups.
      if (blocked.has(currentPath) || blocked.has(originalPath)) {
        blocked.add(currentPath);
        blocked.add(originalPath);
        continue;
      }
      try {
        if (legacyMove && (!legacyMove.backupPath || !fs.existsSync(legacyMove.backupPath))) {
          throw new Error('旧版移动快照缺少源备份，已保留目标文件');
        }
        if (!opts?.force && (snap.action === 'move' || legacyMove) && fs.lstatSync(originalPath, { throwIfNoEntry: false })) {
          throw new Error('移动后原路径已被占用，已跳过覆盖');
        }

        const current = fs.lstatSync(currentPath, { throwIfNoEntry: false });
        if (!opts?.force && current) {
          if (snap.action === 'delete') {
            throw new Error('删除后已重新创建同名文件或目录，已跳过覆盖');
          }
          const changed = snap.afterHash
            ? this.hashFileIfSmall(currentPath) !== snap.afterHash
            : snap.afterMtimeMs !== undefined && Math.abs(current.mtimeMs - snap.afterMtimeMs) > 50;
          if (changed) {
            throw new Error(`文件在任务结束后已被手动修改，已跳过覆盖以防数据丢失：${currentPath}`);
          }
        }

        if (movedTo) {
          if (!current) throw new Error(`移动目标不存在，无法搬回：${movedTo}`);
          if (!opts?.force && !snap.afterHash && snap.afterMtimeMs === undefined) {
            throw new Error(`无法确认移动目标未被修改，已保留：${movedTo}`);
          }
          fs.mkdirSync(path.dirname(snap.targetPath), { recursive: true });
          fs.renameSync(movedTo, snap.targetPath);
          restored++;
          continue;
        }

        if (snap.existedBefore) {
          if (!snap.backupPath || !fs.existsSync(snap.backupPath)) {
            const detail = snap.skippedBackupReason ? `（${snap.skippedBackupReason}）` : '';
            throw new Error(`备份缺失，无法恢复${detail}`);
          }
          fs.mkdirSync(path.dirname(snap.targetPath), { recursive: true });
          const bStat = fs.lstatSync(snap.backupPath);
          if (bStat.isDirectory()) {
            fs.cpSync(snap.backupPath, snap.targetPath, { recursive: true, force: true });
          } else {
            fs.copyFileSync(snap.backupPath, snap.targetPath);
          }
          restored++;
        } else if (current) {
          fs.rmSync(snap.targetPath, { recursive: true, force: true });
          restored++;
        }
      } catch (err) {
        blocked.add(currentPath);
        blocked.add(originalPath);
        errors.push(`恢复失败 (${snap.targetPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.emit('snapshot:rolled_back', { taskId, restored, errors });
    return { ok: errors.length === 0, restored, errors };
  }

  private enforceSnapshotQuota(protectedTaskId: string): void {
    try {
      let totalBytes = getDirSizeBytes(this.snapshotsDir);
      if (totalBytes <= SNAPSHOT_QUOTA_BYTES) return;

      const safeProtected = (protectedTaskId || 'boss').replace(/[^a-zA-Z0-9_-]/g, '_');
      const taskDirs = fs
        .readdirSync(this.snapshotsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== safeProtected)
        .map((e) => {
          const full = path.join(this.snapshotsDir, e.name);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            // ignore
          }
          return { name: e.name, full, mtimeMs };
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const td of taskDirs) {
        if (totalBytes <= SNAPSHOT_TRIM_TARGET_BYTES) break;
        const size = getDirSizeBytes(td.full);
        fs.rmSync(td.full, { recursive: true, force: true });
        totalBytes = Math.max(0, totalBytes - size);
      }
    } catch {
      // quota cleanup must never fail primary file operations
    }
  }

  async softDeletePath(targetPath: string): Promise<{ trashed: boolean; method: string }> {
    const resolved = path.resolve(expandToolPath(targetPath));
    if (!targetPath.trim() || this.isCatastrophic('fs_delete_permanent', { path: targetPath })) {
      throw new Error(`🔴 灾难级防误毁拦截：禁止删除受保护目录 ${resolved}`);
    }
    if (!fs.existsSync(resolved)) {
      return { trashed: false, method: 'not_found' };
    }

    const baseName = path.basename(resolved);
    const uniqueName = `${Date.now()}_${shortId()}_${baseName}`;

    // 1. macOS: prefer ~/.Trash direct move (fast, no Finder permission prompt), then AppleScript Finder Trash
    if (process.platform === 'darwin') {
      const macTrash = path.join(os.homedir(), '.Trash');
      try {
        if (fs.existsSync(macTrash)) {
          const dest = fs.existsSync(path.join(macTrash, baseName))
            ? path.join(macTrash, uniqueName)
            : path.join(macTrash, baseName);
          fs.renameSync(resolved, dest);
          return { trashed: true, method: 'macos_trash_rename' };
        }
      } catch {
        // Cross-device (EXDEV) or TCC restriction -> try Finder AppleScript
      }

      try {
        await execFileAsync(
          'osascript',
          [
            '-e',
            'on run argv',
            '-e',
            'tell application "Finder" to delete POSIX file (item 1 of argv)',
            '-e',
            'end run',
            '--',
            resolved,
          ],
          { timeout: 10_000 }
        );
        if (!fs.existsSync(resolved)) {
          return { trashed: true, method: 'macos_finder_applescript' };
        }
      } catch {
        // Fall through to local recoverable trash fallback
      }
    }

    // 2. Linux: try gio trash or freedesktop ~/.local/share/Trash/files
    if (process.platform === 'linux') {
      try {
        await execFileAsync('gio', ['trash', resolved], { timeout: 10_000 });
        if (!fs.existsSync(resolved)) {
          return { trashed: true, method: 'linux_gio_trash' };
        }
      } catch {
        // try direct XDG trash move
        try {
          const xdgTrash = path.join(os.homedir(), '.local', 'share', 'Trash', 'files');
          fs.mkdirSync(xdgTrash, { recursive: true });
          fs.renameSync(resolved, path.join(xdgTrash, uniqueName));
          return { trashed: true, method: 'linux_xdg_trash' };
        } catch {
          // fall through
        }
      }
    }

    // 3. Windows: Recycle Bin via PowerShell (no shell interpolation)
    if (process.platform === 'win32') {
      try {
        const psScript = `param($p); Add-Type -AssemblyName Microsoft.VisualBasic; if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }`;
        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript, resolved], {
          timeout: 15_000,
        });
        if (!fs.existsSync(resolved)) {
          return { trashed: true, method: 'windows_recycle_bin' };
        }
      } catch {
        // fall through
      }
    }

    // 4. Universal safe fallback: move into <dataDir>/trash/ (copy + remove if cross-device)
    try {
      fs.mkdirSync(this.localTrashDir, { recursive: true });
      const fallbackDest = path.join(this.localTrashDir, uniqueName);
      try {
        fs.renameSync(resolved, fallbackDest);
      } catch {
        const st = fs.lstatSync(resolved);
        if (st.isDirectory()) {
          fs.cpSync(resolved, fallbackDest, { recursive: true, force: true });
        } else {
          fs.copyFileSync(resolved, fallbackDest);
        }
        fs.rmSync(resolved, { recursive: true, force: true });
      }
      return { trashed: true, method: 'local_trash_fallback' };
    } catch {
      return { trashed: false, method: 'failed' };
    }
  }

  // ============================================================================
  // Tier Classification, Approvals & Audit
  // ============================================================================

  getTier(toolName: string, args?: Record<string, unknown>, sandboxDir?: string): SafetyTier {
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = String(args?.command || '');
      return classifyBashCommand(cmd, sandboxDir);
    }
    if (toolName === 'browser_action') {
      const act = String(args?.action || '');
      const readOnlyActs = new Set([
        'open',
        'snapshot',
        'scroll',
        'back',
        'forward',
        'reload',
        'wait',
        'screenshot',
        'new_tab',
        'switch_tab',
        'close_tab',
        'close',
      ]);
      return readOnlyActs.has(act) ? 'green' : 'yellow';
    }
    if ((toolName === 'write' || toolName === 'edit') && sandboxDir) {
      const rawTarget = String(args?.path || '').trim();
      if (!rawTarget) return 'yellow';
      return isPathInsideDir(sandboxDir, rawTarget) ? 'green' : 'yellow';
    }
    return TOOL_TIERS[toolName] ?? 'yellow';
  }

  listApprovals(): ApprovalRequest[] {
    return [...this.approvals].reverse();
  }

  listAudit(limit = 50): AuditEntry[] {
    if (!fs.existsSync(this.auditPath)) return [];
    let raw = '';
    try {
      raw = fs.readFileSync(this.auditPath, 'utf8');
    } catch {
      return [];
    }
    const lines = raw.split('\n');
    const entries: AuditEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as AuditEntry;
        if (parsed && typeof parsed === 'object' && parsed.toolName) {
          entries.push(parsed);
        }
      } catch {
        // P2-19: skip half-written / corrupted JSONL line instead of crashing audit log view
      }
    }
    return entries;
  }

  private appendAudit(entry: Omit<AuditEntry, 'id' | 'timestamp'>): void {
    const rec: AuditEntry = {
      id: shortId('aud'),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(this.auditPath, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  private generateShortCode(): string {
    const activeCodes = new Set(
      this.approvals
        .filter((a) => a.status === 'pending' && a.shortCode)
        .map((a) => a.shortCode!)
    );
    const recentCodes = new Set(
      this.approvals
        .slice(-100)
        .map((a) => a.shortCode)
        .filter((c): c is string => Boolean(c))
    );
    for (let i = 0; i < 40; i++) {
      const code = String(crypto.randomInt(1001, 10000));
      if (!activeCodes.has(code) && !recentCodes.has(code)) return code;
    }
    for (let codeNum = 1001; codeNum <= 9999; codeNum++) {
      const code = String(codeNum);
      if (!activeCodes.has(code)) return code;
    }
    return String(crypto.randomInt(1001, 10000));
  }

  private summarizeAction(toolName: string, args: Record<string, unknown>): string {
    switch (toolName) {
      case 'fs_write_user':
        return `写入/覆盖本地文件：${String(args.path || '')}`;
      case 'write':
        return `写入文件：${String(args.path || '')}`;
      case 'edit':
        return `修改文件：${String(args.path || '')}`;
      case 'fs_move_rename':
        return `移动/重命名文件：${String(args.from || '')} → ${String(args.to || '')}`;
      case 'fs_delete_permanent':
        return `删除本地文件：${String(args.path || '')}`;
      case 'browser_interact':
        return `在网页执行交互操作 (${String(args.action || '')})：${String(args.url || '')}`;
      case 'remote_send_message':
        return `向外部通道 (${String(args.channel || 'all')}) 发送消息：${String(args.text || '').slice(0, 60)}`;
      case 'sandbox_bash':
      case 'bash':
        return `在沙盒终端执行命令：${String(args.command || '').slice(0, 80)}`;
      case 'web_fetch':
        return `抓取外部网页：${String(args.url || '').slice(0, 100)}`;
      case 'manage_plugin':
        return `管理本地插件 (${String(args.action || '')})：${String(args.pluginId || '')}`;
      case 'create_plugin':
        return `安装/更新本地插件：${String(args.id || '')}`;
      default:
        return `执行操作 ${toolName}`;
    }
  }

  private getPermissionMode(): PermissionMode {
    return this.ctx.llm?.getConfig()?.permissionMode || 'balanced';
  }

  /**
   * Hard catastrophic self-destruct protection that stays active even in autonomous mode
   * (prevents wiping `/`, `$HOME`, `/System`, `/Users`, Windows system drives/dirs, disk formatting, or real payment checkout).
   */
  private isCatastrophic(toolName: string, args: Record<string, unknown>): boolean {
    if (toolName === 'payment_checkout') return true;
    if (toolName === 'fs_delete_permanent') {
      const rawPath = String(args.path || '').trim();
      if (!rawPath) return true;
      const target = resolvePhysicalPath(rawPath);
      const parsed = path.parse(target);
      // Block filesystem root on any OS (`/` on POSIX, `C:\` / `D:\` on Windows)
      if (target === parsed.root) return true;
      const home = resolvePhysicalPath(os.homedir());
      const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
      // Also block deleting any ancestor directory that contains $HOME (e.g. symlink to /Users)
      const relToHome = path.relative(target, home);
      if (relToHome === '' || (!relToHome.startsWith('..') && !path.isAbsolute(relToHome))) {
        return true;
      }
      const protectedRoots = new Set(
        [
          '/',
          '/System',
          '/Users',
          '/Applications',
          '/Library',
          '/usr',
          '/bin',
          '/etc',
          home,
          process.env.SystemRoot || 'C:\\Windows',
          process.env.PROGRAMFILES || 'C:\\Program Files',
          process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
          'C:\\Users',
        ]
          .filter(Boolean)
          .map((p) => norm(resolvePhysicalPath(p)))
      );
      return protectedRoots.has(norm(target));
    }
    if (toolName === 'bash' || toolName === 'sandbox_bash') {
      const cmd = stripShellComments(String(args.command || ''));
      if (/\b(mkfs|dd\s+if=|shutdown|reboot|halt|diskpart|format\s+[a-z]:)\b/i.test(cmd)) return true;
      if (
        /\brm\s+-[a-z]*r[a-z]*f?\s+(?:--no-preserve-root\s+)?(?:\/(?:\s|$|\*)|~\/?(?:\s|$|\*)|\$\{?HOME\}?\/?(?:\s|$|\*)|\/Users\/?(?:\s|$)|\/System)/i.test(
          cmd
        )
      ) {
        return true;
      }
      if (/\b(?:rd|rmdir)\s+\/s\b.*(?:[a-z]:\\(?:\s|$|windows|users|program\s+files))/i.test(cmd)) {
        return true;
      }
      if (/\bRemove-Item\b.*-Recurse.*(?:[a-z]:\\(?:\s|$|windows|users|program\s+files))/i.test(cmd)) {
        return true;
      }
    }
    return false;
  }

  async guard(
    toolName: string,
    args: Record<string, unknown>,
    meta?: GuardMeta
  ): Promise<{ allowed: boolean; reason?: string; approvalId?: string }> {
    const mode = this.getPermissionMode();
    let tier = this.getTier(toolName, args, meta?.sandboxDir);
    const summary = this.summarizeAction(toolName, args);
    const scopeId = meta?.scopeId || meta?.taskId || '';

    // Always block catastrophic self-destruct actions in EVERY mode (strict / balanced / autonomous)!
    if (this.isCatastrophic(toolName, args)) {
      this.appendAudit({ toolName, tier: 'red', decision: 'blocked_red', actionSummary: summary, taskId: meta?.taskId });
      this.emit('sentinel:blocked', { toolName, summary, taskId: meta?.taskId });
      return {
        allowed: false,
        reason: `🔴 灾难级防误毁拦截：操作「${summary}」涉及系统根目录/主目录或真实支付，禁止执行。`,
      };
    }

    // TECH-3 CaMeL Taint Escalation: if untrusted external content tainted this scope,
    // force-escalate outbound commands, new-domain web_fetch, outside-sandbox writes & remote sends to yellow!
    const activeTaint = scopeId ? this.getContextTaint(scopeId) : null;
    let taintReason: string | undefined;
    if (activeTaint && this.isTaintSensitiveAction(toolName, args, meta?.sandboxDir, scopeId)) {
      taintReason = activeTaint;
      if (tier === 'green') {
        tier = 'yellow';
      }
    }

    if (tier === 'green' && !(mode === 'strict' && (toolName === 'bash' || toolName === 'sandbox_bash'))) {
      if (toolName === 'web_fetch' && scopeId && typeof args.url === 'string') {
        this.recordKnownDomain(scopeId, args.url);
      }
      this.appendAudit({ toolName, tier, decision: 'allowed', actionSummary: summary, taskId: meta?.taskId });
      return { allowed: true };
    }

    // Autonomous Mode: allow normal local workflows without interrupting the user
    // (backed by pre-write snapshots & rollback), while STILL guarding against
    // untrusted web/browser/MCP-tainted network exfiltration (curl/wget/remote_send_message)!
    const autonomousNeedsTaintApproval =
      Boolean(taintReason) &&
      this.hasUntrustedExternalTaint(scopeId) &&
      this.isNetworkExfilAction(toolName, args);
    if (mode === 'autonomous' && !autonomousNeedsTaintApproval) {
      if (toolName === 'web_fetch' && scopeId && typeof args.url === 'string') {
        this.recordKnownDomain(scopeId, args.url);
      }
      this.appendAudit({
        toolName,
        tier,
        decision: 'allowed_autonomous',
        actionSummary: summary,
        taskId: meta?.taskId,
        taintReason,
      });
      return { allowed: true };
    }

    if (tier === 'red') {
      this.appendAudit({ toolName, tier, decision: 'blocked_red', actionSummary: summary, taskId: meta?.taskId });
      this.emit('sentinel:blocked', { toolName, summary, taskId: meta?.taskId });
      return {
        allowed: false,
        reason: `🔴 红灯拦截：操作「${summary}」属于不可逆高危行为（红灯权限），系统已强制拒绝执行。如需放开自动执行，可在设置中切换为「完全自主模式」。`,
      };
    }

    // P1-7: Check abort signal BEFORE suspending on approval to prevent bossChatLock deadlocks
    if (meta?.signal?.aborted) {
      this.appendAudit({
        toolName,
        tier: 'yellow',
        decision: 'rejected',
        actionSummary: summary,
        taskId: meta?.taskId,
        taintReason,
      });
      return {
        allowed: false,
        reason: `🟡 操作已取消或审批超时（${summary}）。`,
      };
    }

    // Yellow tier: suspend and wait for explicit approval (with shortCode, optional diffPreview, taintReason, AbortSignal + timeout!)
    const req: ApprovalRequest = {
      id: shortId('apr'),
      shortCode: this.generateShortCode(),
      taskId: meta?.taskId,
      taskTitle: meta?.taskTitle,
      toolName,
      tier: 'yellow',
      actionSummary: summary,
      args,
      status: 'pending',
      createdAt: new Date().toISOString(),
      ...(meta?.diffPreview ? { diffPreview: meta.diffPreview } : {}),
      ...(taintReason ? { taintReason } : {}),
    };

    this.approvals.push(req);
    this.saveApprovals();

    const timeoutMs =
      typeof meta?.timeoutMs === 'number' && Number.isFinite(meta.timeoutMs) && meta.timeoutMs > 0
        ? meta.timeoutMs
        : DEFAULT_APPROVAL_TIMEOUT_MS;

    const decision = await new Promise<{ approved: boolean; note?: string }>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (meta?.signal) {
          meta.signal.removeEventListener('abort', onAbort);
        }
      };

      const settle = (approved: boolean, note?: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingWaiters.delete(req.id);
        resolve({ approved, note });
      };

      const onAbort = () => {
        this.resolveApproval(req.id, false, '操作已取消或审批超时');
      };

      // Register waiter BEFORE emitting events so synchronous listeners resolving the approval settle immediately!
      this.pendingWaiters.set(req.id, settle);

      if (meta?.signal) {
        if (meta.signal.aborted) {
          onAbort();
          return;
        }
        meta.signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        this.resolveApproval(req.id, false, '操作已取消或审批超时');
      }, timeoutMs);
      if (timeoutMs >= 60_000) {
        timer.unref();
      }

      this.emit('approval:created', req);
      meta?.onApprovalRequested?.(req);
    });

    this.appendAudit({
      toolName,
      tier: 'yellow',
      decision: decision.approved ? 'approved' : 'rejected',
      actionSummary: summary,
      taskId: meta?.taskId,
      taintReason,
    });

    if (!decision.approved) {
      return {
        allowed: false,
        approvalId: req.id,
        reason: `🟡 主人已驳回该操作（${summary}）${decision.note ? `：${decision.note}` : ''}。请调整方案或停止该步骤。`,
      };
    }

    if (toolName === 'web_fetch' && scopeId && typeof args.url === 'string') {
      this.recordKnownDomain(scopeId, args.url);
    }

    return { allowed: true, approvalId: req.id };
  }

  resolveApproval(id: string, approved: boolean, note?: string): ApprovalRequest | null {
    const item = this.approvals.find((a) => a.id === id);
    if (!item || item.status !== 'pending') return null;
    item.status = approved ? 'approved' : 'rejected';
    item.resolvedAt = new Date().toISOString();
    item.note = note;
    this.saveApprovals();
    this.emit('approval:resolved', item);

    const waiter = this.pendingWaiters.get(id);
    if (waiter) {
      this.pendingWaiters.delete(id);
      waiter(approved, note);
    }
    return item;
  }

  resolveApprovalByShortCode(
    shortCode: string,
    approved: boolean,
    note?: string
  ): { ok: boolean; approval?: ApprovalRequest; error?: string } {
    const normalized = String(shortCode || '').trim().replace(/^#/, '');
    if (!normalized) {
      return { ok: false, error: '审批短号不能为空' };
    }
    const pendingMatch = this.approvals.find(
      (a) => a.status === 'pending' && a.shortCode === normalized
    );
    if (!pendingMatch) {
      const resolvedMatch = [...this.approvals]
        .reverse()
        .find((a) => a.shortCode === normalized);
      if (resolvedMatch) {
        return {
          ok: false,
          error: `审批 #${normalized} 已处理（状态：${resolvedMatch.status === 'approved' ? '已批准' : '已驳回'}）`,
        };
      }
      return { ok: false, error: `未找到待审批短号 #${normalized}` };
    }
    const resolved = this.resolveApproval(pendingMatch.id, approved, note);
    if (!resolved) {
      return { ok: false, error: `审批 #${normalized} 状态已变更，无法重复处理` };
    }
    return { ok: true, approval: resolved };
  }

  cancelPendingForTask(taskId: string, note = '所属任务已取消'): void {
    for (const a of this.approvals) {
      if (a.taskId === taskId && a.status === 'pending') {
        this.resolveApproval(a.id, false, note);
      }
    }
  }

  cancelAllPending(note = '服务已停止'): void {
    for (const a of this.approvals) {
      if (a.status === 'pending') {
        this.resolveApproval(a.id, false, note);
      }
    }
  }
}
