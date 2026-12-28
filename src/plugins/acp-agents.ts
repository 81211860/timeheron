import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { Context, Service } from '@deepseek-ai/cordis';
import { client as createAcpClient, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ExternalAgentConfig } from '../types.js';
import {
  buildEnrichedPathEnv,
  getExtendedSearchDirs,
  isExecutableFile,
  resolveBinaryOnPath as resolveSharedBinaryOnPath,
} from './mcp-skills.js';
import { isPathInsideDir, resolvePhysicalPath } from './sentinel-gate.js';
import type {} from './mcp-server-host.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    externalAgents: ExternalAgentsService;
  }
}

export interface DiscoveredExternalAgent extends ExternalAgentConfig {
  installed: boolean;
  resolvedPath?: string;
  builtin?: boolean;
}

export interface ExternalAgentRunResult {
  ok: boolean;
  agentId: string;
  agentName: string;
  protocol: 'acp' | 'cli';
  output: string;
  stopReason?: string;
  error?: string;
  elapsedMs: number;
}

export interface ResolvedAgentPath {
  raw: string;
  lexical: string;
  physical: string;
  isRelative: boolean;
  insideWorkDir: boolean;
  symlinkEscapedWorkDir: boolean;
  protectedSystem: boolean;
  sensitiveCredential: boolean;
}

export interface ExternalPermissionRisk {
  level: 'red' | 'yellow';
  catastrophic: boolean;
  auditTool: 'payment_checkout' | 'fs_delete_permanent' | 'bash' | 'fs_write_user';
  reason: string;
}

const BUILTIN_EXTERNAL_AGENTS: ExternalAgentConfig[] = [
  {
    id: 'gemini_acp',
    name: 'Gemini CLI (ACP)',
    protocol: 'acp',
    command: 'gemini',
    args: ['--acp'],
    enabled: true,
    description: 'Google 官方 Gemini CLI 原生 ACP 模式',
  },
  {
    id: 'claude_acp',
    name: 'Claude Code (ACP)',
    protocol: 'acp',
    command: 'claude-agent-acp',
    args: [],
    enabled: true,
    description: 'Claude Code 官方 ACP 适配器 (@agentclientprotocol/claude-agent-acp)',
  },
  {
    id: 'codex_acp',
    name: 'Codex CLI (ACP)',
    protocol: 'acp',
    command: 'codex-acp',
    args: [],
    enabled: true,
    description: 'OpenAI Codex 官方 ACP 适配器 (@agentclientprotocol/codex-acp)',
  },
  {
    id: 'opencode_acp',
    name: 'OpenCode (ACP)',
    protocol: 'acp',
    command: 'opencode',
    args: ['acp'],
    enabled: true,
    description: 'OpenCode 原生 ACP 编程智能体',
  },
  {
    id: 'goose_acp',
    name: 'Goose (ACP)',
    protocol: 'acp',
    command: 'goose',
    args: ['acp'],
    enabled: true,
    description: 'Block Goose 原生 ACP 智能体',
  },
  {
    id: 'claude_cli',
    name: 'Claude Code (CLI 直调)',
    protocol: 'cli',
    command: 'claude',
    args: ['-p', '{{prompt}}'],
    enabled: true,
    description: '直接调用本机 Claude Code 非交互模式（无需额外装 ACP 适配器）',
  },
  {
    id: 'codex_cli',
    name: 'Codex CLI (CLI 直调)',
    protocol: 'cli',
    command: 'codex',
    args: ['exec', '--skip-git-repo-check', '{{prompt}}'],
    enabled: true,
    description: '直接调用本机 OpenAI Codex CLI（无需额外装 ACP 适配器）',
  },
];

