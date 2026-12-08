import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { McpServerConfig, ToolDefinition } from '../types.js';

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

export interface SkillRecord {
  name: string;
  description: string;
  source: 'workspace' | 'user';
  filePath: string;
  body: string;
}

interface ActiveMcpConn {
  config: McpServerConfig;
  client: Client;
  transport: { close: () => Promise<void> };
  tools: Array<{
    name: string;
    fullName: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
}

function sanitizeId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'mcp';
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

/**
 * McpSkillsService
 *
 * 1. Official MCP (Model Context Protocol) Client supporting stdio, Streamable HTTP, and SSE servers.
 *    Exposes discovered MCP tools seamlessly to Boss, Worker, and ACP sessions.
 * 2. Progressive SKILL.md Loader compatible with Claude Code / Codex / Antigravity skill packs.
 *    Only injects a compact 1-line catalog into context; loads full SKILL.md on demand via `read_skill`.
 */
export class McpSkillsService extends Service {
  static inject = ['llm', 'sentinel'];

  private conns = new Map<string, ActiveMcpConn>();
  private lastErrors = new Map<string, string>();
  private userSkillsDir: string;
  private workspaceSkillsDir: string;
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
  // 1. MCP Client Lifecycle & Tool Execution
  // ==========================================================================

  async syncServers(): Promise<McpServerStatus[]> {
    if (this.disposed) return [];
    const configured = this.ctx.llm.getConfig().mcpServers || [];
    const wantedIds = new Set(configured.filter((s) => s.enabled).map((s) => s.id));

    // Close removed or disabled servers
    for (const [id, conn] of this.conns.entries()) {
      if (!wantedIds.has(id)) {
        await this.disconnectOne(id, conn);
      }
    }

    // Connect newly enabled servers (skip already connected with identical config)
    for (const srv of configured) {
      if (!srv.enabled) continue;
      const existing = this.conns.get(srv.id);
      if (existing && JSON.stringify(existing.config) === JSON.stringify(srv)) {
        continue;
      }
      if (existing) {
        await this.disconnectOne(srv.id, existing);
      }
      await this.connectOne(srv);
    }

    return this.getServerStatuses();
  }

  private async disconnectOne(id: string, conn: ActiveMcpConn): Promise<void> {
    this.conns.delete(id);
    try {
      await conn.client.close();
    } catch {
      // ignore
    }
    try {
      await conn.transport.close();
    } catch {
      // ignore
    }
  }

  async disconnectAll(): Promise<void> {
    const entries = Array.from(this.conns.entries());
    for (const [id, conn] of entries) {
      await this.disconnectOne(id, conn);
    }
  }

  private async connectOne(cfg: McpServerConfig): Promise<void> {
    try {
      this.lastErrors.delete(cfg.id);
      let transport: any;
      if (cfg.transport === 'stdio') {
        if (!cfg.command) throw new Error('stdio MCP 缺少 command');
        const cleanEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === 'string') cleanEnv[k] = v;
        }
        if (cfg.env) Object.assign(cleanEnv, cfg.env);
        transport = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args || [],
          env: cleanEnv,
          stderr: 'pipe',
        });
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

      const client = new Client({ name: 'TimeHeron', version: '1.0.0' }, { capabilities: {} });
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('MCP 连接超时 (15s)')), 15_000)),
      ]);

      const listed = await client.listTools();
      const safeSrv = sanitizeId(cfg.id || cfg.name);
      const tools = (listed.tools || []).map((t) => ({
        name: t.name,
        fullName: `mcp__${safeSrv}__${t.name}`,
        description: t.description || `MCP 工具 (${cfg.name}: ${t.name})`,
        inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
      }));

      this.conns.set(cfg.id, { config: structuredClone(cfg), client, transport, tools });
    } catch (err) {
      this.lastErrors.set(cfg.id, err instanceof Error ? err.message : String(err));
    }
  }

  getServerStatuses(): McpServerStatus[] {
    const configured = this.ctx.llm.getConfig().mcpServers || [];
    return configured.map((cfg) => {
      const conn = this.conns.get(cfg.id);
      return {
        id: cfg.id,
        name: cfg.name,
        transport: cfg.transport,
        enabled: cfg.enabled,
        connected: Boolean(conn),
        toolCount: conn?.tools.length || 0,
        tools: (conn?.tools || []).map((t) => ({
          name: t.name,
          fullName: t.fullName,
          description: t.description,
        })),
        lastError: this.lastErrors.get(cfg.id),
      };
    });
  }

  getMcpToolDefinitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const conn of this.conns.values()) {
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
    return defs;
  }

  isMcpTool(toolName: string): boolean {
    return toolName.startsWith('mcp__');
  }

  async callMcpTool(
    fullName: string,
    args: Record<string, unknown>,
    meta?: { taskId?: string; taskTitle?: string }
  ): Promise<string> {
    for (const conn of this.conns.values()) {
      const tool = conn.tools.find((t) => t.fullName === fullName);
      if (!tool) continue;

      const gate = await this.ctx.sentinel.guard(fullName, args, meta);
      if (!gate.allowed) {
        return gate.reason || `MCP 工具 ${fullName} 未获授权`;
      }

      try {
        const res = await conn.client.callTool({ name: tool.name, arguments: args });
        const content = (res as { content?: Array<{ type: string; text?: string }> }).content;
        if (Array.isArray(content)) {
          const text = content
            .map((c) => (c.type === 'text' ? c.text || '' : JSON.stringify(c)))
            .filter(Boolean)
            .join('\n');
          return text || JSON.stringify(res);
        }
        return JSON.stringify(res);
      } catch (err) {
        return `MCP 工具 ${tool.name} 执行失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return `未找到已连接的 MCP 工具：${fullName}`;
  }

  /**
   * Convert enabled MCP servers into ACP `session/new` `mcpServers` descriptors.
   */
  getAcpMcpServers(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const cfg of this.ctx.llm.getConfig().mcpServers || []) {
      if (!cfg.enabled) continue;
      if (cfg.transport === 'stdio' && cfg.command) {
        out.push({
          name: cfg.name || cfg.id,
          command: cfg.command,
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
  // 2. Progressive SKILL.md Skills System (Zero Context Bloat)
  // ==========================================================================

  listSkills(): SkillRecord[] {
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

  readSkill(name: string): SkillRecord | undefined {
    const q = name.trim().toLowerCase();
    return this.listSkills().find((s) => s.name.toLowerCase() === q || s.name.toLowerCase().includes(q));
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
