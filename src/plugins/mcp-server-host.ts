import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Context, Service } from '@deepseek-ai/cordis';
import type { VolumeName } from '../types.js';
import { VOLUME_NAMES } from './aoci-memory.js';
import { isPathInsideDir, resolvePhysicalPath } from './sentinel-gate.js';
import { expandUserHomePath } from '../utils/platform.js';
import {
  computeFeishuWebhookSign,
  sendFeishuAppMessage,
  sendQqOfficialMessage,
  sendWeComAppMessage,
} from '../utils/official-bots.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    mcpServerHost: McpServerHostService;
  }
}

export interface McpServerHostConfig {
  defaultPort?: number;
}

export interface McpClientConfigInfo {
  enabled: boolean;
  url: string;
  token: string;
  mcpJson: string;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_UPSERTS_PER_5MIN = 12;
const MAX_NOTIFIES_PER_MIN = 5;
const DUPLICATE_NOTIFY_COOLDOWN_MS = 5_000;

const SUPPORTED_DOC_EXTS = new Set([
  '.md',
  '.txt',
  '.csv',
  '.json',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.ts',
  '.tsx',
  '.js',
  '.py',
  '.yaml',
  '.yml',
]);

function generateHighEntropyToken(): string {
  return `th_mcp_${crypto.randomBytes(24).toString('hex')}`;
}

function timingSafeTokenEquals(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const h1 = crypto.createHash('sha256').update(provided).digest();
  const h2 = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return true; // allow synthetic unit-test IncomingMessage without socket
  const clean = addr.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1' || clean === 'localhost';
}

function isLoopbackRequest(req: IncomingMessage): boolean {
  const headers = req.headers || {};
  if (headers['x-forwarded-for'] || headers['cf-connecting-ip'] || headers['x-real-ip']) {
    return false;
  }
  const remoteAddr = req.socket?.remoteAddress;
  if (remoteAddr && !isLoopbackAddress(remoteAddr)) {
    return false;
  }
  const hostHeader = typeof headers.host === 'string' ? headers.host : '';
  if (hostHeader) {
    // Handle IPv6 bracket notation [::1]:3800 and IPv4 127.0.0.1:3800
    const hostOnly = hostHeader.startsWith('[')
      ? hostHeader.slice(1, hostHeader.indexOf(']') > 0 ? hostHeader.indexOf(']') : undefined)
      : hostHeader.split(':')[0];
    if (hostOnly && !isLoopbackAddress(hostOnly)) {
      return false;
    }
  }
  return true;
}

async function readRawRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        fail(new Error('Request body too large'));
        req.destroy?.();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(body);
}