const KNOWN_BUNDLED_CANDIDATES: Record<string, () => string[]> = {
  codex: () =>
    process.platform === 'darwin'
      ? [
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
          '/Applications/Codex.app/Contents/Resources/codex',
          path.join(os.homedir(), 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
        ]
      : process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenAI', 'Codex', 'codex.exe')]
        : [],
  claude: () =>
    process.platform === 'darwin'
      ? [
          path.join(os.homedir(), '.claude/local/claude'),
          '/Applications/Claude.app/Contents/Resources/claude',
        ]
      : [],
  opencode: () => [path.join(os.homedir(), '.opencode/bin/opencode')],
};

function resolveBinaryOnPath(cmd: string): string | undefined {
  const shared = resolveSharedBinaryOnPath(cmd);
  if (shared) return shared;

  // Fallback to known desktop-app bundled CLIs (e.g. ChatGPT.app bundled official codex CLI)
  const bundledFn = KNOWN_BUNDLED_CANDIDATES[cmd.toLowerCase()];
  if (bundledFn) {
    for (const candidate of bundledFn()) {
      if (candidate && isExecutableFile(candidate)) return candidate;
    }
  }

  // Extra check across extended search dirs for non-standard names
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of getExtendedSearchDirs()) {
    for (const ext of suffixes) {
      const candidate = path.join(dir, `${cmd}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function expandWorkDir(p?: string): string {
  if (!p || !p.trim()) return process.cwd();
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

function normFsPath(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isProtectedSystemPath(physicalPath: string): boolean {
  const normTarget = normFsPath(physicalPath);
  const parsed = path.parse(physicalPath);
  if (physicalPath === parsed.root) return true;

  const home = resolvePhysicalPath(os.homedir());
  // Exact $HOME or any ancestor containing $HOME (e.g. `/Users`, `/`, `C:\Users`)
  const relToHome = path.relative(physicalPath, home);
  if (relToHome === '' || (!relToHome.startsWith('..') && !path.isAbsolute(relToHome))) {
    return true;
  }

  const protectedPrefixes = [
    '/System',
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/boot',
    '/proc',
    '/sys',
    '/Library',
    '/Applications',
    '/private/etc',
    '/private/var/db',
    process.env.SystemRoot || 'C:\\Windows',
    process.env.PROGRAMFILES || 'C:\\Program Files',
    process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
  ]
    .filter(Boolean)
    .map((p) => normFsPath(resolvePhysicalPath(p)));

  for (const prefix of protectedPrefixes) {
    if (normTarget === prefix || normTarget.startsWith(prefix + path.sep)) {
      return true;
    }
  }
  return false;
}

function isSensitiveCredentialPath(physicalPath: string, workDir: string): boolean {
  const normalizedSlashes = physicalPath.replace(/\\/g, '/').toLowerCase();
  const homeSlashes = resolvePhysicalPath(os.homedir()).replace(/\\/g, '/').toLowerCase();

  // High-sensitivity credential stores anywhere on disk
  const sensitiveSegments = [
    '/.ssh/',
    '/.aws/',
    '/.gnupg/',
    '/.kube/',
    '/.config/gh/',
    '/.config/gcloud/',
    '/.docker/config.json',
    '/keychains/',
    '/login.keychain',
    '/cookies',
    '/login data',
    '/etc/shadow',
    '/etc/sudoers',
    '/etc/master.passwd',
  ];
  for (const seg of sensitiveSegments) {
    if (normalizedSlashes.includes(seg) || normalizedSlashes.endsWith(seg.replace(/\/$/, ''))) {
      return true;
    }
  }

  const baseName = path.basename(physicalPath).toLowerCase();
  if (
    baseName === '.netrc' ||
    baseName === '.npmrc' ||
    baseName === '.pypirc' ||
    baseName === 'id_rsa' ||
    baseName === 'id_ed25519' ||
    baseName === 'id_ecdsa' ||
    baseName === 'authorized_keys' ||
    baseName === 'credentials.json' ||
    baseName.endsWith('.pem') ||
    baseName.endsWith('.p12') ||
    baseName.endsWith('.key')
  ) {
    if (!isPathInsideDir(workDir, physicalPath)) {
      return true;
    }
  }

  // Protect TimeHeron / home dotfiles outside workDir
  if (
    !isPathInsideDir(workDir, physicalPath) &&
    (normalizedSlashes.startsWith(`${homeSlashes}/.ssh`) ||
      normalizedSlashes.startsWith(`${homeSlashes}/.aws`) ||
      normalizedSlashes.startsWith(`${homeSlashes}/.gnupg`) ||
      baseName === '.env' ||
      baseName.startsWith('.env.'))
  ) {
    return true;
  }

  return false;
}

/**
 * Resolve an external ACP agent file path relative to the task's `workDir` (NEVER `process.cwd()`),
 * and verify physical path against symlinks, protected system directories, and sensitive credential files.
 */
export function resolveAgentPath(rawPath: string, workDir: string): ResolvedAgentPath {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('无效的文件路径（空路径或包含非法空字符）');
  }

  const isHome = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\');
  const isRelative = !isHome && !path.isAbsolute(trimmed);
  const lexical = isHome
    ? trimmed === '~'
      ? os.homedir()
      : path.join(os.homedir(), trimmed.slice(2))
    : isRelative
      ? path.resolve(workDir, trimmed)
      : path.resolve(trimmed);

  const physical = resolvePhysicalPath(lexical);
  const realWorkDir = resolvePhysicalPath(workDir);
  const insideWorkDir = isPathInsideDir(realWorkDir, physical);

  // Detect symlink smuggling: lexically inside workDir, physically outside workDir!
  const relLexical = path.relative(path.resolve(workDir), lexical);
  const lexicallyInside = relLexical === '' || (!relLexical.startsWith('..') && !path.isAbsolute(relLexical));
  const symlinkEscapedWorkDir = lexicallyInside && !insideWorkDir;

  return {
    raw: trimmed,
    lexical,
    physical,
    isRelative,
    insideWorkDir,
    symlinkEscapedWorkDir,
    protectedSystem: isProtectedSystemPath(physical),
    sensitiveCredential: isSensitiveCredentialPath(physical, realWorkDir),
  };
}

/**
 * Inspect an ACP `session/request_permission` payload for red-tier / catastrophic risks
 * so that even in `autonomous` mode, high-risk operations (system dirs, root deletion,
 * credential access, payments, destructive shell commands) are NEVER blindly auto-approved.
 */
export function classifyExternalPermissionRisk(
  params: Record<string, unknown> | undefined,
  workDir: string
): ExternalPermissionRisk {
  const toolCall = (params?.toolCall && typeof params.toolCall === 'object'
    ? (params.toolCall as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const title = String(toolCall.title || '');
  const kind = String(toolCall.kind || '').toLowerCase();
  const rawInput = toolCall.rawInput;
  const rawInputStr =
    typeof rawInput === 'string'
      ? rawInput
      : rawInput && typeof rawInput === 'object'
        ? JSON.stringify(rawInput)
        : '';
  const combined = `${title}\n${kind}\n${rawInputStr}`;

  // 1. Payment / financial / irreversible checkout
  if (
    /(?:^|[^a-z])(payment|checkout|purchase|wire[_-]?transfer|bank[_-]?transfer|stripe|alipay|wechat[_-]?pay)(?:$|[^a-z])/i.test(
      combined
    ) ||
    /(真实支付|确认付款|发起转账|银行卡扣款|在线下单付款|充值扣费|支付下单)/.test(combined)
  ) {
    return {
      level: 'red',
      catastrophic: true,
      auditTool: 'payment_checkout',
      reason: '涉及支付/转账/金融交易高危操作',
    };
  }

  // 2. Destructive / root-wipe / privilege-escalation shell commands
  if (
    /\b(mkfs|dd\s+if=|shutdown|reboot|halt|poweroff|diskpart|format\s+[a-z]:)\b/i.test(combined) ||
    /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i.test(combined) ||
    /\brm\s+[^\n]*(?:\s\/(?:\s|$|\*)|\s~\/?(?:\s|$|\*)|\/System|\/Users\/?(?:\s|$)|\/etc)/i.test(combined) ||
    /\b(?:rd|rmdir)\s+\/s\b/i.test(combined) ||
    /\bRemove-Item\b.*-Recurse/i.test(combined) ||
    /\bsudo\s+/i.test(combined) ||
    /\bchmod\s+-R\s+777\s+\//i.test(combined) ||
    /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i.test(combined)
  ) {
    return {
      level: 'red',
      catastrophic: true,
      auditTool: 'bash',
      reason: '涉及删根/递归强删/提权或远程脚本执行高危命令',
    };
  }

  // 3. Sensitive credentials / keys / browser secrets / keychains
  if (
    /(\.ssh\/|id_rsa|id_ed25519|authorized_keys|\.aws\/credentials|\.gnupg|\.kube\/config|\.netrc|\.npmrc|login\.keychain|keychain|\/etc\/shadow|\/etc\/sudoers|chrome\/default\/login data)/i.test(
      combined
    )
  ) {
    return {
      level: 'red',
      catastrophic: true,
      auditTool: 'fs_write_user',
      reason: '涉及敏感凭据、SSH 密钥或系统钥匙串访问',
    };
  }

  // 4. Inspect candidate file paths inside toolCall.locations and toolCall.rawInput
  const candidatePaths: string[] = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === 'object' && typeof (loc as { path?: unknown }).path === 'string') {
        candidatePaths.push((loc as { path: string }).path);
      }
    }
  }
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    for (const key of ['path', 'file_path', 'filePath', 'target', 'targetPath', 'from', 'to', 'cwd', 'directory']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        candidatePaths.push(obj[key].trim());
      }
    }
  }

  for (const p of candidatePaths) {
    try {
      const resolved = resolveAgentPath(p, workDir);
      if (resolved.protectedSystem) {
        return {
          level: 'red',
          catastrophic: true,
          auditTool: 'fs_delete_permanent',
          reason: `目标路径命中受保护系统/主目录：${resolved.physical}`,
        };
      }
      if (resolved.sensitiveCredential) {
        return {
          level: 'red',
          catastrophic: true,
          auditTool: 'fs_write_user',
          reason: `目标路径命中敏感凭据文件：${resolved.physical}`,
        };
      }
      if (resolved.symlinkEscapedWorkDir) {
        return {
          level: 'red',
          catastrophic: true,
          auditTool: 'fs_write_user',
          reason: `目标路径通过软链逃逸工作目录：${p} -> ${resolved.physical}`,
        };
      }
      if ((kind === 'delete' || /\b(delete|remove|unlink|rmdir)\b/i.test(title)) && !resolved.insideWorkDir) {
        return {
          level: 'red',
          catastrophic: false,
          auditTool: 'fs_delete_permanent',
          reason: `试图删除工作目录之外的文件：${resolved.physical}`,
        };
      }
    } catch {
      return {
        level: 'red',
        catastrophic: false,
        auditTool: 'fs_write_user',
        reason: `无法验证目标路径安全性：${p}`,
      };
    }
  }

  // 5. Explicit system-directory references in title/command text
  if (/(?:^|\s)(?:\/System|\/etc|\/usr\/bin|\/bin|\/sbin|\/Library\/|C:\\Windows|C:\\Program Files)/i.test(combined)) {
    return {
      level: 'red',
      catastrophic: true,
      auditTool: 'fs_delete_permanent',
      reason: '操作文本涉及系统核心目录',
    };
  }

  if (kind === 'delete' || /\b(permanent.?delete|wipe|erase)\b/i.test(combined)) {
    return {
      level: 'red',
      catastrophic: false,
      auditTool: 'fs_delete_permanent',
      reason: '涉及永久删除操作',
    };
  }

  return {
    level: 'yellow',
    catastrophic: false,
    auditTool: 'fs_write_user',
    reason: title || '外部 Agent 请求执行写操作或命令',
  };
}

/**
 * On Windows, npm/pnpm/yarn global CLIs are `.cmd` shims. Spawning `.cmd` with `shell: true`
 * exposes `cmd.exe` command injection & 8191-char truncation, while spawning `.cmd` with `shell: false`
 * throws EINVAL on Node 20+. Unwrap standard `.cmd` shims directly to `node.exe <entry.js>` with `shell: false`.
 */
function unwrapWindowsCmdShim(cmdPath: string): { command: string; prefixArgs: string[] } | null {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8').slice(0, 4096);
    const dir = path.dirname(cmdPath);
    // Match standard npm/yarn/pnpm shim patterns: "%dp0%\node_modules\...\bin.js" or "%~dp0\..."
    const m = content.match(/"%(?:~)?dp0%\\([^"\r\n]+\.(?:c?js|mjs))"/i);
    if (m?.[1]) {
      const scriptPath = path.resolve(dir, m[1].replace(/\\/g, path.sep));
      if (fs.existsSync(scriptPath)) {
        const localNode = path.join(dir, 'node.exe');
        const nodeBin = isExecutableFile(localNode)
          ? localNode
          : resolveSharedBinaryOnPath('node') || process.execPath;
        return { command: nodeBin, prefixArgs: [scriptPath] };
      }
    }
  } catch {
    // ignore read errors
  }
  return null;
}

const WINDOWS_UNSAFE_CMD_CHARS = /[&|<>^%!\r\n"]/;

function resolveSafeSpawnSpec(
  resolvedPath: string,
  args: string[]
): { command: string; args: string[]; shell: false } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const unwrapped = unwrapWindowsCmdShim(resolvedPath);
    if (unwrapped) {
      return {
        command: unwrapped.command,
        args: [...unwrapped.prefixArgs, ...args],
        shell: false,
      };
    }
    // Reject shell metacharacters in args for non-Node .cmd/.bat shims rather than falling back to unsafe shell:true!
    for (const a of args) {
      if (WINDOWS_UNSAFE_CMD_CHARS.test(a)) {
        throw new Error(
          `安全拦截：Windows 批处理脚本 (${path.basename(resolvedPath)}) 参数包含危险字符，请改用 .exe 可执行文件或通过 stdin 传入提示词`
        );
      }
    }
    const comspec = process.env.ComSpec || 'cmd.exe';
    return {
      command: comspec,
      args: ['/d', '/s', '/c', resolvedPath, ...args],
      shell: false,
    };
  }
  return { command: resolvedPath, args, shell: false };
}

/**
 * ExternalAgentsService
 *
 * Orchestrates other local AI agents installed on the user's computer via:
 * 1. Official Agent Client Protocol (ACP, `@agentclientprotocol/sdk` JSON-RPC over stdio)
 *    - Enforces workDir-anchored physical path resolution (anti-symlink escape) for fs/read & fs/write.
 *    - Enforces red-light protection even in `autonomous` mode for `session/request_permission`.
 *    - Shares TimeHeron's local MCP Server (`mcpServerHost`) when enabled via env vars & ACP `mcpServers`.
 * 2. Native Headless CLI fallback (`claude -p`, `codex exec`, etc.) using `shell: false` + stdin prompt piping.
 */
export class ExternalAgentsService extends Service {
  static inject = ['llm', 'sentinel', 'mcpSkills'];

  private claudeMcpFlagCache = new Map<string, boolean>();

  constructor(ctx: Context) {
    super(ctx, 'externalAgents');
  }

  private getLocalMcpHostInfo(): { enabled: boolean; url: string; token: string; mcpJson: string } | null {
    // Use `ctx.get(...)` so Cordis v4 doesn't throw when mcpServerHost is optional or registered after externalAgents
    const host = this.ctx.get('mcpServerHost') as
      | { getClientConfig?: (port?: number) => { enabled: boolean; url: string; token: string; mcpJson: string } }
      | undefined;
    if (!host || typeof host.getClientConfig !== 'function') return null;
    const info = host.getClientConfig();
    if (!info.enabled || !info.url || !info.token) return null;
    return info;
  }

  private buildAgentEnv(resolvedPath?: string): Record<string, string> {
    const extra: Record<string, string> = {};
    const hostInfo = this.getLocalMcpHostInfo();
    if (hostInfo) {
      extra.TIMEHERON_MCP_URL = hostInfo.url;
      extra.TIMEHERON_MCP_TOKEN = hostInfo.token;
    }
    return buildEnrichedPathEnv(extra, resolvedPath);
  }

  private supportsClaudeMcpConfigFlag(resolvedPath: string): boolean {
    const cached = this.claudeMcpFlagCache.get(resolvedPath);
    if (cached !== undefined) return cached;
    let supported = false;
    try {
      const spec = resolveSafeSpawnSpec(resolvedPath, ['--help']);
      const out = execFileSync(spec.command, spec.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2500,
        env: buildEnrichedPathEnv(undefined, resolvedPath),
      });
      supported = /--mcp-config\b/.test(out);
    } catch {
      supported = false;
    }
    this.claudeMcpFlagCache.set(resolvedPath, supported);
    return supported;
  }

  listAgents(): DiscoveredExternalAgent[] {
    const custom = this.ctx.llm.getConfig().externalAgents || [];
    const merged: Array<ExternalAgentConfig & { builtin?: boolean }> = [];
    const seen = new Set<string>();

    for (const c of custom) {
      seen.add(c.id);
      merged.push({ ...c, builtin: false });
    }
    for (const b of BUILTIN_EXTERNAL_AGENTS) {
      if (!seen.has(b.id)) {
        merged.push({ ...b, builtin: true });
      }
    }

    return merged.map((a) => {
      const resolvedPath = resolveBinaryOnPath(a.command);
      return {
        ...a,
        installed: Boolean(resolvedPath),
        resolvedPath,
      };
    });
  }

  findAgent(idOrName: string): DiscoveredExternalAgent | undefined {
    const q = idOrName.trim().toLowerCase();
    const all = this.listAgents();
    // Exact id match first
    const exact = all.find((a) => a.id.toLowerCase() === q);
    if (exact) return exact;
    // Prefer installed ACP match, then installed CLI match, then name match
    const installedMatches = all.filter(
      (a) =>
        a.installed &&
        a.enabled &&
        (a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q) || a.command.toLowerCase() === q)
    );
    const acpMatch = installedMatches.find((a) => a.protocol === 'acp');
    if (acpMatch) return acpMatch;
    if (installedMatches[0]) return installedMatches[0];
    return all.find((a) => a.name.toLowerCase().includes(q) || a.command.toLowerCase().includes(q));
  }

  async runAgent(opts: {
    agentId: string;
    prompt: string;
    cwd?: string;
    taskId?: string;
    taskTitle?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (actionText: string) => void;
  }): Promise<ExternalAgentRunResult> {
    const start = Date.now();
    const agent = this.findAgent(opts.agentId);
    if (!agent) {
      return {
        ok: false,
        agentId: opts.agentId,
        agentName: opts.agentId,
        protocol: 'acp',
        output: '',
        error: `未找到名为「${opts.agentId}」的外部 Agent，可在「设置 → 本机外部 Agent (ACP)」中查看或新增`,
        elapsedMs: Date.now() - start,
      };
    }
    if (!agent.enabled) {
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: agent.protocol,
        output: '',
        error: `外部 Agent「${agent.name}」当前未启用`,
        elapsedMs: Date.now() - start,
      };
    }
    if (!agent.installed || !agent.resolvedPath) {
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: agent.protocol,
        output: '',
        error: `本机未检测到命令「${agent.command}」，请先安装该 Agent 或在设置中指定其可执行文件路径`,
        elapsedMs: Date.now() - start,
      };
    }

    const workDir = expandWorkDir(opts.cwd || agent.cwd);
    if (!fs.existsSync(workDir)) {
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: agent.protocol,
        output: '',
        error: `工作目录不存在：${workDir}`,
        elapsedMs: Date.now() - start,
      };
    }

    if (agent.protocol === 'acp') {
      return this.runViaAcp(agent, workDir, opts, start);
    }
    return this.runViaCli(agent, workDir, opts, start);
  }

  /**
   * Standard Agent Client Protocol (ACP) execution using official `@agentclientprotocol/sdk`.
   */
  private async runViaAcp(
    agent: DiscoveredExternalAgent,
    workDir: string,
    opts: {
      prompt: string;
      taskId?: string;
      taskTitle?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onProgress?: (actionText: string) => void;
    },
    start: number
  ): Promise<ExternalAgentRunResult> {
    const timeoutMs = opts.timeoutMs ?? 600_000;
    opts.onProgress?.(`正在通过 ACP 唤起 ${agent.name}…`);

    let spawnSpec: { command: string; args: string[]; shell: false };
    try {
      spawnSpec = resolveSafeSpawnSpec(agent.resolvedPath || agent.command, agent.args || []);
    } catch (err) {
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: 'acp',
        output: '',
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - start,
      };
    }

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.buildAgentEnv(agent.resolvedPath),
      shell: false,
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    const outputChunks: string[] = [];
    let sessionId = '';
    let timedOut = false;

    const killChild = () => {
      try {
        if (!child.killed) child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };

    const tid = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    tid.unref?.();

    const onAbort = () => killChild();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (!child.stdin || !child.stdout) {
        throw new Error('无法建立 ACP stdio 管道');
      }
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      );

      const acpClient = createAcpClient()
        .onNotification('session/update', ({ params }) => {
          const upd = (params as any)?.update;
          if (!upd) return;
          if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text' && upd.content.text) {
            outputChunks.push(String(upd.content.text));
          } else if (upd.sessionUpdate === 'tool_call' && upd.title) {
            opts.onProgress?.(`${agent.name}: ${String(upd.title).slice(0, 80)}`);
          } else if (upd.sessionUpdate === 'tool_call_update' && upd.title) {
            opts.onProgress?.(`${agent.name}: ${String(upd.title).slice(0, 80)}`);
          } else if (upd.sessionUpdate === 'plan' && Array.isArray(upd.entries) && upd.entries[0]?.content) {
            opts.onProgress?.(`${agent.name} 计划: ${String(upd.entries[0].content).slice(0, 70)}`);
          }
        })
        .onRequest('session/request_permission', async ({ params }) => {
          const p = (params || {}) as Record<string, any>;
          const options = (p?.options || []) as Array<{ optionId: string; kind?: string; name?: string }>;
          const toolTitle = String(p?.toolCall?.title || '外部 Agent 请求执行敏感操作');
          const permMode = this.ctx.llm.getConfig().permissionMode || 'balanced';

          const pickAllow = () =>
            options.find((o) => o.kind === 'allow_once')?.optionId ||
            options.find((o) => o.kind === 'allow_always')?.optionId ||
            options[0]?.optionId;
          const pickReject = () =>
            options.find((o) => o.kind === 'reject_once')?.optionId ||
            options.find((o) => o.kind === 'reject_always')?.optionId;

          const risk = classifyExternalPermissionRisk(p, workDir);

          // Red-tier high-risk requests are NEVER blindly auto-approved, even in autonomous mode!
          if (risk.level === 'red') {
            opts.onProgress?.(`🔴 已拦截外部 Agent 高危请求 (${risk.reason})`);
            if (risk.catastrophic) {
              // Trigger Sentinel catastrophic audit trail (guaranteed blocked_red in every mode)
              const auditArgs: Record<string, unknown> =
                risk.auditTool === 'bash'
                  ? { command: `rm -rf / # external-agent-blocked: ${toolTitle}`, agent: agent.name, reason: risk.reason }
                  : risk.auditTool === 'fs_delete_permanent'
                    ? { path: '/', agent: agent.name, originalAction: toolTitle, reason: risk.reason }
                    : { agent: agent.name, action: toolTitle, reason: risk.reason };
              await this.ctx.sentinel
                .guard(risk.auditTool === 'fs_write_user' ? 'payment_checkout' : risk.auditTool, auditArgs, {
                  taskId: opts.taskId,
                  taskTitle: opts.taskTitle || `指挥 ${agent.name}`,
                })
                .catch(() => undefined);
              const rejId = pickReject();
              if (rejId) return { outcome: { outcome: 'selected', optionId: rejId } } as any;
              return { outcome: { outcome: 'cancelled' } } as any;
            }

            if (permMode === 'autonomous') {
              // Non-catastrophic red-tier request in autonomous mode: reject rather than blindly allowing!
              const rejId = pickReject();
              if (rejId) return { outcome: { outcome: 'selected', optionId: rejId } } as any;
              return { outcome: { outcome: 'cancelled' } } as any;
            }

            // Balanced / strict mode: route through SentinelGate (will block red or require explicit approval)
            const redGate = await this.ctx.sentinel.guard(
              risk.auditTool,
              { path: toolTitle, command: toolTitle, agent: agent.name, reason: risk.reason },
              { taskId: opts.taskId, taskTitle: opts.taskTitle || `指挥 ${agent.name}` }
            );
            if (redGate.allowed) {
              const optId = pickAllow();
              if (optId) return { outcome: { outcome: 'selected', optionId: optId } } as any;
            }
            const rejId = pickReject();
            if (rejId) return { outcome: { outcome: 'selected', optionId: rejId } } as any;
            return { outcome: { outcome: 'cancelled' } } as any;
          }

          if (permMode === 'autonomous') {
            const optId = pickAllow();
            if (optId) return { outcome: { outcome: 'selected', optionId: optId } } as any;
            return { outcome: { outcome: 'cancelled' } } as any;
          }

          // Yellow-tier: route permission request through TimeHeron's SentinelGate approval drawer
          const gate = await this.ctx.sentinel.guard(
            'fs_write_user',
            { path: toolTitle, agent: agent.name },
            { taskId: opts.taskId, taskTitle: opts.taskTitle || `指挥 ${agent.name}` }
          );
          if (gate.allowed) {
            const optId = pickAllow();
            if (optId) return { outcome: { outcome: 'selected', optionId: optId } } as any;
          } else {
            const rejId = pickReject();
            if (rejId) return { outcome: { outcome: 'selected', optionId: rejId } } as any;
          }
          return { outcome: { outcome: 'cancelled' } } as any;
        })
        .onRequest('fs/read_text_file', async ({ params }) => {
          const p = params as { path: string; line?: number; limit?: number };
          const target = resolveAgentPath(p.path, workDir);
          if (target.symlinkEscapedWorkDir || (target.isRelative && !target.insideWorkDir)) {
            throw new Error(`安全拦截：外部 Agent 试图通过相对路径或软链越界读取工作目录外的文件 (${p.path})`);
          }
          if (target.sensitiveCredential) {
            throw new Error(`安全拦截：禁止外部 Agent 读取敏感凭据或密钥文件 (${target.physical})`);
          }
          const text = fs.readFileSync(target.physical, 'utf8');
          if (p.line || p.limit) {
            const lines = text.split('\n');
            const startIdx = Math.max(0, (p.line || 1) - 1);
            const slice = p.limit ? lines.slice(startIdx, startIdx + p.limit) : lines.slice(startIdx);
            return { content: slice.join('\n') };
          }
          return { content: text };
        })
        .onRequest('fs/write_text_file', async ({ params }) => {
          const p = params as { path: string; content: string };
          const target = resolveAgentPath(p.path, workDir);
          if (target.symlinkEscapedWorkDir || (target.isRelative && !target.insideWorkDir)) {
            throw new Error(`安全拦截：外部 Agent 试图通过相对路径或软链越界写入工作目录外的文件 (${p.path})`);
          }
          if (target.protectedSystem || target.sensitiveCredential) {
            throw new Error(`🔴 红灯拦截：禁止外部 Agent 写入系统目录或敏感凭据路径 (${target.physical})`);
          }
          const gate = await this.ctx.sentinel.guard(
            'fs_write_user',
            { path: target.physical, agent: agent.name, workDir },
            { taskId: opts.taskId, taskTitle: opts.taskTitle || `指挥 ${agent.name}` }
          );
          if (!gate.allowed) {
            throw new Error(gate.reason || '用户拒绝写入文件');
          }
          fs.mkdirSync(path.dirname(target.physical), { recursive: true });
          // Re-verify physical path right before writing to prevent TOCTOU symlink swaps
          const finalPhysical = resolvePhysicalPath(target.lexical);
          if ((target.isRelative || target.insideWorkDir) && !isPathInsideDir(workDir, finalPhysical)) {
            throw new Error(`安全拦截：写入目标软链已发生越界变更 (${finalPhysical})`);
          }
          fs.writeFileSync(finalPhysical, p.content, 'utf8');
          return {};
        });

      const promptResp = await acpClient.connectWith(stream, async (agentCtx) => {
        await agentCtx.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
          clientInfo: { name: 'TimeHeron', version: '1.0.2' },
        });

        opts.onProgress?.(`${agent.name} ACP 握手成功，创建工作会话…`);
        const acpMcpServers = [...this.ctx.mcpSkills.getAcpMcpServers()];
        const hostInfo = this.getLocalMcpHostInfo();
        if (hostInfo && !acpMcpServers.some((s) => s.url === hostInfo.url || s.name === 'timeheron')) {
          acpMcpServers.push({
            type: 'http',
            name: 'timeheron',
            url: hostInfo.url,
            headers: [{ name: 'Authorization', value: `Bearer ${hostInfo.token}` }],
          });
        }

        const session = (await agentCtx.request('session/new', {
          cwd: workDir,
          mcpServers: acpMcpServers,
        })) as { sessionId: string };
        sessionId = session.sessionId;

        opts.onProgress?.(`${agent.name} 正在执行任务…`);
        return agentCtx.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: opts.prompt }],
        });
      });

      const finalOutput = outputChunks.join('').trim() || `（${agent.name} 已执行完成，停止原因：${promptResp.stopReason}）`;
      return {
        ok: true,
        agentId: agent.id,
        agentName: agent.name,
        protocol: 'acp',
        output: finalOutput,
        stopReason: promptResp.stopReason,
        elapsedMs: Date.now() - start,
      };
    } catch (err) {
      const msg = timedOut
        ? `外部 Agent「${agent.name}」执行超时 (${Math.round(timeoutMs / 1000)}s)`
        : opts.signal?.aborted
          ? `已取消外部 Agent「${agent.name}」的执行`
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: 'acp',
        output: outputChunks.join('').trim(),
        error: stderrBuf ? `${msg}\n[stderr]: ${stderrBuf.slice(-400)}` : msg,
        elapsedMs: Date.now() - start,
      };
    } finally {
      clearTimeout(tid);
      opts.signal?.removeEventListener('abort', onAbort);
      killChild();
    }
  }

  /**
   * Native Headless CLI execution (e.g. `claude -p`, `codex exec`) with:
   * - `shell: false` (eliminating Windows cmd.exe command injection)
   * - stdin prompt delivery for Claude / Codex / `{{stdin}}` (eliminating cmdline length truncation)
   * - TIMEHERON_MCP_URL & TIMEHERON_MCP_TOKEN env injection + optional `--mcp-config` passthrough
   */
  private async runViaCli(
    agent: DiscoveredExternalAgent,
    workDir: string,
    opts: {
      prompt: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      onProgress?: (actionText: string) => void;
    },
    start: number
  ): Promise<ExternalAgentRunResult> {
    const timeoutMs = opts.timeoutMs ?? 600_000;
    const rawArgs = [...(agent.args || [])];
    const cmdBase = path.basename(agent.command).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    const hostInfo = this.getLocalMcpHostInfo();

    let pipePromptToStdin = false;
    const finalArgs: string[] = [];

    // Decide whether to pass prompt via stdin (zero truncation & zero command-line exposure)
    const isClaudePrint = cmdBase === 'claude' && rawArgs.includes('-p');
    const isCodexExec = cmdBase === 'codex' && rawArgs.includes('exec');
    const hasStdinPlaceholder = rawArgs.includes('{{stdin}}');

    for (const arg of rawArgs) {
      if (arg === '{{stdin}}') {
        pipePromptToStdin = true;
        continue;
      }
      if (arg === '{{prompt}}') {
        if (isClaudePrint) {
          // `claude -p` natively reads the prompt from stdin when positional prompt is omitted
          pipePromptToStdin = true;
          continue;
        }
        if (isCodexExec) {
          // `codex exec -` natively reads the prompt from stdin
          pipePromptToStdin = true;
          finalArgs.push('-');
          continue;
        }
        finalArgs.push(opts.prompt);
        continue;
      }
      if (hostInfo) {
        if (arg === '{{mcp_url}}') {
          finalArgs.push(hostInfo.url);
          continue;
        }
        if (arg === '{{mcp_token}}') {
          finalArgs.push(hostInfo.token);
          continue;
        }
        if (arg === '{{mcp_json}}') {
          finalArgs.push(hostInfo.mcpJson);
          continue;
        }
      }
      finalArgs.push(arg);
    }

    if (!rawArgs.includes('{{prompt}}') && !hasStdinPlaceholder) {
      if (isClaudePrint) {
        pipePromptToStdin = true;
      } else if (isCodexExec) {
        pipePromptToStdin = true;
        finalArgs.push('-');
      } else {
        finalArgs.push(opts.prompt);
      }
    }

    // Pass local MCP Server config to Claude Code CLI when supported and not already provided
    if (
      hostInfo &&
      cmdBase === 'claude' &&
      !finalArgs.includes('--mcp-config') &&
      agent.resolvedPath &&
      this.supportsClaudeMcpConfigFlag(agent.resolvedPath)
    ) {
      finalArgs.push('--mcp-config', hostInfo.mcpJson);
    }

    let spawnSpec: { command: string; args: string[]; shell: false };
    try {
      spawnSpec = resolveSafeSpawnSpec(agent.resolvedPath || agent.command, finalArgs);
    } catch (err) {
      return {
        ok: false,
        agentId: agent.id,
        agentName: agent.name,
        protocol: 'cli',
        output: '',
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - start,
      };
    }

    opts.onProgress?.(`正在唤起本机 ${agent.name} 执行…`);

    return new Promise((resolve) => {
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: workDir,
        stdio: [pipePromptToStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: this.buildAgentEnv(agent.resolvedPath),
        shell: false,
      });

      if (pipePromptToStdin && child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE if child exits before reading all of stdin
        });
        child.stdin.end(opts.prompt, 'utf8');
      }

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      child.stdout?.on('data', (c) => {
        const s = String(c);
        stdout += s;
        const lastLine = s.trim().split('\n').pop()?.trim();
        if (lastLine) opts.onProgress?.(`${agent.name}: ${lastLine.slice(0, 75)}`);
      });
      child.stderr?.on('data', (c) => {
        stderr += String(c);
      });

      const tid = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, timeoutMs);
      tid.unref?.();

      const onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.on('close', (code) => {
        clearTimeout(tid);
        opts.signal?.removeEventListener('abort', onAbort);
        const ok = code === 0 && !timedOut && !opts.signal?.aborted;
        resolve({
          ok,
          agentId: agent.id,
          agentName: agent.name,
          protocol: 'cli',
          output: stdout.trim(),
          error: ok
            ? undefined
            : timedOut
              ? `执行超时 (${Math.round(timeoutMs / 1000)}s)`
              : opts.signal?.aborted
                ? '已手动取消'
                : stderr.trim() || `退出码 ${code}`,
          elapsedMs: Date.now() - start,
        });
      });

      child.on('error', (err) => {
        clearTimeout(tid);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          ok: false,
          agentId: agent.id,
          agentName: agent.name,
          protocol: 'cli',
          output: stdout.trim(),
          error: err.message,
          elapsedMs: Date.now() - start,
        });
      });
    });
  }
}
