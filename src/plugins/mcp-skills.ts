import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ApprovalRequest, McpServerConfig, ToolDefinition } from '../types.js';

export interface McpToolCallMeta {
  taskId?: string;
  taskTitle?: string;
  scopeId?: string;
  signal?: AbortSignal;
  onApprovalRequested?: (req: ApprovalRequest) => void;
  timeoutMs?: number;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpSkills: McpSkillsService;
  }
}

export interface McpSkillsPluginConfig {
  dataDir: string;
  workspaceSkillsDir?: string;
}

export interface McpServerStatus {
  id: string;
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  tools: Array<{ name: string; fullName: string; description: string }>;
  lastError?: string;
}

export interface McpToolSearchResult {
  serverId: string;
  serverName: string;
  name: string;
  fullName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpScriptRunResult {
  ok: boolean;
  result?: unknown;
  logs: string[];
  callCount: number;
  error?: string;
}

export interface SkillRecord {
  name: string;
  description: string;
  source: 'workspace' | 'user';
  filePath: string;
  body: string;
}

interface ActiveMcpTool {
  name: string;
  fullName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ActiveMcpConn {
  config: McpServerConfig;
  client: Client;
  transport: { close: () => Promise<void>; pid?: number | null; onclose?: () => void; onerror?: (err: Error) => void };
  tools: ActiveMcpTool[];
  closing: boolean;
  stderrTail: string;
}

const DIRECT_MCP_TOOL_THRESHOLD = 8;
const MCP_CONNECT_TIMEOUT_MS = 15_000;
const MCP_CALL_TIMEOUT_MS = 45_000;
const MCP_SCRIPT_DEFAULT_TIMEOUT_MS = 60_000;
const MCP_SCRIPT_MAX_TIMEOUT_MS = 120_000;
const MCP_SCRIPT_DEFAULT_MAX_CALLS = 20;
const MCP_SCRIPT_MAX_CALLS = 50;

function sanitizeId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'mcp';
}

function sanitizeSkillSlug(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii) return ascii;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hash = crypto.createHash('sha1').update(trimmed).digest('hex').slice(0, 10);
  return `skill-${hash}`;
}

/**
 * Common macOS / Linux / Windows binary directories missing from GUI desktop apps' minimal launchd/systemd PATH.
 * Shared by stdio MCP subprocesses and external ACP/CLI agents.
 */
export function getExtendedSearchDirs(): string[] {
  const home = os.homedir();
  const dirs: string[] = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    dirs.push(
      path.join(appData, 'npm'),
      path.join(localAppData, 'Programs', 'nodejs'),
      path.join(progFiles, 'nodejs'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(localAppData, 'Programs', 'OpenAI', 'Codex')
    );
  } else {
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, '.local', 'node', 'bin'),
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      path.join(home, '.volta', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.opencode', 'bin'),
      path.join(home, '.claude', 'local'),
      path.join(home, 'Library', 'pnpm'),
      path.join(home, '.local', 'share', 'pnpm'),
      path.join(home, '.fnm', 'current', 'bin'),
      path.join(home, '.asdf', 'shims'),
      path.join(home, '.mise', 'shims'),
      path.join(home, '.nodenv', 'shims'),
      path.join(home, '.pyenv', 'shims')
    );
    // Scan versioned Node installations (newest first): ~/.nvm/versions/node/*/bin, ~/.local/opt/*/bin, ~/.fnm/node-versions/*/installation/bin
    for (const scan of [
      { parent: path.join(home, '.nvm', 'versions', 'node'), sub: ['bin'] },
      { parent: path.join(home, '.local', 'opt'), sub: ['bin'] },
      { parent: path.join(home, '.fnm', 'node-versions'), sub: ['installation', 'bin'] },
    ]) {
      try {
        if (fs.existsSync(scan.parent)) {
          for (const entry of fs.readdirSync(scan.parent).sort().reverse()) {
            const binDir = path.join(scan.parent, entry, ...scan.sub);
            if (fs.existsSync(binDir)) dirs.push(binDir);
          }
        }
      } catch {
        // ignore unreadable directories
      }
    }
    dirs.push('/usr/bin', '/bin', '/usr/sbin', '/sbin');
  }
  return Array.from(new Set(dirs.filter(Boolean)));
}

export function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(p, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a clean string-valued env dictionary with enriched PATH for macOS/Linux/Windows desktop apps.
 */
export function buildEnrichedPathEnv(
  extraEnv?: Record<string, string>,
  resolvedBinaryPath?: string
): Record<string, string> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') cleanEnv[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') cleanEnv[k] = v;
    }
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const customPathEntries = (extraEnv?.PATH || extraEnv?.Path || '').split(sep).filter(Boolean);
  const processPathEntries = (process.env.PATH || process.env.Path || '').split(sep).filter(Boolean);
  const binaryDir = resolvedBinaryPath ? [path.dirname(resolvedBinaryPath)] : [];
  const merged = Array.from(new Set([...binaryDir, ...customPathEntries, ...processPathEntries, ...getExtendedSearchDirs()]));
  const joined = merged.join(sep);
  cleanEnv.PATH = joined;
  if (process.platform === 'win32' && 'Path' in cleanEnv) {
    cleanEnv.Path = joined;
  }
  return cleanEnv;
}

export function resolveBinaryOnPath(cmd: string, extraEnv?: Record<string, string>): string | undefined {
  if (!cmd || !cmd.trim()) return undefined;
  const trimmed = cmd.trim();
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const expanded =
      trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
    return isExecutableFile(expanded) ? expanded : undefined;
  }

  const env = buildEnrichedPathEnv(extraEnv);
  try {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(locator, [trimmed], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      timeout: 3000,
    })
      .split(/\r?\n/)[0]
      ?.trim();
    if (out && isExecutableFile(out)) return out;
  } catch {
    // fallback to direct directory scan below
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const searchDirs = (env.PATH || '').split(sep).filter(Boolean);
  for (const dir of searchDirs) {
    for (const ext of suffixes) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function killPidSafely(pid?: number | null): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
  } catch {
    return; // already dead
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }, 1500);
  timer.unref?.();
}

function isFatalTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message} ${(err as NodeJS.ErrnoException).code || ''}` : String(err);
  return /(ENOENT|EPIPE|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EOF|broken pipe|connection closed|transport closed|terminated|socket hang up|spawn .* ENOENT)/i.test(
    msg
  );
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    const firstLine = raw.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'))?.trim() || '自定义技能说明书';
    return { name: fallbackName, description: firstLine.slice(0, 140), body: raw.trim() };
  }
  const fm = m[1];
  const body = m[2].trim();
  const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  return {
    name: nameMatch?.[1]?.trim() || fallbackName,
    description: descMatch?.[1]?.trim() || '自定义技能说明书',
    body,
  };
}

function tokenizeSearchQuery(query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q || q === '*') return [];
  const out = new Set<string>();
  const latin = q.match(/[a-z0-9_.-]{2,}/g) || [];
  for (const w of latin) {
    out.add(w);
    for (const part of w.split(/[._-]+/)) {
      if (part.length >= 2) out.add(part);
    }
  }
  const cjk = q.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjk) {
    out.add(run);
    for (let i = 0; i <= run.length - 2; i++) {
      out.add(run.slice(i, i + 2));
    }
  }
  if (out.size === 0 && q.length >= 1) out.add(q);
  return Array.from(out);
}

function extractMcpToolOutputText(res: unknown): string {
  const content = (res as { content?: Array<{ type: string; text?: string }> })?.content;
  if (Array.isArray(content)) {
    const text = content
      .map((c) => (c.type === 'text' ? c.text || '' : JSON.stringify(c)))
      .filter(Boolean)
      .join('\n');
    return text || JSON.stringify(res);
  }
  return JSON.stringify(res);
}

/**
 * McpSkillsService
 *
 * 1. Official MCP (Model Context Protocol) Client supporting stdio, Streamable HTTP, and SSE servers.
 *    - Enriched macOS/Linux/Windows PATH discovery preventing desktop ENOENT failures.
 *    - Active timeout cleanup & orphan child termination + real-time disconnect detection (no zombie online state).
 *    - Dynamic Tool Search (`mcp_search_tools` / `mcp_call_tool`) when >8 MCP tools are connected.
 *    - Sandboxed Code Mode (`runMcpScript` / `mcp_run_script`) via `node:vm` with per-call `sentinel.guard`.
 *    - MCP Elicitation (`capabilities: { elicitation: {} }`) bridged to `ctx.sentinel.guard`.
 * 2. Progressive SKILL.md Loader compatible with Claude Code / Codex / Antigravity skill packs,
 *    including `saveSkillDraft` for automated skill distillation (TECH-5).
 */
export class McpSkillsService extends Service {
  static inject = ['llm', 'sentinel'];

  private conns = new Map<string, ActiveMcpConn>();
  private lastErrors = new Map<string, string>();
  private userSkillsDir: string;
  private workspaceSkillsDir: string;
  private skillsCache: SkillRecord[] | null = null;
  private syncQueue: Promise<McpServerStatus[]> = Promise.resolve([]);
  private disposed = false;

  constructor(ctx: Context, public pluginConfig: McpSkillsPluginConfig) {
    super(ctx, 'mcpSkills');
    this.userSkillsDir = path.join(pluginConfig.dataDir, 'skills');
    const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    this.workspaceSkillsDir = pluginConfig.workspaceSkillsDir || path.join(pkgRoot, 'skills');
    fs.mkdirSync(this.userSkillsDir, { recursive: true });
    ctx.effect(() => () => {
      this.disposed = true;
      void this.disconnectAll();
    });
  }

  // ==========================================================================
  // 1. MCP Client Lifecycle, Disconnect Recovery & Elicitation
  // ==========================================================================

  syncServers(): Promise<McpServerStatus[]> {
    const next = this.syncQueue.then(() => this.performSyncServers(), () => this.performSyncServers());
    this.syncQueue = next;
    return next;
  }

  private async performSyncServers(): Promise<McpServerStatus[]> {
    if (this.disposed) return [];
    const configured = this.ctx.llm.getConfig().mcpServers || [];
    const wantedIds = new Set(configured.filter((s) => s.enabled).map((s) => s.id));

    // Close removed or disabled servers
    for (const [id, conn] of Array.from(this.conns.entries())) {
      if (!wantedIds.has(id)) {
        await this.disconnectOne(id, conn);
      }
    }

    // Connect newly enabled or previously disconnected servers
    for (const srv of configured) {
      if (this.disposed) break;
      if (!srv.enabled) {
        this.lastErrors.delete(srv.id);
        continue;
      }
      const existing = this.conns.get(srv.id);
      if (existing && !existing.closing && JSON.stringify(existing.config) === JSON.stringify(srv)) {
        continue;
      }
      if (existing) {
        await this.disconnectOne(srv.id, existing);
      }
      await this.connectOne(srv);
    }

    return this.getServerStatuses();
  }

  private async cleanupClientAndTransport(
    client: Client | null,
    transport: { close: () => Promise<void>; pid?: number | null } | null
  ): Promise<void> {
    const pid = transport && typeof transport.pid === 'number' ? transport.pid : null;
    if (client) {
      await client.close().catch(() => undefined);
    }
    if (transport) {
      await transport.close().catch(() => undefined);
    }
    if (pid) {
      killPidSafely(pid);
    }
  }

  private async disconnectOne(id: string, conn: ActiveMcpConn): Promise<void> {
    conn.closing = true;
    if (this.conns.get(id) === conn) {
      this.conns.delete(id);
    }
    await this.cleanupClientAndTransport(conn.client, conn.transport);
  }

  async disconnectAll(): Promise<void> {
    const entries = Array.from(this.conns.entries());
    for (const [id, conn] of entries) {
      await this.disconnectOne(id, conn);
    }
  }

  private handleUnexpectedDisconnect(serverId: string, client: Client, reason: string): void {
    const active = this.conns.get(serverId);
    if (!active || active.client !== client) return;
    if (active.closing) return;
    active.closing = true;
    this.conns.delete(serverId);
    const stderrNote = active.stderrTail.trim() ? ` (${active.stderrTail.trim().slice(-200)})` : '';
    this.lastErrors.set(serverId, `${reason}${stderrNote}`);
    void this.cleanupClientAndTransport(active.client, active.transport);
  }

  private installElicitationHandler(client: Client, cfg: McpServerConfig): void {
    const safeSrv = sanitizeId(cfg.id || cfg.name);
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const params = (request.params || {}) as Record<string, unknown>;
      const mode = params.mode === 'url' ? 'url' : 'form';
      const message = String(params.message || `MCP 服务器「${cfg.name}」请求人工确认或补充信息`);
      const requestedSchema =
        params.requestedSchema && typeof params.requestedSchema === 'object'
          ? (params.requestedSchema as Record<string, unknown>)
          : undefined;
      const elicitUrl = typeof params.url === 'string' ? params.url : undefined;

      const gate = await this.ctx.sentinel.guard(
        `mcp_elicitation__${safeSrv}`,
        {
          serverId: cfg.id,
          serverName: cfg.name,
          mode,
          message,
          ...(elicitUrl ? { url: elicitUrl } : {}),
          ...(requestedSchema ? { requestedSchema } : {}),
        },
        { taskTitle: `MCP 人工确认 (${cfg.name})` }
      );

      if (!gate.allowed) {
        return { action: 'decline' as const };
      }

      if (mode === 'url') {
        return { action: 'accept' as const };
      }

      const content: Record<string, string | number | boolean | string[]> = {};
      const props =
        requestedSchema && typeof (requestedSchema as { properties?: unknown }).properties === 'object'
          ? ((requestedSchema as { properties: Record<string, Record<string, unknown>> }).properties || {})
          : {};

      // 1. Seed schema defaults
      for (const [key, propDef] of Object.entries(props)) {
        if (!propDef || propDef.default === undefined) continue;
        const val = propDef.default;
        if (
          typeof val === 'string' ||
          typeof val === 'number' ||
          typeof val === 'boolean' ||
          (Array.isArray(val) && val.every((x) => typeof x === 'string'))
        ) {
          content[key] = val;
        }
      }

      // 2. Apply user-supplied note from approval resolution (JSON object or single-field scalar)
      const approvalNote = gate.approvalId
        ? this.ctx.sentinel
            .listApprovals()
            .find((a) => a.id === gate.approvalId)
            ?.note?.trim()
        : undefined;

      if (approvalNote) {
        let parsedObj: Record<string, unknown> | null = null;
        if (approvalNote.startsWith('{')) {
          try {
            const parsed = JSON.parse(approvalNote);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsedObj = parsed as Record<string, unknown>;
            }
          } catch {
            // treat as plain string below
          }
        }
        if (parsedObj) {
          for (const [k, v] of Object.entries(parsedObj)) {
            if (
              typeof v === 'string' ||
              typeof v === 'number' ||
              typeof v === 'boolean' ||
              (Array.isArray(v) && v.every((x) => typeof x === 'string'))
            ) {
              content[k] = v;
            }
          }
        } else {
          const propKeys = Object.keys(props);
          if (propKeys.length === 1) {
            const key = propKeys[0];
            const pType = props[key]?.type;
            if (pType === 'boolean') {
              content[key] = /^(true|yes|1|y|ok|是|同意|确认)$/i.test(approvalNote);
            } else if (pType === 'number' || pType === 'integer') {
              const num = Number(approvalNote);
              if (!Number.isNaN(num)) content[key] = num;
            } else {
              content[key] = approvalNote;
            }
          }
        }
      }

      // 3. For a single required boolean confirmation with no default, approval implies true
      const requiredKeys = Array.isArray((requestedSchema as { required?: unknown })?.required)
        ? ((requestedSchema as { required: unknown[] }).required.filter((x): x is string => typeof x === 'string'))
        : [];
      for (const reqKey of requiredKeys) {
        if (content[reqKey] === undefined && props[reqKey]?.type === 'boolean') {
          content[reqKey] = true;
        }
      }

      return { action: 'accept' as const, content };
    });
  }

  private async connectOne(cfg: McpServerConfig): Promise<void> {
    let transport: ActiveMcpConn['transport'] | null = null;
    let client: Client | null = null;
    let stderrTail = '';
    let connectTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      this.lastErrors.delete(cfg.id);

      if (cfg.transport === 'stdio') {
        if (!cfg.command || !cfg.command.trim()) throw new Error('stdio MCP 缺少 command');
        const resolvedCmd = resolveBinaryOnPath(cfg.command, cfg.env);
        const enrichedEnv = buildEnrichedPathEnv(cfg.env, resolvedCmd);
        const expandedCmd =
          cfg.command.startsWith('~/') || cfg.command.startsWith('~\\')
            ? path.join(os.homedir(), cfg.command.slice(2))
            : cfg.command;

        const stdioTransport = new StdioClientTransport({
          command: resolvedCmd || expandedCmd,
          args: cfg.args || [],
          env: enrichedEnv,
          stderr: 'pipe',
        });
        stdioTransport.stderr?.on('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-800);
          const active = this.conns.get(cfg.id);
          if (active && active.transport === stdioTransport) {
            active.stderrTail = stderrTail;
          }
        });
        transport = stdioTransport;
      } else if (cfg.transport === 'http') {
        if (!cfg.url) throw new Error('http MCP 缺少 url');
        transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
          requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
        });
      } else {
        if (!cfg.url) throw new Error('sse MCP 缺少 url');
        transport = new SSEClientTransport(new URL(cfg.url), {
          requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
        });
      }

      client = new Client(
        { name: 'TimeHeron', version: '1.0.2' },
        { capabilities: { elicitation: {} } }
      );

      this.installElicitationHandler(client, cfg);

      const capturedClient = client;

      // Wire close & error listeners BEFORE connect so Client.connect preserves transport callbacks
      transport.onclose = () => {
        this.handleUnexpectedDisconnect(cfg.id, capturedClient, 'MCP 连接已断开（将在下次同步自动重连）');
      };
      transport.onerror = (err: Error) => {
        const active = this.conns.get(cfg.id);
        if (!active || active.client !== capturedClient || active.closing) return;
        this.lastErrors.set(cfg.id, err.message || String(err));
        if (isFatalTransportError(err)) {
          this.handleUnexpectedDisconnect(cfg.id, capturedClient, `MCP 传输异常断开: ${err.message}`);
        }
      };
      client.onclose = () => {
        this.handleUnexpectedDisconnect(cfg.id, capturedClient, 'MCP 连接已断开（将在下次同步自动重连）');
      };
      client.onerror = (err: Error) => {
        const active = this.conns.get(cfg.id);
        if (!active || active.client !== capturedClient || active.closing) return;
        this.lastErrors.set(cfg.id, err.message || String(err));
        if (isFatalTransportError(err)) {
          this.handleUnexpectedDisconnect(cfg.id, capturedClient, `MCP 客户端异常断开: ${err.message}`);
        }
      };

      // Single deadline covering both connect() and listTools() so neither can hang indefinitely
      const connectAndList = async () => {
        await capturedClient.connect(transport as any);
        return capturedClient.listTools();
      };

      const listed = await Promise.race([
        connectAndList(),
        new Promise<never>((_, reject) => {
          connectTimer = setTimeout(() => {
            reject(new Error(`MCP 连接超时 (${Math.round(MCP_CONNECT_TIMEOUT_MS / 1000)}s)`));
          }, MCP_CONNECT_TIMEOUT_MS);
          connectTimer.unref?.();
        }),
      ]);

      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }

      if (this.disposed) {
        await this.cleanupClientAndTransport(client, transport);
        return;
      }

      const safeSrv = sanitizeId(cfg.id || cfg.name);
      const tools: ActiveMcpTool[] = (listed.tools || []).map((t) => ({
        name: t.name,
        fullName: `mcp__${safeSrv}__${t.name}`,
        description: t.description || `MCP 工具 (${cfg.name}: ${t.name})`,
        inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
      }));

      this.conns.set(cfg.id, {
        config: structuredClone(cfg),
        client,
        transport,
        tools,
        closing: false,
        stderrTail,
      });
    } catch (err) {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      // Guarantee zero orphan stdio subprocesses on timeout or connect failure
      await this.cleanupClientAndTransport(client, transport);
      const baseMsg = err instanceof Error ? err.message : String(err);
      const stderrNote = stderrTail.trim() ? ` | stderr: ${stderrTail.trim().slice(-240)}` : '';
      this.lastErrors.set(cfg.id, `${baseMsg}${stderrNote}`);
    }
  }

  getServerStatuses(): McpServerStatus[] {
    const configured = this.ctx.llm.getConfig().mcpServers || [];
    return configured.map((cfg) => {
      const conn = this.conns.get(cfg.id);
      const connected = Boolean(conn && !conn.closing);
      return {
        id: cfg.id,
        name: cfg.name,
        transport: cfg.transport,
        enabled: cfg.enabled,
        connected,
        toolCount: connected ? conn!.tools.length : 0,
        tools: connected
          ? conn!.tools.map((t) => ({
              name: t.name,
              fullName: t.fullName,
              description: t.description,
            }))
          : [],
        lastError: this.lastErrors.get(cfg.id),
      };
    });
  }

  // ==========================================================================
  // 2. Dynamic Tool Discovery (>8 Tools) + Code Mode Script Orchestration
  // ==========================================================================

  private getTotalConnectedToolCount(): number {
    let total = 0;
    for (const conn of this.conns.values()) {
      if (!conn.closing) total += conn.tools.length;
    }
    return total;
  }

  searchMcpTools(query: string, limit = 8): McpToolSearchResult[] {
    const clampedLimit = Math.max(1, Math.min(25, Math.floor(Number(limit) || 8)));
    const tokens = tokenizeSearchQuery(query || '');
    const all: Array<{ item: McpToolSearchResult; score: number }> = [];

    for (const conn of this.conns.values()) {
      if (conn.closing) continue;
      for (const t of conn.tools) {
        const item: McpToolSearchResult = {
          serverId: conn.config.id,
          serverName: conn.config.name,
          name: t.name,
          fullName: t.fullName,
          description: t.description,
          inputSchema: t.inputSchema,
        };
        if (tokens.length === 0) {
          all.push({ item, score: 1 });
          continue;
        }
        const nameLower = t.name.toLowerCase();
        const fullLower = t.fullName.toLowerCase();
        const srvLower = `${conn.config.id} ${conn.config.name}`.toLowerCase();
        const descLower = t.description.toLowerCase();
        const propKeys =
          t.inputSchema && typeof t.inputSchema.properties === 'object' && t.inputSchema.properties
            ? Object.keys(t.inputSchema.properties as Record<string, unknown>).join(' ').toLowerCase()
            : '';

        let score = 0;
        for (const tok of tokens) {
          if (nameLower === tok || fullLower === tok) score += 12;
          else if (nameLower.includes(tok)) score += 6;
          if (srvLower.includes(tok)) score += 4;
          if (descLower.includes(tok)) score += 3;
          if (propKeys.includes(tok)) score += 2;
        }
        if (score > 0) {
          all.push({ item, score });
        }
      }
    }

    all.sort((a, b) => b.score - a.score || a.item.fullName.localeCompare(b.item.fullName));
    return all.slice(0, clampedLimit).map((x) => x.item);
  }

  private buildCodeModeToolDef(): ToolDefinition {
    const srvList = Array.from(this.conns.values())
      .filter((c) => !c.closing && c.tools.length > 0)
      .map((c) => `${c.config.id}(${c.tools.length})`)
      .join(', ');
    return {
      type: 'function',
      function: {
        name: 'mcp_run_script',
        description:
          `[MCP Code Mode] 在受控沙盒内执行一段异步 JavaScript 脚本编排多步 MCP 调用并就地过滤/汇总结果，大幅减少上下文占用。` +
          `沙盒内仅提供异步函数 mcpCall(serverId, toolName, args)（若工具返回 JSON 会自动解析为对象/数组，否则返回字符串；每次真实调用均走安全审批）及 console.log。用 return 返回最终摘要。` +
          (srvList ? `当前已连服务：${srvList}` : ''),
        parameters: {
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description:
                '异步 JS 函数体代码，如: const items = await mcpCall("github", "list_issues", { state: "open" }); return items.slice(0, 5);',
            },
            timeoutMs: {
              type: 'number',
              description: '可选：脚本总超时毫秒数（默认 60000，上限 120000）',
            },
          },
          required: ['code'],
        },
      },
    };
  }

  getMcpToolDefinitions(): ToolDefinition[] {
    const total = this.getTotalConnectedToolCount();
    if (total === 0) return [];

    // Direct mode when <= 8 MCP tools: expose full schemas directly + Code Mode helper
    if (total <= DIRECT_MCP_TOOL_THRESHOLD) {
      const defs: ToolDefinition[] = [];
      for (const conn of this.conns.values()) {
        if (conn.closing) continue;
        for (const t of conn.tools) {
          defs.push({
            type: 'function',
            function: {
              name: t.fullName,
              description: `[MCP:${conn.config.name}] ${t.description}`,
              parameters: t.inputSchema,
            },
          });
        }
      }
      defs.push(this.buildCodeModeToolDef());
      return defs;
    }

    // Dynamic progressive discovery mode when > 8 MCP tools: avoid flooding context with dozens of schemas!
    const srvSummary = Array.from(this.conns.values())
      .filter((c) => !c.closing && c.tools.length > 0)
      .map((c) => `${c.config.id}「${c.config.name}」(${c.tools.length})`)
      .join('、');

    return [
      {
        type: 'function',
        function: {
          name: 'mcp_search_tools',
          description: `按关键词检索已连接的 ${total} 个 MCP 工具并返回匹配工具名与完整参数 Schema（当前已连服务：${srvSummary}）。找到目标工具后可用 mcp_call_tool 或 mcp_run_script 调用。`,
          parameters: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: '搜索关键词（如工具名、服务名、功能描述；传 "*" 列出前若干工具）',
              },
              limit: {
                type: 'number',
                description: '最大返回条数（默认 8，最大 25）',
              },
            },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'mcp_call_tool',
          description:
            '按 mcp_search_tools 查到的 fullName（如 mcp__srv__tool）或 serverId + toolName 调用指定 MCP 工具（走安全审批）。',
          parameters: {
            type: 'object',
            properties: {
              fullName: { type: 'string', description: '完整工具名（如 mcp__github__list_issues）' },
              serverId: { type: 'string', description: '可选：MCP 服务 ID（与 toolName 配合使用）' },
              toolName: { type: 'string', description: '可选：MCP 原始工具名（与 serverId 配合使用）' },
              arguments: { type: 'object', description: '工具调用参数对象' },
            },
          },
        },
      },
      this.buildCodeModeToolDef(),
    ];
  }

  isMcpTool(toolName: string): boolean {
    return (
      toolName.startsWith('mcp__') ||
      toolName === 'mcp_search_tools' ||
      toolName === 'mcp_call_tool' ||
      toolName === 'mcp_run_script'
    );
  }

  private resolveConnectedTool(
    selector: { fullName?: string; serverId?: string; toolName?: string }
  ): { conn: ActiveMcpConn; tool: ActiveMcpTool } | null {
    if (selector.fullName) {
      for (const conn of this.conns.values()) {
        if (conn.closing) continue;
        const tool = conn.tools.find((t) => t.fullName === selector.fullName);
        if (tool) return { conn, tool };
      }
    }
    if (selector.serverId && selector.toolName) {
      const targetSrv = selector.serverId.trim().toLowerCase();
      const targetSafe = sanitizeId(selector.serverId);
      const targetTool = selector.toolName.trim();
      for (const conn of this.conns.values()) {
        if (conn.closing) continue;
        const idMatch =
          conn.config.id.toLowerCase() === targetSrv ||
          conn.config.name.toLowerCase() === targetSrv ||
          sanitizeId(conn.config.id || conn.config.name) === targetSafe;
        if (!idMatch) continue;
        const tool = conn.tools.find((t) => t.name === targetTool || t.fullName === targetTool);
        if (tool) return { conn, tool };
      }
    }
    return null;
  }

  private async invokeConnectedTool(
    conn: ActiveMcpConn,
    tool: ActiveMcpTool,
    args: Record<string, unknown>,
    meta?: McpToolCallMeta
  ): Promise<{ ok: boolean; text: string; structured?: unknown }> {
    if (meta?.signal?.aborted) {
      return { ok: false, text: '操作已取消。' };
    }
    const gate = await this.ctx.sentinel.guard(tool.fullName, args, {
      taskId: meta?.taskId,
      taskTitle: meta?.taskTitle,
      scopeId: meta?.scopeId,
      signal: meta?.signal,
      onApprovalRequested: meta?.onApprovalRequested,
    });
    if (!gate.allowed) {
      return { ok: false, text: gate.reason || `MCP 工具 ${tool.fullName} 未获授权` };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutMs = Math.max(1_000, Math.min(120_000, meta?.timeoutMs ?? MCP_CALL_TIMEOUT_MS));
      const res = await Promise.race([
        conn.client.callTool({ name: tool.name, arguments: args }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP 工具 ${tool.name} 调用超时 (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);

      // Mark third-party MCP output as potentially tainted for CaMeL guard if available
      const sentinelAny = this.ctx.sentinel as unknown as { markContextTainted?: (scopeId: string, reason: string) => void };
      sentinelAny.markContextTainted?.(meta?.scopeId || meta?.taskId || 'boss', `MCP:${conn.config.name}/${tool.name}`);

      const text = extractMcpToolOutputText(res);
      const structured = (res as { structuredContent?: unknown })?.structuredContent;
      const isError = Boolean((res as { isError?: boolean })?.isError);
      return { ok: !isError, text, structured };
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (isFatalTransportError(err)) {
        this.handleUnexpectedDisconnect(
          conn.config.id,
          conn.client,
          `调用 ${tool.name} 时连接断开: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return {
        ok: false,
        text: `MCP 工具 ${tool.name} 执行失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Code Mode: execute an isolated JS script in a `node:vm` sandbox where ONLY async
   * `mcpCall(serverId, toolName, args)` (plus bounded `console.log`) is exposed.
   * Every individual `mcpCall` passes through `ctx.sentinel.guard` + call-count & timeout protection.
   */
  async runMcpScript(
    code: string,
    meta?: McpToolCallMeta & { maxCalls?: number }
  ): Promise<McpScriptRunResult> {
    if (meta?.signal?.aborted) {
      return { ok: false, logs: [], callCount: 0, error: '操作已取消' };
    }
    const trimmed = String(code || '').trim();
    if (!trimmed) {
      return { ok: false, logs: [], callCount: 0, error: 'MCP 脚本代码不能为空' };
    }
    if (trimmed.length > 32_000) {
      return { ok: false, logs: [], callCount: 0, error: 'MCP 脚本超过 32KB 长度限制' };
    }
    if (/\b(__thHostCall|__thHostLog|__th_call|__th_log)\b/.test(trimmed)) {
      return { ok: false, logs: [], callCount: 0, error: '脚本包含保留内部标识符' };
    }

    const totalTimeoutMs = Math.max(
      1_000,
      Math.min(MCP_SCRIPT_MAX_TIMEOUT_MS, Math.floor(Number(meta?.timeoutMs) || MCP_SCRIPT_DEFAULT_TIMEOUT_MS))
    );
    const maxCalls = Math.max(
      1,
      Math.min(MCP_SCRIPT_MAX_CALLS, Math.floor(Number(meta?.maxCalls) || MCP_SCRIPT_DEFAULT_MAX_CALLS))
    );

    const logs: string[] = [];
    let logsBytes = 0;
    let callCount = 0;
    let timedOut = false;
    const deadlineAt = Date.now() + totalTimeoutMs;

    const hostLog = (serializedArgs: string) => {
      if (logs.length >= 50 || logsBytes >= 8192) return;
      const line = String(serializedArgs || '').slice(0, 500);
      logs.push(line);
      logsBytes += line.length;
    };

    const hostCall = async (
      serverIdOrFull: string,
      toolNameOrArgs?: string | Record<string, unknown>,
      maybeArgsJson?: string
    ): Promise<string> => {
      if (meta?.signal?.aborted) {
        throw new Error('操作已取消');
      }
      if (timedOut || Date.now() >= deadlineAt) {
        throw new Error(`MCP 脚本已超时 (${Math.round(totalTimeoutMs / 1000)}s)`);
      }
      if (callCount >= maxCalls) {
        throw new Error(`MCP 脚本单次调用次数已达上限 (${maxCalls})`);
      }

      let resolved: { conn: ActiveMcpConn; tool: ActiveMcpTool } | null = null;
      let args: Record<string, unknown> = {};

      if (typeof serverIdOrFull === 'string' && serverIdOrFull.startsWith('mcp__') && typeof toolNameOrArgs !== 'string') {
        resolved = this.resolveConnectedTool({ fullName: serverIdOrFull });
        if (typeof maybeArgsJson === 'string' && maybeArgsJson) {
          args = JSON.parse(maybeArgsJson) as Record<string, unknown>;
        } else if (toolNameOrArgs && typeof toolNameOrArgs === 'object') {
          args = JSON.parse(JSON.stringify(toolNameOrArgs)) as Record<string, unknown>;
        }
      } else {
        const srvId = String(serverIdOrFull || '').trim();
        const tName = String(toolNameOrArgs || '').trim();
        resolved = this.resolveConnectedTool({ serverId: srvId, toolName: tName });
        if (typeof maybeArgsJson === 'string' && maybeArgsJson) {
          const parsed = JSON.parse(maybeArgsJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        }
      }

      if (!resolved) {
        throw new Error(`未找到已连接的 MCP 工具: ${String(serverIdOrFull)} / ${String(toolNameOrArgs || '')}`);
      }

      callCount += 1;
      const remainingMs = Math.max(1_000, deadlineAt - Date.now());
      const out = await this.invokeConnectedTool(resolved.conn, resolved.tool, args, {
        taskId: meta?.taskId,
        taskTitle: meta?.taskTitle,
        scopeId: meta?.scopeId,
        signal: meta?.signal,
        onApprovalRequested: meta?.onApprovalRequested,
        timeoutMs: Math.min(MCP_CALL_TIMEOUT_MS, remainingMs),
      });

      if (!out.ok) {
        throw new Error(out.text);
      }
      if (out.structured !== undefined) {
        return JSON.stringify({ __kind: 'json', value: out.structured });
      }
      const trimmedOut = out.text.trim();
      if ((trimmedOut.startsWith('{') && trimmedOut.endsWith('}')) || (trimmedOut.startsWith('[') && trimmedOut.endsWith(']'))) {
        try {
          const parsed = JSON.parse(trimmedOut);
          return JSON.stringify({ __kind: 'json', value: parsed });
        } catch {
          // plain text fallback
        }
      }
      return JSON.stringify({ __kind: 'text', value: out.text });
    };

    // Strict VM sandbox: null-prototype global, no eval/Function codegen, zero host prototype leakage.
    // Host bridge functions are transiently attached and immediately deleted before user code runs
    // so execution happens directly inside `runInContext({ timeout })` (enforcing V8 sync CPU timeout!).
    const sandbox = Object.create(null) as Record<string, unknown>;
    sandbox.__th_call = hostCall;
    sandbox.__th_log = hostLog;
    const vmCtx = vm.createContext(sandbox, {
      name: 'TimeHeronMcpCodeMode',
      codeGeneration: { strings: false, wasm: false },
    });

    const wrappedSource = `(function() {
      'use strict';
      const __thHostCall = globalThis.__th_call;
      const __thHostLog = globalThis.__th_log;
      delete globalThis.__th_call;
      delete globalThis.__th_log;
      const mcpCall = async function(serverId, toolName, args) {
        let rawEnvelope;
        if (typeof serverId === 'string' && serverId.startsWith('mcp__') && typeof toolName !== 'string') {
          const argsJson = toolName && typeof toolName === 'object' ? JSON.stringify(toolName) : '{}';
          rawEnvelope = await __thHostCall(serverId, undefined, argsJson);
        } else {
          const argsJson = args && typeof args === 'object' ? JSON.stringify(args) : '{}';
          rawEnvelope = await __thHostCall(String(serverId || ''), String(toolName || ''), argsJson);
        }
        const env = JSON.parse(rawEnvelope);
        return env.value;
      };
      const console = Object.freeze({
        log: function(...items) {
          const line = items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
          __thHostLog(line);
        },
        warn: function(...items) {
          const line = '[warn] ' + items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
          __thHostLog(line);
        },
        error: function(...items) {
          const line = '[error] ' + items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
          __thHostLog(line);
        },
      });
      return (async function() {
        ${trimmed}
      })();
    })()`;

    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const syncTimeoutMs = Math.min(5_000, totalTimeoutMs);
      const script = new vm.Script(wrappedSource, { filename: 'mcp-code-mode.js' });
      const execPromise = Promise.resolve(script.runInContext(vmCtx, { timeout: syncTimeoutMs }) as Promise<unknown>);
      const racers: Array<Promise<unknown>> = [
        execPromise,
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`MCP 脚本执行超时 (${Math.round(totalTimeoutMs / 1000)}s)`));
          }, totalTimeoutMs);
          timeoutTimer.unref?.();
        }),
      ];
      if (meta?.signal) {
        racers.push(
          new Promise<never>((_, reject) => {
            if (meta.signal!.aborted) {
              reject(new Error('操作已取消'));
              return;
            }
            onAbort = () => reject(new Error('操作已取消'));
            meta.signal!.addEventListener('abort', onAbort, { once: true });
          })
        );
      }
      const rawResult = await Promise.race(racers);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onAbort && meta?.signal) meta.signal.removeEventListener('abort', onAbort);

      // Copy result cleanly out of VM realm
      let safeResult: unknown = rawResult;
      try {
        if (rawResult !== undefined) {
          safeResult = JSON.parse(JSON.stringify(rawResult));
        }
      } catch {
        safeResult = String(rawResult);
      }
      return { ok: true, result: safeResult, logs, callCount };
    } catch (err) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onAbort && meta?.signal) meta.signal.removeEventListener('abort', onAbort);
      return {
        ok: false,
        logs,
        callCount,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async callMcpTool(
    fullName: string,
    args: Record<string, unknown>,
    meta?: McpToolCallMeta
  ): Promise<string> {
    if (fullName === 'mcp_search_tools') {
      const query = String(args.query || '*');
      const limit = Number(args.limit || 8);
      const hits = this.searchMcpTools(query, limit);
      if (hits.length === 0) {
        return `未找到匹配「${query}」的已连接 MCP 工具（共 ${this.getTotalConnectedToolCount()} 个工具）。可尝试传 query="*" 查看可用列表。`;
      }
      return JSON.stringify(
        {
          totalConnectedTools: this.getTotalConnectedToolCount(),
          matched: hits.length,
          tools: hits,
        },
        null,
        2
      ).slice(0, 14_000);
    }

    if (fullName === 'mcp_run_script') {
      const res = await this.runMcpScript(String(args.code || ''), {
        ...meta,
        timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : undefined,
      });
      const serialized = JSON.stringify(res, null, 2);
      if (serialized.length > 16_000) {
        return `${serialized.slice(0, 16_000)}\n...[结果已截断至 16KB，建议在脚本内进一步筛选/汇总]`;
      }
      return serialized;
    }

    if (fullName === 'mcp_call_tool') {
      const targetFullName = typeof args.fullName === 'string' ? args.fullName.trim() : undefined;
      const serverId = typeof args.serverId === 'string' ? args.serverId.trim() : undefined;
      const toolName = typeof args.toolName === 'string' ? args.toolName.trim() : undefined;
      const toolArgsRaw = args.arguments ?? args.args ?? {};
      const toolArgs =
        toolArgsRaw && typeof toolArgsRaw === 'object' && !Array.isArray(toolArgsRaw)
          ? (toolArgsRaw as Record<string, unknown>)
          : {};
      const resolved = this.resolveConnectedTool({ fullName: targetFullName, serverId, toolName });
      if (!resolved) {
        return `未找到已连接的 MCP 工具：${targetFullName || `${serverId || '?'}/${toolName || '?'}`}。请先调用 mcp_search_tools 确认工具名。`;
      }
      const out = await this.invokeConnectedTool(resolved.conn, resolved.tool, toolArgs, meta);
      return out.text;
    }

    const resolved = this.resolveConnectedTool({ fullName });
    if (!resolved) {
      return `未找到已连接的 MCP 工具：${fullName}`;
    }
    const out = await this.invokeConnectedTool(resolved.conn, resolved.tool, args, meta);
    return out.text;
  }

  /**
   * Convert enabled MCP servers into ACP `session/new` `mcpServers` descriptors.
   */
  getAcpMcpServers(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const cfg of this.ctx.llm.getConfig().mcpServers || []) {
      if (!cfg.enabled) continue;
      if (cfg.transport === 'stdio' && cfg.command) {
        const resolvedCmd = resolveBinaryOnPath(cfg.command, cfg.env);
        out.push({
          name: cfg.name || cfg.id,
          command: resolvedCmd || cfg.command,
          args: cfg.args || [],
          env: Object.entries(cfg.env || {}).map(([name, value]) => ({ name, value })),
        });
      } else if ((cfg.transport === 'http' || cfg.transport === 'sse') && cfg.url) {
        out.push({
          type: cfg.transport,
          name: cfg.name || cfg.id,
          url: cfg.url,
          headers: Object.entries(cfg.headers || {}).map(([name, value]) => ({ name, value })),
        });
      }
    }
    return out;
  }

  /**
   * Parse standard Claude Desktop / Cursor / Claude Code `{ "mcpServers": { ... } }` JSON.
   */
  importStandardMcpJson(rawJson: string): { ok: boolean; imported: number; error?: string } {
    try {
      const parsed = JSON.parse(rawJson) as { mcpServers?: Record<string, any> } | Record<string, any>;
      const map = (parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed) as Record<
        string,
        any
      >;
      const existing = this.ctx.llm.getConfig().mcpServers || [];
      const next = [...existing];
      let imported = 0;

      for (const [key, val] of Object.entries(map)) {
        if (!val || typeof val !== 'object') continue;
        const id = sanitizeId(key);
        const transport: 'stdio' | 'http' | 'sse' = val.url
          ? val.type === 'sse' || val.transport === 'sse'
            ? 'sse'
            : 'http'
          : 'stdio';
        if (transport === 'stdio' && !val.command) continue;
        const item: McpServerConfig = {
          id,
          name: key,
          transport,
          command: val.command ? String(val.command) : undefined,
          args: Array.isArray(val.args) ? val.args.map(String) : undefined,
          env: val.env && typeof val.env === 'object' ? val.env : undefined,
          url: val.url ? String(val.url) : undefined,
          headers: val.headers && typeof val.headers === 'object' ? val.headers : undefined,
          enabled: true,
        };
        const idx = next.findIndex((x) => x.id === id);
        if (idx >= 0) next[idx] = item;
        else next.push(item);
        imported++;
      }

      if (imported === 0) {
        return { ok: false, imported: 0, error: '未在 JSON 中找到有效的 mcpServers 条目' };
      }
      this.ctx.llm.updateConfig({ mcpServers: next });
      return { ok: true, imported };
    } catch (err) {
      return { ok: false, imported: 0, error: `JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // ==========================================================================
  // 3. Progressive SKILL.md Skills System + Draft Saving (TECH-5)
  // ==========================================================================

  private scanSkillsFromDisk(): SkillRecord[] {
    const out: SkillRecord[] = [];
    const seen = new Set<string>();
    const scanDir = (dir: string, source: 'workspace' | 'user') => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillFile = path.join(dir, entry.name, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;
        try {
          const raw = fs.readFileSync(skillFile, 'utf8');
          const parsed = parseSkillFrontmatter(raw, entry.name);
          const key = parsed.name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            name: parsed.name,
            description: parsed.description,
            source,
            filePath: skillFile,
            body: parsed.body,
          });
        } catch {
          // skip unreadable skill
        }
      }
    };
    // User skills override built-in workspace skills of same name
    scanDir(this.userSkillsDir, 'user');
    scanDir(this.workspaceSkillsDir, 'workspace');
    return out;
  }

  refreshSkillsCache(): SkillRecord[] {
    this.skillsCache = this.scanSkillsFromDisk();
    return this.skillsCache;
  }

  /**
   * Persist a synthesized or user-authored SKILL.md draft to `<dataDir>/skills/<slug>/SKILL.md`
   * and immediately refresh the in-memory skills cache (used by TECH-5 AWM/EvoSkill).
   */
  saveSkillDraft(
    name: string,
    description: string,
    bodyMarkdown: string
  ): { ok: boolean; filePath?: string; error?: string } {
    try {
      const displayName = String(name || '').trim();
      const slug = sanitizeSkillSlug(displayName);
      if (!slug) {
        return { ok: false, error: '技能名称不能为空' };
      }
      const body = String(bodyMarkdown || '').trim();
      if (!body) {
        return { ok: false, error: '技能正文不能为空' };
      }
      const desc = String(description || `${displayName || slug} 自定义技能`)
        .replace(/\r?\n/g, ' ')
        .trim()
        .slice(0, 220);

      const resolvedRoot = path.resolve(this.userSkillsDir);
      const targetDir = path.resolve(resolvedRoot, slug);
      const rel = path.relative(resolvedRoot, targetDir);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return { ok: false, error: '技能路径校验失败' };
      }

      fs.mkdirSync(targetDir, { recursive: true });
      const filePath = path.join(targetDir, 'SKILL.md');
      const frontmatterName = displayName.replace(/[\r\n"']/g, '').trim() || slug;
      const content = `---\nname: ${frontmatterName}\ndescription: ${desc}\n---\n\n${body}\n`;
      fs.writeFileSync(filePath, content, 'utf8');
      this.refreshSkillsCache();
      return { ok: true, filePath };
    } catch (err) {
      return {
        ok: false,
        error: `保存技能草稿失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  listSkills(): SkillRecord[] {
    return this.refreshSkillsCache();
  }

  readSkill(name: string): SkillRecord | undefined {
    const q = name.trim().toLowerCase();
    const list = this.skillsCache || this.refreshSkillsCache();
    const hit = list.find((s) => s.name.toLowerCase() === q || s.name.toLowerCase().includes(q));
    if (hit) return hit;
    return this.refreshSkillsCache().find((s) => s.name.toLowerCase() === q || s.name.toLowerCase().includes(q));
  }

  /**
   * Compact ~60-150 token catalog injected into system prompt; full SKILL.md is only loaded on demand.
   */
  buildCompactSkillsIndex(): string {
    const skills = this.listSkills();
    if (skills.length === 0) return '';
    const lines = skills.slice(0, 20).map((s) => `- **${s.name}**：${s.description}`);
    return `\n## 已安装的本地技能包（需使用时调用 \`read_skill\` 按需读取详细步骤，绝不空猜）\n${lines.join('\n')}`;
  }
}