const HOST_MCP_TOOLS = [
  {
    name: 'memory_search',
    description:
      '只读检索 TimeHeron 本地四层 AOCI 个人记忆库（人脉、项目、偏好/禁忌、文件资产、经历），返回精准匹配记忆片段。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或问题' },
        volume: {
          type: 'string',
          enum: VOLUME_NAMES,
          description: '可选：限定记忆分卷 (people / projects / preferences / assets / episodes)',
        },
        maxTokens: { type: 'number', description: '可选：最大返回 token 预算（默认 1400）' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'memory_read_volume',
    description:
      '只读读取 TimeHeron 个人记忆的指定分卷、动态用户小传 (sketch)、总目录 (root) 或近期对话回忆录 (recap)。',
    inputSchema: {
      type: 'object',
      properties: {
        volume: {
          type: 'string',
          enum: ['root', 'sketch', 'recap', ...VOLUME_NAMES],
          description: '要读取的目标分卷，默认 root',
        },
        query: { type: 'string', description: '可选：分卷内关键词过滤' },
        offset: { type: 'number', description: '可选：分页偏移量，默认 0' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'memory_upsert',
    description:
      '向 TimeHeron 本地个人记忆库写入或更新一条长期偏好、项目进展或个人事实（经 SentinelGate 审计/确认与频率限制保护）。',
    inputSchema: {
      type: 'object',
      properties: {
        volume: {
          type: 'string',
          enum: VOLUME_NAMES,
          description: '目标分卷：people / projects / preferences / assets / episodes',
        },
        subject: { type: 'string', description: '主体名称（如：编码风格、项目代号、联系人姓名）' },
        fact: { type: 'string', description: '要沉淀的高密度事实或偏好结论' },
        action: { type: 'string', enum: ['add', 'replace'], description: '新增或替换旧事实，默认 add' },
        scope: { type: 'string', description: '可选作用域（如 general / coding / diet / project_x）' },
        relation: { type: 'string', description: '可选关联对象' },
        constraint: { type: 'string', description: '可选禁忌或红线约束' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: '可选联想别名关键词列表',
        },
        sourceAgent: { type: 'string', description: '可选：来源外部客户端名称（如 claude-code / cursor / codex）' },
      },
      required: ['volume', 'subject', 'fact'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'doc_search_linked',
    description:
      '只读检索已授权知识文件夹。指定 path 时可检索授权目录或 TimeHeron 成品目录中的单个文档。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查找的问题或关键词' },
        path: { type: 'string', description: '可选：指定单个本地文档路径；省略则跨已托管知识文件夹检索' },
        maxTokens: { type: 'number', description: '可选：最大返回 token 预算（默认 6500）' },
        maxHits: { type: 'number', description: '可选：单文件最大核心命中块数（默认 5）' },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'notify_phone',
    description:
      '向主人已绑定的手机消息通道（个人微信 ClawBot / 企业微信 / Telegram / QQ / 飞书）推送任务完成或重要提醒通知（带频率限制）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要推送给主人的通知正文（最多 2000 字）' },
        title: { type: 'string', description: '可选：简短标题（如“构建完成”“PR 审查结束”）' },
        channel: {
          type: 'string',
          enum: ['all', 'wechat', 'telegram', 'qq', 'feishu'],
          description: '目标通道，默认 all（推送到所有已开启通道）',
        },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
] as const;

/**
 * McpServerHostService (FEAT-2)
 *
 * Exposes TimeHeron's local personal memory, cross-document search, and phone notification
 * capabilities as a standard Streamable HTTP / JSON-RPC 2.0 MCP Server mounted on loopback `POST /mcp`,
 * so Cursor, Claude Code, Codex, and other local agents can share the user's personal memory & mobile alerts.
 */
export class McpServerHostService extends Service {
  static inject = ['llm', 'memory', 'docs', 'sentinel'];

  private port: number;
  private upsertTimestamps: number[] = [];
  private notifyTimestamps: number[] = [];
  private lastNotifyDigest = '';
  private lastNotifyAt = 0;

  constructor(ctx: Context, public pluginConfig: McpServerHostConfig = {}) {
    super(ctx, 'mcpServerHost');
    this.port = pluginConfig.defaultPort || Number(process.env.TIMEHERON_PORT || process.env.MUSE_PORT || 3800);
    this.ensureTokenPersisted();
  }

  private ensureTokenPersisted(): string {
    const cfg = this.ctx.llm.getConfig();
    const existing = cfg.mcpServer?.token?.trim();
    if (existing && existing.length >= 24) {
      return existing;
    }
    const token = generateHighEntropyToken();
    this.ctx.llm.updateConfig({
      mcpServer: {
        enabled: cfg.mcpServer?.enabled ?? true,
        token,
      },
    });
    return token;
  }

  setPort(port: number): void {
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      this.port = port;
    }
  }

  isEnabled(): boolean {
    const cfg = this.ctx.llm.getConfig().mcpServer;
    return cfg?.enabled !== false;
  }

  getToken(): string {
    return this.ensureTokenPersisted();
  }

  rotateToken(): string {
    const cfg = this.ctx.llm.getConfig();
    const token = generateHighEntropyToken();
    this.ctx.llm.updateConfig({
      mcpServer: {
        enabled: cfg.mcpServer?.enabled ?? true,
        token,
      },
    });
    return token;
  }

  getClientConfig(port?: number): McpClientConfigInfo {
    const resolvedPort = port && Number.isInteger(port) && port > 0 ? port : this.port;
    const token = this.getToken();
    const enabled = this.isEnabled();
    const url = `http://127.0.0.1:${resolvedPort}/mcp`;
    const mcpJson = JSON.stringify(
      {
        mcpServers: {
          timeheron: {
            type: 'http',
            url,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2
    );
    return { enabled, url, token, mcpJson };
  }

  // ==========================================================================
  // Streamable HTTP / JSON-RPC 2.0 Handler (`POST /mcp`)
  // ==========================================================================

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void> {
    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Forbidden: TimeHeron local MCP server accepts loopback requests only' },
      });
      return;
    }

    const method = (req.method || 'POST').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (!this.isEnabled()) {
      sendJson(res, 403, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'TimeHeron local MCP server is disabled in settings' },
      });
      return;
    }

    // Mandatory Bearer Token verification (constant-time comparison)
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const providedToken = bearerMatch?.[1]?.trim() || '';
    const expectedToken = this.getToken();

    if (!timingSafeTokenEquals(providedToken, expectedToken)) {
      sendJson(
        res,
        401,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: missing or invalid Bearer token' },
        },
        { 'WWW-Authenticate': 'Bearer realm="TimeHeron MCP"' }
      );
      return;
    }

    if (method === 'DELETE') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === 'GET') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      res.end('Method Not Allowed');
      return;
    }

    if (method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      res.end('Method Not Allowed');
      return;
    }

    // Parse JSON body (accepts pre-parsed Express `body`, `(req as any).body`, or raw stream)
    let parsedBody: unknown = body !== undefined ? body : (req as IncomingMessage & { body?: unknown }).body;
    if (parsedBody === undefined) {
      try {
        const raw = await readRawRequestBody(req);
        parsedBody = raw.trim() ? JSON.parse(raw) : null;
      } catch (err) {
        const isTooLarge = err instanceof Error && err.message.includes('too large');
        sendJson(res, isTooLarge ? 413 : 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: isTooLarge ? 'Payload too large' : `Parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
        return;
      }
    } else if (typeof parsedBody === 'string') {
      try {
        parsedBody = JSON.parse(parsedBody);
      } catch (err) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
        return;
      }
    }

    // Support both single JSON-RPC request and batch arrays
    if (Array.isArray(parsedBody)) {
      if (parsedBody.length === 0) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      let sessionIdHeader: string | undefined;
      for (const item of parsedBody) {
        const out = await this.handleSingleJsonRpc(item);
        if (out.sessionId) sessionIdHeader = out.sessionId;
        if (out.response) responses.push(out.response);
      }
      if (responses.length === 0) {
        res.statusCode = 202;
        res.end();
        return;
      }
      sendJson(res, 200, responses, sessionIdHeader ? { 'Mcp-Session-Id': sessionIdHeader } : undefined);
      return;
    }

    const out = await this.handleSingleJsonRpc(parsedBody);
    if (!out.response) {
      res.statusCode = 202;
      if (out.sessionId) res.setHeader('Mcp-Session-Id', out.sessionId);
      res.end();
      return;
    }
    sendJson(res, 200, out.response, out.sessionId ? { 'Mcp-Session-Id': out.sessionId } : undefined);
  }

  private async handleSingleJsonRpc(
    raw: unknown
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        response: {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        },
      };
    }

    const msg = raw as JsonRpcRequest;
    const isNotification = msg.id === undefined;
    const id = msg.id === undefined ? null : (msg.id as string | number | null);

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        response: {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0" and method must be a string' },
        },
      };
    }

    const method = msg.method;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return { response: null };
    }

    if (method === 'initialize') {
      const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      const sessionId = `th_sess_${crypto.randomBytes(8).toString('hex')}`;
      return {
        sessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'timeheron-personal-mcp',
              version: '1.0.2',
            },
            instructions:
              'TimeHeron（时间鹤）本地个人记忆、托管文档检索与手机通知 MCP 服务。优先使用只读工具检索记忆或文档；写入个人记忆需经主人确认。',
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        response: isNotification ? null : { jsonrpc: '2.0', id, result: {} },
      };
    }

    if (method === 'tools/list') {
      return {
        response: isNotification ? null : { jsonrpc: '2.0', id, result: { tools: HOST_MCP_TOOLS } },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tools/call requires tool "name"' },
          },
        };
      }
      const result = await this.executeHostTool(toolName, args);
      return {
        response: isNotification ? null : { jsonrpc: '2.0', id, result },
      };
    }

    if (isNotification) {
      return { response: null };
    }

    return {
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  // ==========================================================================
  // 5 High-Value Local Personal MCP Tools
  // ==========================================================================

  private async executeHostTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    try {
      switch (name) {
        case 'memory_search':
          return await this.toolMemorySearch(args);
        case 'memory_read_volume':
          return this.toolMemoryReadVolume(args);
        case 'memory_upsert':
          return await this.toolMemoryUpsert(args);
        case 'doc_search_linked':
          return await this.toolDocSearchLinked(args);
        case 'notify_phone':
          return await this.toolNotifyPhone(args);
        default:
          return {
            isError: true,
            content: [{ type: 'text', text: `未知工具：${name}` }],
          };
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `工具 ${name} 执行异常：${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  }

  private async toolMemorySearch(args: Record<string, unknown>) {
    const query = String(args.query || '').trim();
    if (!query) {
      return { isError: true, content: [{ type: 'text' as const, text: 'query 不能为空' }] };
    }
    const maxTokens = Math.max(300, Math.min(4000, Number(args.maxTokens) || 1400));
    const vol = typeof args.volume === 'string' && VOLUME_NAMES.includes(args.volume as VolumeName)
      ? (args.volume as VolumeName)
      : undefined;

    if (vol) {
      const paged = this.ctx.memory.queryFactsPaginated({ volume: vol, query, maxTokens });
      return {
        content: [
          {
            type: 'text' as const,
            text: paged.text || `在分卷 ${vol} 中未检索到与「${query}」相关的记忆。`,
          },
        ],
      };
    }

    const recalled = this.ctx.memory.autoRecallForTurn(query, undefined, maxTokens);
    const l2Hits = this.ctx.memory
      .searchVolumes(query)
      .filter((h) => h.layer === 'L2')
      .slice(0, 5);

    const parts: string[] = [];
    if (recalled.markdown) {
      parts.push(recalled.markdown);
    }
    if (l2Hits.length > 0) {
      parts.push(
        `### L2 详情与交接单命中\n` + l2Hits.map((h) => `- [${h.source}] ${h.line}`).join('\n')
      );
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: parts.join('\n\n') || `未在个人记忆库中找到与「${query}」直接相关的记录。`,
        },
      ],
    };
  }

  private toolMemoryReadVolume(args: Record<string, unknown>) {
    const vol = String(args.volume || 'root').trim();
    if (vol === 'sketch') {
      const living = this.ctx.memory.getLivingUserContext();
      const text = [
        '## 动态用户小传',
        living.sketch,
        '',
        '## 记忆实体总目录',
        living.entityDirectory || '（暂无）',
      ].join('\n');
      return { content: [{ type: 'text' as const, text }] };
    }
    if (vol === 'root') {
      return { content: [{ type: 'text' as const, text: this.ctx.memory.readRoot().slice(0, 8000) || '（总目录为空）' }] };
    }
    if (vol === 'recap') {
      return { content: [{ type: 'text' as const, text: this.ctx.memory.readRecap().slice(0, 8000) || '（暂无近期回忆录）' }] };
    }
    if (VOLUME_NAMES.includes(vol as VolumeName)) {
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const offset = Number(args.offset || 0);
      if (query || offset > 0) {
        const paged = this.ctx.memory.queryFactsPaginated({
          volume: vol as VolumeName,
          query,
          offset,
          maxTokens: 2000,
        });
        const footer = paged.nextOffset !== undefined ? `\n（共 ${paged.totalMatched} 条，下一页 offset=${paged.nextOffset}）` : '';
        return { content: [{ type: 'text' as const, text: `${paged.text}${footer}` }] };
      }
      const raw = this.ctx.memory.readVolume(vol as VolumeName);
      const bounded = raw.length > 10_000 ? `${raw.slice(0, 10_000)}\n...[内容过长已截断，可传 query 或 offset 分页]` : raw;
      return { content: [{ type: 'text' as const, text: bounded || `（分卷 ${vol} 暂无记录）` }] };
    }
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `未知分卷：${vol}（可选：root, sketch, recap, ${VOLUME_NAMES.join(', ')}）` }],
    };
  }

  private async toolMemoryUpsert(args: Record<string, unknown>) {
    const volume = String(args.volume || '').trim() as VolumeName;
    const subject = String(args.subject || '').trim().slice(0, 120);
    const fact = String(args.fact || '').trim().slice(0, 1000);
    const action = args.action === 'replace' ? 'replace' : 'add';
    const scope = String(args.scope || 'general').trim().slice(0, 60) || 'general';
    const relation = String(args.relation || '').trim().slice(0, 160);
    const constraintText = String(args.constraint || '').trim().slice(0, 240);
    const aliases = Array.isArray(args.aliases)
      ? args.aliases.map((a) => String(a).trim()).filter(Boolean).slice(0, 10)
      : [];
    const sourceAgent = String(args.sourceAgent || 'external-mcp').trim().slice(0, 48);

    if (!VOLUME_NAMES.includes(volume)) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `无效分卷 volume：${volume}（必须是 ${VOLUME_NAMES.join(' / ')}）` }],
      };
    }
    if (!subject || !fact) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: 'subject 与 fact 均不能为空' }],
      };
    }

    // Rate limit: prevent runaway external agents from flooding personal memory
    const now = Date.now();
    this.upsertTimestamps = this.upsertTimestamps.filter((ts) => now - ts < 5 * 60_000);
    if (this.upsertTimestamps.length >= MAX_UPSERTS_PER_5MIN) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `写入频率超限：5 分钟内最多允许写入 ${MAX_UPSERTS_PER_5MIN} 条个人记忆，请稍后再试。`,
          },
        ],
      };
    }

    const gate = await this.ctx.sentinel.guard(
      'mcp_memory_upsert',
      { volume, action, subject, scope, fact, constraint: constraintText, sourceAgent },
      { taskTitle: `外部 MCP (${sourceAgent}) 写入个人记忆` }
    );
    if (!gate.allowed) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: gate.reason || '用户拒绝外部 MCP 写入个人记忆' }],
      };
    }

    this.upsertTimestamps.push(now);
    const stored = this.ctx.memory.upsertMemoryFact({
      volume,
      action,
      subject,
      scope,
      aliases,
      relation,
      factText: fact,
      constraintText,
      refCoord: `mcp:${sourceAgent}`,
    });
    this.ctx.memory.commitChanges(`mcp(${sourceAgent}): ${action} [${volume}] ${subject}`);

    return {
      content: [
        {
          type: 'text' as const,
          text: `✅ 已写入 TimeHeron 个人记忆 [${volume}]「${stored.subject}」(scope=${stored.scope}, id=${stored.id})`,
        },
      ],
    };
  }

  private authorizedDocumentFolders(): string[] {
    return (this.ctx.llm.getConfig().proactive?.authorizedFolders || [])
      .filter((folder) => folder.trim())
      .map(expandUserHomePath);
  }

  private collectManagedDocumentCandidates(query: string, folders: string[]): string[] {
    const candidates = new Set<string>();
    const authorized = (file: string) => folders.some((root) => isPathInsideDir(root, file));

    // 1. Files previously indexed in AOCI assets volume matching query
    const assetMatches = this.ctx.memory.queryFactsPaginated({
      volume: 'assets',
      query,
      maxTokens: 1200,
    });
    for (const m of assetMatches.text.matchAll(/ref:\s*file:([^\]]+)/g)) {
      const fp = m[1]?.trim();
      if (!fp) continue;
      const file = expandUserHomePath(fp);
      if (authorized(file) && fs.existsSync(file)) candidates.add(file);
    }

    // 2. Scan authorizedFolders (bounded, skip inaccessible dirs & build folders)
    const ignored = new Set(['node_modules', '.git', 'dist', 'build', '.DS_Store', '.next', '.venv']);
    const maxScan = 160;
    const walked: Array<{ filePath: string; score: number }> = [];
    const qLower = query.toLowerCase();
    const qTokens = qLower.split(/\s+/).filter((w) => w.length >= 2);

    const walk = (dir: string, depth: number) => {
      if (depth > 4 || walked.length >= maxScan) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // skip EACCES/EPERM safely
      }
      for (const ent of entries) {
        if (walked.length >= maxScan) break;
        if (ignored.has(ent.name) || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!SUPPORTED_DOC_EXTS.has(ext) || !authorized(full)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size === 0 || st.size > 20 * 1024 * 1024) continue;
          } catch {
            continue;
          }
          const lowerName = ent.name.toLowerCase();
          let score = 1;
          for (const tok of qTokens) {
            if (lowerName.includes(tok)) score += 5;
          }
          walked.push({ filePath: full, score });
        }
      }
    };

    for (const folder of folders) {
      walk(folder, 0);
    }

    walked.sort((a, b) => b.score - a.score);
    for (const item of walked.slice(0, 12)) {
      candidates.add(item.filePath);
    }

    return Array.from(candidates);
  }

  private async toolDocSearchLinked(args: Record<string, unknown>) {
    const query = String(args.query || '').trim();
    if (!query) {
      return { isError: true, content: [{ type: 'text' as const, text: 'query 不能为空' }] };
    }
    const maxTokens = Math.max(1500, Math.min(16000, Number(args.maxTokens) || 6500));
    const maxHits = Math.max(2, Math.min(8, Number(args.maxHits) || 5));
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const authorizedFolders = this.authorizedDocumentFolders();

    if (rawPath) {
      const resolved = resolvePhysicalPath(expandUserHomePath(rawPath));
      const artifacts = path.join(this.ctx.docs.config.dataDir, 'artifacts');
      if (![...authorizedFolders, artifacts].some((root) => isPathInsideDir(root, resolved))) {
        return { isError: true, content: [{ type: 'text' as const, text: '文件不在已授权的知识文件夹或成品目录内。' }] };
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return { isError: true, content: [{ type: 'text' as const, text: `文件不存在或不可读：${resolved}` }] };
      }
      const res = await this.ctx.docs.searchLinked(resolved, query, { maxTokens, maxHits });
      return { content: [{ type: 'text' as const, text: res.markdown }] };
    }

    // Cross-document search across currently authorized local folders only
    const kbRes = this.ctx.docs.searchKnowledgeBase(query, {
      allowedFolders: authorizedFolders,
      maxTokens,
      maxHits,
    });
    if (kbRes && kbRes.totalHits > 0 && kbRes.markdown) {
      return { content: [{ type: 'text' as const, text: kbRes.markdown }] };
    }

    const candidates = this.collectManagedDocumentCandidates(query, authorizedFolders);
    if (candidates.length === 0) {
      return {
        content: [
          {
            type: 'text' as const,
            text: '已授权的知识文件夹中没有可检索的文档。',
          },
        ],
      };
    }

    const perFileBudget = Math.max(2500, Math.floor(maxTokens / Math.min(3, candidates.length)));
    const sections: string[] = [];
    for (const filePath of candidates.slice(0, 6)) {
      try {
        const resolved = resolvePhysicalPath(filePath);
        if (!this.authorizedDocumentFolders().some((root) => isPathInsideDir(root, resolved))) continue;
        const res = await this.ctx.docs.searchLinked(resolved, query, {
          maxTokens: perFileBudget,
          maxHits: Math.min(4, maxHits),
        });
        if (res.seedChunkIds.length > 0) {
          sections.push(res.markdown);
          if (sections.length >= 3) break;
        }
      } catch {
        // skip unreadable candidate
      }
    }

    if (sections.length === 0) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `已在 ${Math.min(6, candidates.length)} 份托管文档中检索，未找到与「${query}」匹配的片段。`,
          },
        ],
      };
    }

    return {
      content: [{ type: 'text' as const, text: sections.join('\n\n===\n\n').slice(0, 18_000) }],
    };
  }

  private async toolNotifyPhone(args: Record<string, unknown>) {
    const rawText = String(args.text || '').trim();
    if (!rawText) {
      return { isError: true, content: [{ type: 'text' as const, text: '通知正文 text 不能为空' }] };
    }
    const title = typeof args.title === 'string' ? args.title.trim().slice(0, 80) : '';
    const channel = typeof args.channel === 'string' && ['all', 'wechat', 'telegram', 'qq', 'feishu'].includes(args.channel)
      ? args.channel
      : 'all';
    const body = rawText.slice(0, 2000);
    const formatted = title ? `🔔 【${title}】\n${body}` : `🔔 ${body}`;

    // Rate limiting + duplicate burst protection
    const now = Date.now();
    this.notifyTimestamps = this.notifyTimestamps.filter((ts) => now - ts < 60_000);
    if (this.notifyTimestamps.length >= MAX_NOTIFIES_PER_MIN) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `手机通知触发频率限制（每分钟最多 ${MAX_NOTIFIES_PER_MIN} 条），请稍后再发。`,
          },
        ],
      };
    }
    const digest = crypto.createHash('sha1').update(`${channel}:${formatted}`).digest('hex');
    if (digest === this.lastNotifyDigest && now - this.lastNotifyAt < DUPLICATE_NOTIFY_COOLDOWN_MS) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: '相同通知内容刚刚已推送过（5 秒内自动去重拦截）。' }],
      };
    }

    this.notifyTimestamps.push(now);
    this.lastNotifyDigest = digest;
    this.lastNotifyAt = now;

    // Prefer unified notification dispatcher via ctx.tools (which routes WeChat ClawBot through ctx.bridges).
    // Use `ctx.get(...)` so Cordis v4 never throws `cannot get property without inject` for optional/later services.
    const toolsSvc = this.ctx.get('tools') as
      | { sendRemoteNotification?: (ch: string, text: string) => Promise<Record<string, string>> }
      | undefined;

    let delivery: Record<string, string>;
    if (typeof toolsSvc?.sendRemoteNotification === 'function') {
      delivery = await toolsSvc.sendRemoteNotification(channel, formatted);
    } else {
      delivery = await this.dispatchDirectToBridges(channel, formatted);
    }

    const keys = Object.keys(delivery);
    if (keys.length === 0) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: '当前尚未启用任何手机通知通道（微信 / Telegram / QQ / 飞书），请先在 TimeHeron 远控设置中绑定至少一个通道。',
          },
        ],
      };
    }

    const sentAny = Object.values(delivery).some((v) => v === 'sent');
    return {
      isError: !sentAny,
      content: [
        {
          type: 'text' as const,
          text: `${sentAny ? '✅ 手机通知已推送' : '⚠️ 手机通知推送失败'}：${JSON.stringify(delivery)}`,
        },
      ],
    };
  }

  private async dispatchDirectToBridges(channel: string, text: string): Promise<Record<string, string>> {
    const cfg = this.ctx.llm.getConfig().remote;
    const out: Record<string, string> = {};
    const bridgesSvc = this.ctx.get('bridges') as
      | { sendWechatClawbotText?: (msg: string) => Promise<{ ok: boolean; detail?: string }> }
      | undefined;

    if ((channel === 'all' || channel === 'wechat') && cfg.wechat?.enabled) {
      try {
        if (cfg.wechat.mode === 'clawbot') {
          const r = await bridgesSvc?.sendWechatClawbotText?.(text);
          out.wechat = r?.ok ? 'sent' : r?.detail || 'clawbot_not_connected';
        } else if (cfg.wechat.mode === 'wecom_app' && cfg.wechat.corpId && cfg.wechat.corpSecret && cfg.wechat.agentId) {
          const r = await sendWeComAppMessage({
            corpId: cfg.wechat.corpId,
            corpSecret: cfg.wechat.corpSecret,
            agentId: cfg.wechat.agentId,
            toUser: cfg.wechat.defaultToUser || '@all',
            content: text,
          });
          out.wechat = r.ok ? 'sent' : `error_${r.errcode ?? r.status}`;
        } else if (cfg.wechat.webhookUrl) {
          const payload =
            cfg.wechat.mode === 'wecom_webhook'
              ? { msgtype: 'text', text: { content: text } }
              : { source: 'timeheron', mode: cfg.wechat.mode, text, token: cfg.wechat.token || undefined };
          const r = await fetch(cfg.wechat.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(12_000),
          });
          out.wechat = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.wechat = e instanceof Error ? e.message : String(e);
      }
    }

    if ((channel === 'all' || channel === 'telegram') && cfg.telegram?.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
      try {
        const r = await fetch(`https://api.telegram.org/bot${cfg.telegram.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: cfg.telegram.chatId, text }),
          signal: AbortSignal.timeout(12_000),
        });
        out.telegram = r.ok ? 'sent' : `error_${r.status}`;
      } catch (e) {
        out.telegram = e instanceof Error ? e.message : String(e);
      }
    }

    if ((channel === 'all' || channel === 'feishu') && cfg.feishu?.enabled) {
      try {
        if (cfg.feishu.mode === 'app' && cfg.feishu.appId && cfg.feishu.appSecret && cfg.feishu.defaultReceiveId) {
          const r = await sendFeishuAppMessage(
            cfg.feishu.appId,
            cfg.feishu.appSecret,
            cfg.feishu.defaultReceiveId,
            cfg.feishu.defaultReceiveIdType || 'open_id',
            text
          );
          out.feishu = r.ok ? 'sent' : `error_${r.status}`;
        } else if (cfg.feishu.webhookUrl) {
          const payload: Record<string, unknown> = { msg_type: 'text', content: { text } };
          if (cfg.feishu.signSecret) {
            const timestamp = String(Math.floor(Date.now() / 1000));
            payload.timestamp = timestamp;
            payload.sign = computeFeishuWebhookSign(timestamp, cfg.feishu.signSecret);
          }
          const r = await fetch(cfg.feishu.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(12_000),
          });
          out.feishu = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.feishu = e instanceof Error ? e.message : String(e);
      }
    }

    if ((channel === 'all' || channel === 'qq') && cfg.qq?.enabled) {
      try {
        if (cfg.qq.mode === 'official' && cfg.qq.appId && cfg.qq.clientSecret && cfg.qq.defaultOpenid) {
          const r = await sendQqOfficialMessage({
            appId: cfg.qq.appId,
            clientSecret: cfg.qq.clientSecret,
            sandbox: cfg.qq.sandbox,
            targetType: cfg.qq.targetType === 'group' ? 'group' : 'c2c',
            openid: cfg.qq.defaultOpenid,
            content: text,
          });
          out.qq = r.ok ? 'sent' : `error_${r.status}`;
        } else if (cfg.qq.mode === 'onebot' && cfg.qq.onebotApiUrl && cfg.qq.targetId) {
          const apiBase = cfg.qq.onebotApiUrl.replace(/\/+$/, '');
          const isGroup = cfg.qq.targetType === 'group';
          const endpoint = isGroup ? `${apiBase}/send_group_msg` : `${apiBase}/send_private_msg`;
          const payload = isGroup
            ? { group_id: Number(cfg.qq.targetId) || cfg.qq.targetId, message: text }
            : { user_id: Number(cfg.qq.targetId) || cfg.qq.targetId, message: text };
          const token = cfg.qq.onebotAccessToken || cfg.qq.accessToken;
          const r = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(12_000),
          });
          out.qq = r.ok ? 'sent' : `error_${r.status}`;
        }
      } catch (e) {
        out.qq = e instanceof Error ? e.message : String(e);
      }
    }

    return out;
  }
}
