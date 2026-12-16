import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { Context, Service } from '@deepseek-ai/cordis';
import { client as createAcpClient, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ExternalAgentConfig } from '../types.js';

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

function getExtendedSearchDirs(): string[] {
  const home = os.homedir();
  const dirs: string[] = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    dirs.push(
      path.join(appData, 'npm'),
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
      '/usr/local/bin',
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.opencode', 'bin'),
      path.join(home, '.claude', 'local'),
      path.join(home, 'Library', 'pnpm')
    );
    // Also scan ~/.local/opt/node-*/bin and ~/.nvm/versions/node/*/bin
    for (const parent of [path.join(home, '.local', 'opt'), path.join(home, '.nvm', 'versions', 'node')]) {
      try {
        if (fs.existsSync(parent)) {
          for (const entry of fs.readdirSync(parent).sort().reverse()) {
            const binDir = path.join(parent, entry, 'bin');
            if (fs.existsSync(binDir)) dirs.push(binDir);
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return dirs;
}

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

function isExecutableFile(p: string): boolean {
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

function buildEnrichedEnv(resolvedPath?: string): NodeJS.ProcessEnv {
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = (process.env.PATH || '').split(sep).filter(Boolean);
  const extras = [
    ...(resolvedPath ? [path.dirname(resolvedPath)] : []),
    ...getExtendedSearchDirs(),
  ];
  const merged = Array.from(new Set([...extras, ...existing]));
  return { ...process.env, PATH: merged.join(sep) };
}

function resolveBinaryOnPath(cmd: string): string | undefined {
  if (!cmd) return undefined;
  if (cmd.includes('/') || cmd.includes('\\')) {
    const expanded = cmd.startsWith('~/') || cmd.startsWith('~\\') ? path.join(os.homedir(), cmd.slice(2)) : cmd;
    return isExecutableFile(expanded) ? expanded : undefined;
  }

  // 1. Check current PATH + extended user binary directories
  const env = buildEnrichedEnv();
  try {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(locator, [cmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    })
      .split(/\r?\n/)[0]
      ?.trim();
    if (out && isExecutableFile(out)) return out;
  } catch {
    // fallback to direct directory probe below
  }

  // 2. Direct probe in extended dirs (covers Windows .cmd/.exe & macOS/Linux)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of getExtendedSearchDirs()) {
    for (const ext of suffixes) {
      const candidate = path.join(dir, `${cmd}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  // 3. Known desktop-app bundled CLIs (e.g. ChatGPT.app bundled official codex CLI!)
  const bundledFn = KNOWN_BUNDLED_CANDIDATES[cmd.toLowerCase()];
  if (bundledFn) {
    for (const candidate of bundledFn()) {
      if (candidate && isExecutableFile(candidate)) return candidate;
    }
  }

  return undefined;
}

function expandHome(p?: string): string {
  if (!p || !p.trim()) return process.cwd();
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

/**
 * ExternalAgentsService
 *
 * Orchestrates other local AI agents installed on the user's computer via:
 * 1. Official Agent Client Protocol (ACP, `@agentclientprotocol/sdk` JSON-RPC over stdio)
 *    - Automatically launches the target agent subprocess, handshakes `initialize`,
 *      creates `session/new`, dispatches `session/prompt`, streams `session/update`,
 *      and routes `session/request_permission` through TimeHeron's 3-tier SentinelGate!
 * 2. Native Headless CLI fallback (`claude -p`, `codex exec`, etc.) when no ACP adapter is installed.
 */
export class ExternalAgentsService extends Service {
  static inject = ['llm', 'sentinel', 'mcpSkills'];

  constructor(ctx: Context) {
    super(ctx, 'externalAgents');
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
      (a) => a.installed && a.enabled && (a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q) || a.command.toLowerCase() === q)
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

    const workDir = expandHome(opts.cwd || agent.cwd);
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

    const child = spawn(agent.resolvedPath || agent.command, agent.args || [], {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildEnrichedEnv(agent.resolvedPath),
      shell: process.platform === 'win32',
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
          const p = params as any;
          const options = (p?.options || []) as Array<{ optionId: string; kind?: string; name?: string }>;
          const toolTitle = p?.toolCall?.title || '外部 Agent 请求执行敏感操作';
          const permMode = this.ctx.llm.getConfig().permissionMode || 'balanced';

          const pickAllow = () =>
            options.find((o) => o.kind === 'allow_once')?.optionId ||
            options.find((o) => o.kind === 'allow_always')?.optionId ||
            options[0]?.optionId;
          const pickReject = () =>
            options.find((o) => o.kind === 'reject_once')?.optionId ||
            options.find((o) => o.kind === 'reject_always')?.optionId;

          if (permMode === 'autonomous') {
            const optId = pickAllow();
            if (optId) return { outcome: { outcome: 'selected', optionId: optId } } as any;
            return { outcome: { outcome: 'cancelled' } } as any;
          }

          // Route permission request through TimeHeron's SentinelGate approval drawer!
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
          const target = expandHome(p.path);
          const text = fs.readFileSync(target, 'utf8');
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
          const target = expandHome(p.path);
          const gate = await this.ctx.sentinel.guard(
            'fs_write_user',
            { path: target, agent: agent.name },
            { taskId: opts.taskId, taskTitle: opts.taskTitle || `指挥 ${agent.name}` }
          );
          if (!gate.allowed) {
            throw new Error(gate.reason || '用户拒绝写入文件');
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, p.content, 'utf8');
          return {};
        });

      const promptResp = await acpClient.connectWith(stream, async (agentCtx) => {
        await agentCtx.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
          clientInfo: { name: 'TimeHeron', version: '1.0.0' },
        });

        opts.onProgress?.(`${agent.name} ACP 握手成功，创建工作会话…`);
        const session = await agentCtx.request('session/new', {
          cwd: workDir,
          mcpServers: this.ctx.mcpSkills.getAcpMcpServers(),
        }) as { sessionId: string };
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
   * Native Headless CLI execution fallback (e.g. `claude -p`, `codex exec`).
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
    const args = (agent.args || []).map((a) => (a === '{{prompt}}' ? opts.prompt : a));
    if (!agent.args?.includes('{{prompt}}')) args.push(opts.prompt);

    opts.onProgress?.(`正在唤起本机 ${agent.name} 执行…`);

    return new Promise((resolve) => {
      const child = spawn(agent.resolvedPath || agent.command, args, {
        cwd: workDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildEnrichedEnv(agent.resolvedPath),
        shell: process.platform === 'win32',
      });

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
