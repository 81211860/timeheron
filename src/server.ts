import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { bootMuseKernel } from './kernel.js';
import type { ThinkingLevel, VolumeName } from './types.js';
import { VOLUME_NAMES } from './plugins/aoci-memory.js';
import { validateCronExpr } from './plugins/scheduler.js';
import {
  computeWeComSignature,
  decryptFeishuEvent,
  decryptWeComMessage,
  extractXmlTag,
  replyFeishuMessage,
  sendQqOfficialMessage,
  sendWeComAppMessage,
  signQqWebhookChallenge,
  verifyQqWebhookSignature,
} from './utils/official-bots.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PUBLIC_WEBHOOK_API_PATHS = new Set([
  '/remote/inbound',
  '/remote/qq/webhook',
  '/remote/wechat/webhook',
  '/remote/feishu/events',
  '/remote/telegram/webhook',
]);

function extractHostname(rawHost?: string): string {
  if (!rawHost) return '';
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  }
  return trimmed.split(':')[0];
}

function isLoopbackIp(addr?: string): boolean {
  if (!addr) return false;
  const clean = addr.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

/**
 * P0-1: Real loopback remote verification.
 * Requires actual TCP socket remoteAddress to be loopback AND zero proxy forwarding headers.
 * Never trusts a spoofable Host header to grant loopback privilege; additionally rejects
 * non-loopback Host headers to defend against DNS rebinding and raw TCP reverse tunnels.
 */
export function isRealLoopbackRemote(req: Pick<express.Request, 'headers' | 'socket'>): boolean {
  if (
    req.headers['x-forwarded-for'] ||
    req.headers['cf-connecting-ip'] ||
    req.headers['x-real-ip'] ||
    req.headers['x-forwarded-host'] ||
    req.headers['forwarded']
  ) {
    return false;
  }
  const remoteAddr = req.socket?.remoteAddress;
  if (!isLoopbackIp(remoteAddr)) {
    return false;
  }
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : '';
  if (hostHeader) {
    const hostname = extractHostname(hostHeader);
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1') {
      return false;
    }
  }
  return true;
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  webDistDir?: string;
}

export interface RunningTimeHeronServer {
  url: string;
  port: number;
  host: string;
  dataDir: string;
  stop: () => Promise<void>;
}

export async function startTimeHeronServer(opts?: StartServerOptions): Promise<RunningTimeHeronServer> {
  const HOST = opts?.host || process.env.TIMEHERON_HOST || process.env.MUSE_HOST || '127.0.0.1';
  const requestedPort =
    opts?.port !== undefined
      ? opts.port
      : Number(process.env.TIMEHERON_PORT || process.env.MUSE_PORT || 3800);
  const kernel = await bootMuseKernel(
    opts?.dataDir || process.env.TIMEHERON_DATA_DIR || process.env.MUSE_DATA_DIR || path.join(ROOT_DIR, 'data')
  );
  const { ctx, dataDir } = kernel;
  let PORT = requestedPort;

  const app = express();

  // P0-1: Strict CORS allowlist (localhost / 127.0.0.1 / same-origin / configured publicBaseUrl only)
  const isAllowedCorsOrigin = (origin: string, req: express.Request): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '[::1]' || hostLower === '::1') {
      return true;
    }
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (reqHost && parsed.host.toLowerCase() === reqHost) {
      return true;
    }
    const publicBase = (ctx.llm.getConfig().remote.publicBaseUrl || '').trim();
    if (publicBase) {
      try {
        const pubUrl = new URL(publicBase);
        if (parsed.origin.toLowerCase() === pubUrl.origin.toLowerCase()) {
          return true;
        }
      } catch {
        // ignore invalid publicBaseUrl
      }
    }
    return false;
  };

  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (!origin) {
      return next();
    }
    if (!isAllowedCorsOrigin(origin, req)) {
      res.status(403).json({ error: '跨域来源未授权 (CORS Forbidden)' });
      return;
    }
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-TimeHeron-Pin, X-TimeHeron-Token, X-Muse-Token, Mcp-Session-Id'
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  // Support WeCom official XML callbacks (text/xml & application/xml)
  app.use(express.text({ type: ['text/xml', 'application/xml'], limit: '2mb' }));

  // P2-19: Safe Cookie parser (never throws 500 on malformed % escape sequences)
  const parseCookies = (cookieHeader?: string): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const key = part.slice(0, idx).trim();
        const rawVal = part.slice(idx + 1).trim();
        if (!key) continue;
        try {
          out[key] = decodeURIComponent(rawVal);
        } catch {
          out[key] = rawVal;
        }
      }
    }
    return out;
  };

  const isPinAuthorized = (req: express.Request): boolean => {
    const pin = (ctx.llm.getConfig().remote.webAccessPin || '').trim();
    if (!pin) return true;
    if (isRealLoopbackRemote(req)) return true;
    const cookies = parseCookies(req.headers.cookie);
    const headerPin = String(req.headers['x-timeheron-pin'] || '');
    const queryPin = typeof req.query.pin === 'string' ? req.query.pin : '';
    return cookies.th_pin === pin || headerPin === pin || queryPin === pin;
  };

  // FEAT-2: Local Personal Memory & Phone Notification MCP Server (`POST /mcp`)
  // Strictly restricted to real loopback requests (403 on public/proxied requests) and exempt from PIN
  // (authenticates via high-entropy Bearer Token inside McpServerHostService).
  app.all('/mcp', async (req, res) => {
    if (!isRealLoopbackRemote(req)) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Forbidden: TimeHeron local MCP server accepts loopback requests only' },
      });
      return;
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const hasParsedBody =
      req.body !== undefined &&
      !(
        typeof req.body === 'object' &&
        req.body !== null &&
        !Array.isArray(req.body) &&
        Object.keys(req.body).length === 0 &&
        !contentType.includes('json')
      );
    await ctx.mcpServerHost.handleHttpRequest(req, res, hasParsedBody ? req.body : undefined);
  });

  app.get('/api/auth/status', (req, res) => {
    const pin = (ctx.llm.getConfig().remote.webAccessPin || '').trim();
    const locked = Boolean(pin) && !isPinAuthorized(req);
    res.json({ locked, remoteProtected: Boolean(pin), isLocal: isRealLoopbackRemote(req) });
  });

  app.post('/api/auth/unlock', (req, res) => {
    const pin = (ctx.llm.getConfig().remote.webAccessPin || '').trim();
    const provided = String(req.body?.pin || '').trim();
    if (!pin || provided === pin) {
      res.setHeader('Set-Cookie', `th_pin=${encodeURIComponent(pin)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      res.json({ ok: true });
      return;
    }
    res.status(401).json({ ok: false, error: '访问口令不正确' });
  });

  // P0-1: Narrow PIN exemption strictly to /health, /auth/*, and external third-party webhook callbacks.
  // Management endpoints (/api/remote/bridges/status, /api/remote/test-push, /api/remote/wechat/clawbot/*)
  // are ALWAYS protected by PIN!
  app.use('/api', (req, res, next) => {
    const cleanPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    if (
      cleanPath === '/health' ||
      cleanPath.startsWith('/auth/') ||
      PUBLIC_WEBHOOK_API_PATHS.has(cleanPath)
    ) {
      return next();
    }
    if (!isPinAuthorized(req)) {
      res.status(401).json({ error: '远程网页访问已开启口令保护，请先解锁', code: 'PIN_REQUIRED' });
      return;
    }
    next();
  });

  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const upload = multer({ dest: uploadsDir, limits: { fileSize: 20 * 1024 * 1024 } });
  const voiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

  // P0-6 & P2-19: Track all active SSE responses + keepAlive timers, guard per-client writes
  interface SseClientEntry {
    res: express.Response;
    keepAlive: ReturnType<typeof setInterval>;
  }
  const sseClients = new Map<express.Response, SseClientEntry>();
  const removeSseClient = (res: express.Response) => {
    const entry = sseClients.get(res);
    if (!entry) return;
    clearInterval(entry.keepAlive);
    sseClients.delete(res);
  };

  const broadcast = (event: { type: string; data: unknown }) => {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
    for (const [res] of [...sseClients.entries()]) {
      if (res.writableEnded || res.destroyed) {
        removeSseClient(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        removeSseClient(res);
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  };

  // Track Boss generation state across web, remote, scheduler, and watcher triggers -> emit `boss:state`
  const generatingSessions = new Set<string>();
  const setSessionGenerating = (sessionId: string, generating: boolean, runId?: string) => {
    const sid = (sessionId || 'boss').trim() || 'boss';
    const had = generatingSessions.has(sid);
    if (generating) {
      generatingSessions.add(sid);
    } else {
      generatingSessions.delete(sid);
    }
    if (had !== generating) {
      broadcast({
        type: 'boss:state',
        data: {
          sessionId: sid,
          isGenerating: generating,
          generating,
          ...(runId ? { runId } : {}),
        },
      });
    }
  };

  ctx.orchestrator.subscribe((ev) => {
    const data = (ev.data || {}) as Record<string, unknown>;
    const sid = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : 'boss';
    const runId = typeof data.runId === 'string' ? data.runId : undefined;
    if (
      (ev.type === 'boss:turn' && data.role === 'user' && Boolean(runId)) ||
      ev.type === 'boss:token' ||
      ev.type === 'boss:reasoning' ||
      ev.type === 'boss:pill' ||
      ev.type === 'boss:regenerated'
    ) {
      setSessionGenerating(sid, true, runId);
    } else if (ev.type === 'boss:done') {
      setSessionGenerating(sid, false, runId);
    }
    broadcast(ev);
  });
  ctx.sentinel.subscribe(broadcast);
  ctx.memory.subscribe(broadcast);
  ctx.tools.subscribe(broadcast);
  ctx.ideas.subscribe(broadcast);
  ctx.scheduler.subscribe(broadcast);
  ctx.watchers.subscribe(broadcast);
  ctx.creator.subscribe((plugins) => broadcast({ type: 'plugins:updated', data: plugins }));

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    try {
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    } catch {
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        removeSseClient(res);
        return;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        removeSseClient(res);
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }, 20000);
    keepAlive.unref?.();
    sseClients.set(res, { res, keepAlive });
    req.on('close', () => {
      removeSseClient(res);
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString(), port: PORT });
  });

  // UX-3: System data directories
  app.get('/api/system/paths', (_req, res) => {
    res.json({
      ok: true,
      dataDir,
      skillsDir: path.join(dataDir, 'skills'),
      pluginsDir: ctx.creator.getPluginsDir(),
      memoryDir: path.join(dataDir, 'memory'),
    });
  });

  // UX-1: Multi-Session Management
  app.get('/api/sessions', (_req, res) => {
    res.json({ ok: true, sessions: ctx.sessions.listSessions() });
  });

  app.post('/api/sessions', (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const session = ctx.sessions.createSession(title);
    broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
    res.json({ ok: true, session });
  });

  app.patch('/api/sessions/:id', (req, res) => {
    const title = String(req.body?.title || '').trim();
    if (!title) {
      res.status(400).json({ ok: false, error: '会话标题不能为空' });
      return;
    }
    const ok = ctx.sessions.renameSession(req.params.id, title);
    if (!ok) {
      res.status(404).json({ ok: false, error: '会话不存在' });
      return;
    }
    broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
    res.json({ ok: true });
  });

  app.delete('/api/sessions/:id', (req, res) => {
    const ok = ctx.sessions.deleteSession(req.params.id);
    if (!ok) {
      res.status(404).json({ ok: false, error: '会话不存在' });
      return;
    }
    broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
    res.json({ ok: true });
  });

  // Boss Chat, History, Search, Export & Regenerate (UX-1)
  app.get('/api/chat/history', (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : 'boss';
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200;
    const turns = ctx.sessions.getRecentTurns(sessionId, limit);
    const isGenerating = generatingSessions.has(sessionId);
    res.json({ ok: true, turns, isGenerating, sessionId });
  });

  app.get('/api/chat/search', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : undefined;
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    const turns = q ? ctx.sessions.searchTurns(q, sessionId, limit) : [];
    res.json({ ok: true, turns });
  });

  app.get('/api/chat/export', (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : 'boss';
    const md = ctx.sessions.exportSessionMarkdown(sessionId);
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `timeheron-chat-${safeId}-${new Date().toISOString().slice(0, 10)}.md`;
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(md);
  });

  app.post('/api/chat', async (req, res) => {
    const message = String(req.body?.message || '').trim();
    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim()
        : 'boss';
    const rawImages = Array.isArray(req.body?.images) ? req.body.images : [];
    const uploadsRoot = path.resolve(uploadsDir);
    const safeImages = rawImages
      .slice(0, 4)
      .map((item: any) => {
        const name = String(item?.name || 'image.png').slice(0, 120);
        const mimeType = String(item?.mimeType || 'image/png');
        const url = String(item?.url || '');
        const rawPath = String(item?.filePath || '');
        // Security: only allow files strictly inside uploadsDir
        const resolved = rawPath ? path.resolve(rawPath) : '';
        if (!resolved || (!resolved.startsWith(uploadsRoot + path.sep) && resolved !== uploadsRoot)) {
          return null;
        }
        if (!fs.existsSync(resolved)) return null;
        if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType)) return null;
        return { name, mimeType, url, filePath: resolved, size: Number(item?.size || 0) || undefined };
      })
      .filter((x: any): x is NonNullable<typeof x> => Boolean(x));

    const rawFiles = Array.isArray(req.body?.files) ? req.body.files : [];
    const safeFiles = rawFiles
      .slice(0, 6)
      .map((item: any) => {
        const name = String(item?.name || 'file').slice(0, 180);
        const mimeType = item?.mimeType ? String(item.mimeType).slice(0, 120) : undefined;
        const rawPath = String(item?.filePath || '');
        // Security: only allow files strictly inside uploadsDir
        const resolved = rawPath ? path.resolve(rawPath) : '';
        if (!resolved || (!resolved.startsWith(uploadsRoot + path.sep) && resolved !== uploadsRoot)) {
          return null;
        }
        if (!fs.existsSync(resolved)) return null;
        try {
          if (!fs.statSync(resolved).isFile()) return null;
        } catch {
          return null;
        }
        return { name, ...(mimeType ? { mimeType } : {}), filePath: resolved, size: Number(item?.size || 0) || undefined };
      })
      .filter((x: any): x is NonNullable<typeof x> => Boolean(x));

    if (!message && safeImages.length === 0 && safeFiles.length === 0) {
      res.status(400).json({ error: '消息或附件不能同时为空' });
      return;
    }
    const rawThinking = req.body?.thinkingLevel;
    const validThinking: ThinkingLevel[] = ['auto', 'off', 'low', 'medium', 'high'];
    const thinkingLevel = validThinking.includes(rawThinking) ? (rawThinking as ThinkingLevel) : undefined;
    try {
      const out = await ctx.orchestrator.handleUserMessage(message, {
        source: 'web',
        sessionId,
        thinkingLevel,
        images: safeImages.length > 0 ? safeImages : undefined,
        files: safeFiles.length > 0 ? safeFiles : undefined,
      });
      broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionGenerating(sessionId, false);
    }
  });

  app.post('/api/chat/regenerate', async (req, res) => {
    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim()
        : 'boss';
    const turnId = String(req.body?.turnId || '').trim();
    if (!turnId) {
      res.status(400).json({ ok: false, error: 'turnId 不能为空' });
      return;
    }
    const rawThinking = req.body?.thinkingLevel;
    const validThinking: ThinkingLevel[] = ['auto', 'off', 'low', 'medium', 'high'];
    const thinkingLevel = validThinking.includes(rawThinking) ? (rawThinking as ThinkingLevel) : undefined;
    const editedMessage = typeof req.body?.editedMessage === 'string' ? req.body.editedMessage.trim() : '';

    try {
      if (editedMessage) {
        const allTurns = ctx.sessions.readAll(sessionId);
        const idx = allTurns.findIndex((t) => t.turnId === turnId);
        if (idx === -1) {
          res.status(404).json({ ok: false, error: `未在会话「${sessionId}」中找到消息 ${turnId}` });
          return;
        }
        let anchorTurn = allTurns[idx];
        if (anchorTurn.role !== 'user') {
          for (let i = idx - 1; i >= 0; i--) {
            if (allTurns[i].role === 'user') {
              anchorTurn = allTurns[i];
              break;
            }
          }
        }
        ctx.sessions.truncateFromTurn(sessionId, anchorTurn.turnId);
        broadcast({
          type: 'boss:regenerated',
          data: { sessionId, fromTurnId: anchorTurn.turnId, userTurnId: anchorTurn.turnId },
        });
        const out = await ctx.orchestrator.handleUserMessage(editedMessage, {
          source: 'web',
          sessionId,
          thinkingLevel,
          images: anchorTurn.images,
        });
        broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
        res.json({ ok: true, ...out });
        return;
      }

      const out = await ctx.orchestrator.regenerateFromTurn(sessionId, turnId, { thinkingLevel });
      broadcast({ type: 'sessions:updated', data: ctx.sessions.listSessions() });
      res.json({ ok: true, ...out });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes('未在会话') ? 404 : 500).json({ ok: false, error: msg });
    } finally {
      setSessionGenerating(sessionId, false);
    }
  });

  app.post('/api/chat/stop', (req, res) => {
    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim()
        : undefined;
    const stopped = ctx.orchestrator.abortBossStream(sessionId);
    res.json({ ok: true, stopped });
  });

  // FEAT-5: Voice Speech-to-Text fallback endpoint
  app.post('/api/voice/transcribe', voiceUpload.single('file'), async (req, res) => {
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      res.status(400).json({ ok: false, error: '未收到音频文件' });
      return;
    }
    const origName = req.file.originalname
      ? Buffer.from(req.file.originalname, 'latin1').toString('utf8')
      : 'recording.webm';
    const mimeType = req.file.mimetype || 'audio/webm';
    const out = await ctx.llm.transcribeAudio(req.file.buffer, origName, mimeType);
    if (!out.ok) {
      res.status(400).json({ ok: false, error: out.error || '语音转文字失败' });
      return;
    }
    res.json({ ok: true, text: out.text || '' });
  });

  app.post('/api/upload', upload.single('file'), (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: '未收到文件' });
      return;
    }
    const safeOrig = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const storedName = `${Date.now()}_${path.basename(safeOrig).replace(/[\\/]/g, '_')}`;
    const dest = path.join(uploadsDir, storedName);
    fs.renameSync(req.file.path, dest);
    const ext = path.extname(safeOrig).toLowerCase();
    const inferredMime =
      ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : req.file.mimetype || 'application/octet-stream';
    const mimeType = req.file.mimetype && req.file.mimetype.startsWith('image/') ? req.file.mimetype : inferredMime;
    const isImage = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mimeType);
    res.json({
      ok: true,
      path: dest,
      name: safeOrig,
      size: req.file.size,
      mimeType,
      isImage,
      url: `/api/uploads/${encodeURIComponent(storedName)}`,
    });
  });

  app.get('/api/uploads/:filename', (req, res) => {
    const safeName = path.basename(req.params.filename);
    if (safeName.startsWith('.')) {
      res.status(404).send('Not found');
      return;
    }
    const target = path.resolve(uploadsDir, safeName);
    if (!target.startsWith(path.resolve(uploadsDir) + path.sep) || !fs.existsSync(target)) {
      res.status(404).send('Not found');
      return;
    }
    res.sendFile(target, { dotfiles: 'allow' });
  });

  // Tasks & Handovers
  app.get('/api/tasks', (_req, res) => {
    res.json({ tasks: ctx.orchestrator.listTasks() });
  });

  app.post('/api/tasks', (req, res) => {
    const title = String(req.body?.title || '后台任务');
    const goal = String(req.body?.goal || '');
    if (!goal.trim()) {
      res.status(400).json({ error: '任务目标不能为空' });
      return;
    }
    const task = ctx.orchestrator.spawnTask({
      title,
      goal,
      maxSteps: req.body?.maxSteps ? Number(req.body.maxSteps) : undefined,
      source: 'web',
    });
    res.json({ task });
  });

  app.post('/api/tasks/:id/cancel', (req, res) => {
    const ok = ctx.orchestrator.cancelTask(req.params.id);
    res.json({ ok });
  });

  app.post('/api/tasks/:id/steer', (req, res) => {
    const instruction = String(req.body?.instruction || '').trim();
    if (!instruction) {
      res.status(400).json({ ok: false, error: '纠偏指示不能为空' });
      return;
    }
    const out = ctx.orchestrator.steerTask(req.params.id, instruction);
    res.status(out.ok ? 200 : 400).json(out);
  });

  // UX-2 & FEAT-7: Task retry + File Safety Net (Snapshots & Rollback)
  app.post('/api/tasks/:id/retry', async (req, res) => {
    const task = await ctx.orchestrator.retryTask(req.params.id);
    if (!task) {
      res.status(404).json({ ok: false, error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task });
  });

  app.get('/api/tasks/:id/snapshots', (req, res) => {
    const snapshots = ctx.sentinel.listTaskSnapshots(req.params.id);
    res.json({ ok: true, snapshots });
  });

  app.post('/api/tasks/:id/rollback', (req, res) => {
    const out = ctx.sentinel.rollbackTaskSnapshots(req.params.id);
    res.json({ ok: out.ok, restored: out.restored, errors: out.errors });
  });

  // Artifacts
  app.get('/api/artifacts', (req, res) => {
    const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : undefined;
    res.json({ artifacts: ctx.tools.listArtifacts(taskId) });
  });

  app.get('/api/artifacts/:id', (req, res) => {
    const data = ctx.tools.getArtifact(req.params.id);
    if (!data) {
      res.status(404).json({ error: '构件不存在' });
      return;
    }
    res.json(data);
  });

  app.get('/api/artifacts/:id/raw', (req, res) => {
    const data = ctx.tools.getArtifact(req.params.id);
    if (!data) {
      res.status(404).send('Not found');
      return;
    }
    res.sendFile(data.record.filePath, { dotfiles: 'allow' });
  });

  // Sentinel Approvals & Audit
  app.get('/api/approvals', (_req, res) => {
    res.json({
      approvals: ctx.sentinel.listApprovals(),
      audit: ctx.sentinel.listAudit(50),
    });
  });

  app.post('/api/approvals/:id/approve', (req, res) => {
    const item = ctx.sentinel.resolveApproval(req.params.id, true, req.body?.note);
    if (!item) {
      res.status(404).json({ error: '审批请求不存在或已处理' });
      return;
    }
    res.json({ approval: item });
  });

  app.post('/api/approvals/:id/reject', (req, res) => {
    const item = ctx.sentinel.resolveApproval(req.params.id, false, req.body?.note);
    if (!item) {
      res.status(404).json({ error: '审批请求不存在或已处理' });
      return;
    }
    res.json({ approval: item });
  });

  // 4-Layer AOCI Memory Studio
  app.get('/api/memory', (_req, res) => {
    res.json(ctx.memory.getAllLayersSnapshot());
  });

  // UX-3, UX-5, TECH-7: Structured Memory Facts CRUD, Sleep Consolidation & Full Backup Export
  app.get('/api/memory/facts', (req, res) => {
    const rawVol = typeof req.query.volume === 'string' ? req.query.volume.trim() : '';
    let volume: VolumeName | undefined;
    if (rawVol && rawVol !== 'all') {
      if (!VOLUME_NAMES.includes(rawVol as VolumeName)) {
        res.status(400).json({ ok: false, error: '未知分卷' });
        return;
      }
      volume = rawVol as VolumeName;
    }
    const rawSup = String(req.query.includeSuperseded || '').trim().toLowerCase();
    const includeSuperseded = rawSup === '1' || rawSup === 'true';
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : undefined;
    const facts = ctx.memory.listFactItems(volume, includeSuperseded, q);
    res.json({ ok: true, facts });
  });

  app.patch('/api/memory/facts/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: '无效的记忆条目 ID' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (body.subject !== undefined) patch.subject = String(body.subject);
    if (body.scope !== undefined) patch.scope = String(body.scope);
    if (body.relation !== undefined) patch.relation = String(body.relation);
    if (body.fact !== undefined) patch.fact = String(body.fact);
    if (body.constraintText !== undefined) patch.constraintText = String(body.constraintText);
    if (body.validFrom !== undefined) patch.validFrom = body.validFrom === null ? '' : String(body.validFrom);
    if (body.validTo !== undefined) patch.validTo = body.validTo === null ? '' : String(body.validTo);
    if (body.importance !== undefined) patch.importance = Number(body.importance);
    if (Array.isArray(body.linkedFactIds)) {
      patch.linkedFactIds = body.linkedFactIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
    }
    const fact = ctx.memory.updateFactItem(id, patch);
    if (!fact) {
      res.status(404).json({ ok: false, error: '未找到记忆条目' });
      return;
    }
    broadcast({ type: 'memory:updated', data: { action: 'updated', id, fact } });
    res.json({ ok: true, fact });
  });

  app.delete('/api/memory/facts/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ ok: false, error: '无效的记忆条目 ID' });
      return;
    }
    const deleted = ctx.memory.deleteFactItem(id);
    if (!deleted) {
      res.status(404).json({ ok: false, error: '未找到记忆条目' });
      return;
    }
    broadcast({ type: 'memory:updated', data: { action: 'deleted', id } });
    res.json({ ok: true });
  });

  app.post('/api/memory/consolidate', async (_req, res) => {
    const out = await ctx.memory.runSleepConsolidation();
    broadcast({ type: 'memory:updated', data: { action: 'consolidated', ...out } });
    res.json({ ok: true, ...out });
  });

  app.get('/api/memory/export', (_req, res) => {
    const bundle = ctx.memory.exportAllMemoryBundle();
    const filename = `timeheron-memory-backup-${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(bundle, null, 2));
  });

  app.get('/api/memory/volume/:name', (req, res) => {
    const name = req.params.name as VolumeName;
    if (!VOLUME_NAMES.includes(name)) {
      res.status(400).json({ error: '未知分卷' });
      return;
    }
    res.json({ name, content: ctx.memory.readVolume(name) });
  });

  app.get('/api/memory/detail/:name', (req, res) => {
    const content = ctx.memory.readDetail(req.params.name);
    if (content === null) {
      res.status(404).json({ error: '未找到详单' });
      return;
    }
    res.json({ name: req.params.name, content });
  });

  app.get('/api/memory/ref', (req, res) => {
    const ref = String(req.query.ref || '');
    res.json(ctx.sessions.lookupRef(ref, 3));
  });

  app.post('/api/memory/librarian/flush', async (_req, res) => {
    const out = await ctx.memory.flushLibrarian();
    res.json(out);
  });

  app.get('/api/docs/indexed', (_req, res) => {
    const folders = ctx.llm.getConfig().proactive?.authorizedFolders || [];
    res.json({ ok: true, ...ctx.docs.getKnowledgeBaseSummary(folders) });
  });

  const pruneUnauthorizedDocuments = (folders: string[]) => {
    try {
      ctx.docs.pruneOutsideFolders(folders);
    } finally {
      ctx.memory.pruneUnauthorizedAssetFacts(folders);
    }
  };

  app.post('/api/memory/index-folder', async (req, res) => {
    const dirPath = String(req.body?.path || '').trim();
    if (!dirPath) {
      res.status(400).json({ error: '目录路径不能为空' });
      return;
    }
    try {
      const out = ctx.memory.indexLocalFolder(dirPath);
      const cfg = ctx.llm.getConfig();
      if (!cfg.proactive.authorizedFolders.includes(out.folder)) {
        ctx.llm.updateConfig({
          proactive: {
            ...cfg.proactive,
            authorizedFolders: [...cfg.proactive.authorizedFolders, out.folder],
          },
        });
      }
      let fullText;
      let revoked = false;
      try {
        fullText = await ctx.docs.indexAuthorizedFolder(out.folder);
      } finally {
        // A config update may have revoked the folder while an Office document was being parsed.
        const folders = ctx.llm.getConfig().proactive.authorizedFolders || [];
        revoked = !folders.includes(out.folder);
        if (revoked) pruneUnauthorizedDocuments(folders);
      }
      if (revoked) {
        res.status(409).json({ error: '索引期间目录授权已撤销。' });
        return;
      }
      res.json({
        ...out,
        fullTextIndexed: fullText.indexed,
        fullTextSkipped: fullText.skipped,
        fullTextRemoved: fullText.removed,
        fullTextWarnings: fullText.warnings,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/memory/git/diff/:hash', (req, res) => {
    res.json({ hash: req.params.hash, diff: ctx.memory.getGitDiff(req.params.hash) });
  });

  app.post('/api/memory/git/rollback', (req, res) => {
    const hash = String(req.body?.hash || '');
    const out = ctx.memory.rollbackToCommit(hash);
    if (!out.ok) {
      res.status(400).json(out);
      return;
    }
    res.json(out);
  });

  // Proactive Ideas
  app.get('/api/ideas', (_req, res) => {
    res.json({ ideas: ctx.ideas.listIdeas(), all: ctx.ideas.listAllIdeas() });
  });

  app.post('/api/ideas/patrol', async (_req, res) => {
    const created = await ctx.ideas.runPatrolNow();
    res.json({ created, ideas: ctx.ideas.listIdeas() });
  });

  app.post('/api/ideas/:id/accept', (req, res) => {
    const out = ctx.ideas.acceptIdea(req.params.id);
    if (!out) {
      res.status(404).json({ error: '提议不存在' });
      return;
    }
    res.json(out);
  });

  app.post('/api/ideas/:id/dismiss', (req, res) => {
    const ok = ctx.ideas.dismissIdea(req.params.id);
    res.json({ ok });
  });

  // Config, Models & Usage Metrics
  app.get('/api/config', (_req, res) => {
    res.json({ config: ctx.llm.getSanitizedConfig() });
  });

  app.put('/api/config', (req, res) => {
    ctx.llm.updateConfig(req.body || {});
    if (req.body?.proactive?.authorizedFolders !== undefined) {
      pruneUnauthorizedDocuments(ctx.llm.getConfig().proactive.authorizedFolders || []);
    }
    ctx.ideas.startScheduler();
    ctx.bridges.syncBridges();
    try {
      ctx.watchers?.syncWatchers?.();
    } catch {
      // ignore watcher sync errors during config save
    }
    if (req.body?.mcpServers) {
      void ctx.mcpSkills.syncServers().catch(() => undefined);
    }
    if (req.body?.browser) {
      void ctx.browser.refreshKernelIfChanged().catch(() => undefined);
    }
    res.json({ config: ctx.llm.getSanitizedConfig() });
  });

  app.get('/api/providers/detect-local', async (_req, res) => {
    const runtimes = await ctx.llm.detectLocalRuntimes();
    res.json({ ok: true, runtimes });
  });

  app.post('/api/providers/test', async (req, res) => {
    const out = await ctx.llm.testProvider(req.body || {});
    res.json(out);
  });

  app.get('/api/metrics', (_req, res) => {
    res.json({ metrics: ctx.llm.getMetrics(), budgetAudit: ctx.llm.getBudgetAudit() });
  });

  // External Local Agents (ACP Standard Protocol + Native CLI Discovery & Dispatch)
  app.get('/api/agents/external', (_req, res) => {
    res.json({ agents: ctx.externalAgents.listAgents() });
  });

  app.post('/api/agents/external/run', (req, res) => {
    const agentId = String(req.body?.agentId || '').trim();
    const prompt = String(req.body?.prompt || '').trim();
    const title = String(req.body?.title || `指挥 ${agentId}`).trim();
    const cwd = req.body?.cwd ? String(req.body.cwd) : undefined;
    if (!agentId || !prompt) {
      res.status(400).json({ error: 'agentId 和 prompt 不能为空' });
      return;
    }
    const task = ctx.orchestrator.spawnExternalAgentTask({ agentId, title, prompt, cwd, source: 'web' });
    res.json({ ok: true, task });
  });

  // =========================================================================
  // Multi-Channel Remote Dispatch Gateway
  // Supports: Generic/Shortcuts/OpenClaw, QQ (OneBot v11/NapCat), WeChat/WeCom, Feishu Events, Telegram Webhook
  // =========================================================================
  const seenRemoteEvents = new Set<string>();
  const markEventSeen = (id: string): boolean => {
    if (!id) return false;
    if (seenRemoteEvents.has(id)) return true;
    seenRemoteEvents.add(id);
    if (seenRemoteEvents.size > 500) {
      const first = seenRemoteEvents.values().next().value;
      if (first) seenRemoteEvents.delete(first);
    }
    return false;
  };

  const checkInboundToken = (req: express.Request): boolean => {
    const expected = (ctx.llm.getConfig().remote.inboundToken || '').trim();
    if (!expected) return false;
    const token = String(
      req.headers['x-timeheron-token'] ||
        req.headers['x-muse-token'] ||
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        req.body?.token ||
        ''
    ).trim();
    return Boolean(token) && token === expected;
  };

  // 1. Generic Inbound (Mobile Shortcuts / OpenClaw / Custom Webhook)
  app.post('/api/remote/inbound', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled) {
      res.status(403).json({ error: '远程派活网关已关闭' });
      return;
    }
    if (!checkInboundToken(req)) {
      res.status(401).json({ error: '远程 Token 校验失败' });
      return;
    }
    const text = String(req.body?.message || req.body?.text || '').trim();
    const channel = String(req.body?.channel || 'remote');
    if (!text) {
      res.status(400).json({ error: '消息内容不能为空' });
      return;
    }
    const out = await ctx.orchestrator.handleUserMessage(`[来自手机远程-${channel}] ${text}`, {
      source: 'remote',
    });
    res.json({ ok: true, channel, reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
  });

  // 2. QQ Bot Inbound — Supports BOTH Official QQ Bot API v2 (bots.qq.com Ed25519) AND OneBot v11
  app.post('/api/remote/qq/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    const body = (req.body || {}) as Record<string, any>;

    // Official QQ Bot API v2 Webhook Callback Validation (op: 13, Ed25519 signature)
    // Must respond even before enabling other auth layers when saving Webhook URL in bots.qq.com
    if (body.op === 13 && body.d?.plain_token && body.d?.event_ts) {
      if (!cfg.qq?.clientSecret) {
        res.status(400).json({ error: '请先在 TimeHeron 设置中填写 QQ 开放平台 ClientSecret' });
        return;
      }
      const signature = signQqWebhookChallenge(
        cfg.qq.clientSecret,
        String(body.d.event_ts),
        String(body.d.plain_token)
      );
      res.json({ plain_token: String(body.d.plain_token), signature });
      return;
    }

    if (!cfg.enabled || !cfg.qq?.enabled) {
      res.status(403).json({ error: 'QQ 远程通道未开启' });
      return;
    }

    // Branch A: Official QQ Bot API v2 (op: 0 Dispatch — C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE)
    if (cfg.qq.mode === 'official' || body.op === 0) {
      const sigHex = String(req.headers['x-signature-ed25519'] || '');
      const sigTs = String(req.headers['x-signature-timestamp'] || '');
      const rawBody = (req as express.Request & { rawBody?: string }).rawBody || JSON.stringify(body);
      if (sigHex && sigTs && cfg.qq.clientSecret) {
        const ok = verifyQqWebhookSignature(cfg.qq.clientSecret, sigTs, rawBody, sigHex);
        if (!ok) {
          res.status(401).json({ error: 'QQ 官方 Ed25519 签名校验失败' });
          return;
        }
      } else if (!checkInboundToken(req)) {
        res.status(401).json({ error: '缺少 QQ 官方签名头或本地调试 Token' });
        return;
      }

      const eventType = String(body.t || '');
      const d = (body.d || {}) as Record<string, any>;
      const msgId = String(d.id || '');
      if (msgId && markEventSeen(`qqv2_${msgId}`)) {
        res.json({ op: 12, d: 0 });
        return;
      }

      const isGroup = eventType === 'GROUP_AT_MESSAGE_CREATE';
      const isC2C = eventType === 'C2C_MESSAGE_CREATE';
      if (!isGroup && !isC2C) {
        res.json({ op: 12, d: 0 });
        return;
      }

      const senderOpenid = String(isGroup ? d.author?.member_openid : d.author?.user_openid || '');
      const targetOpenid = String(isGroup ? d.group_openid : senderOpenid);
      if (cfg.qq.allowedUserIds.length > 0 && senderOpenid && !cfg.qq.allowedUserIds.includes(senderOpenid)) {
        res.status(403).json({ error: '该 QQ OpenID 不在白名单内' });
        return;
      }
      const text = String(d.content || '').trim();
      if (!text) {
        res.json({ op: 12, d: 0 });
        return;
      }

      const replyOfficial = async (replyText: string) => {
        if (!cfg.qq.appId || !cfg.qq.clientSecret || !targetOpenid) return;
        await sendQqOfficialMessage({
          appId: cfg.qq.appId,
          clientSecret: cfg.qq.clientSecret,
          sandbox: cfg.qq.sandbox,
          targetType: isGroup ? 'group' : 'c2c',
          openid: targetOpenid,
          content: replyText,
          msgId: msgId || undefined,
        }).catch(() => undefined);
      };

      // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
      const isAuthorizedForOfficialApproval = Boolean(
        senderOpenid &&
          (cfg.qq.allowedUserIds.length > 0
            ? cfg.qq.allowedUserIds.includes(senderOpenid)
            : Boolean(cfg.qq.defaultOpenid && senderOpenid === cfg.qq.defaultOpenid))
      );
      const officialApr = ctx.bridges.tryHandleRemoteApprovalCommand(text, {
        channel: 'qq',
        senderId: senderOpenid,
        isAuthorizedSender: isAuthorizedForOfficialApproval,
      });
      if (officialApr.handled) {
        if (req.query.sync === '1') {
          if (officialApr.replyText) await replyOfficial(officialApr.replyText);
          res.json({ ok: true, channel: 'qq_official', reply: officialApr.replyText || '', approvalHandled: true });
          return;
        }
        res.json({ op: 12, d: 0 });
        if (officialApr.replyText) void replyOfficial(officialApr.replyText);
        return;
      }

      if (req.query.sync === '1') {
        const out = await ctx.orchestrator.handleUserMessage(`[来自QQ官方-${isGroup ? '群聊' : '私聊'}] ${text}`, {
          source: 'remote',
        });
        await replyOfficial(out.reply);
        res.json({ ok: true, channel: 'qq_official', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
        return;
      }

      // Official QQ Webhook ACK (op: 12 = HTTP Callback ACK)
      res.json({ op: 12, d: 0 });
      void ctx.orchestrator
        .handleUserMessage(`[来自QQ官方-${isGroup ? '群聊' : '私聊'}] ${text}`, { source: 'remote' })
        .then((out) => replyOfficial(out.reply))
        .catch(() => undefined);
      return;
    }

    // Branch B: OneBot v11 Community Protocol (NapCat / Lagrange / go-cqhttp)
    // P0-1: Always fall back to checkInboundToken when accessToken/onebotAccessToken is unconfigured (never pass open!)
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const onebotToken = (cfg.qq.accessToken || cfg.qq.onebotAccessToken || '').trim();
    const tokenOk = onebotToken
      ? Boolean(bearer && bearer === onebotToken) || checkInboundToken(req)
      : checkInboundToken(req);
    if (!tokenOk) {
      res.status(401).json({ error: 'QQ OneBot Access Token 校验失败' });
      return;
    }

    if (body.post_type && body.post_type !== 'message') {
      res.json({ ok: true, ignored: body.post_type });
      return;
    }
    const userId = String(body.user_id || body.sender?.user_id || '');
    const groupId = body.group_id ? String(body.group_id) : '';
    const msgId = body.message_id ? `qq_${body.message_id}` : '';
    if (msgId && markEventSeen(msgId)) {
      res.json({ ok: true, duplicate: true });
      return;
    }
    if (cfg.qq.allowedUserIds.length > 0 && userId && !cfg.qq.allowedUserIds.includes(userId)) {
      res.status(403).json({ error: '该 QQ 号不在允许白名单内' });
      return;
    }

    const rawMsg =
      typeof body.raw_message === 'string'
        ? body.raw_message
        : typeof body.message === 'string'
          ? body.message
          : Array.isArray(body.message)
            ? body.message.filter((s: any) => s?.type === 'text').map((s: any) => s?.data?.text || '').join('')
            : String(body.text || '');
    const cleanText = rawMsg.replace(/\[CQ:[^\]]+\]/g, '').trim();
    if (!cleanText) {
      res.json({ ok: true, ignored: 'empty' });
      return;
    }

    const sendBackToOneBot = async (replyText: string) => {
      if (!cfg.qq.onebotApiUrl) return;
      const apiBase = cfg.qq.onebotApiUrl.replace(/\/+$/, '');
      const endpoint = groupId ? `${apiBase}/send_group_msg` : `${apiBase}/send_private_msg`;
      const payload = groupId
        ? { group_id: Number(groupId) || groupId, message: replyText }
        : { user_id: Number(userId || cfg.qq.targetId) || (userId || cfg.qq.targetId), message: replyText };
      await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(onebotToken ? { Authorization: `Bearer ${onebotToken}` } : {}),
        },
        body: JSON.stringify(payload),
      }).catch(() => undefined);
    };

    // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
    const isAuthorizedForOneBotApproval = Boolean(
      userId &&
        (cfg.qq.allowedUserIds.length > 0
          ? cfg.qq.allowedUserIds.includes(userId)
          : Boolean(cfg.qq.targetId && userId === cfg.qq.targetId))
    );
    const onebotApr = ctx.bridges.tryHandleRemoteApprovalCommand(cleanText, {
      channel: 'qq',
      senderId: userId,
      isAuthorizedSender: isAuthorizedForOneBotApproval,
    });
    if (onebotApr.handled) {
      if (req.query.sync === '1') {
        if (onebotApr.replyText) await sendBackToOneBot(onebotApr.replyText);
        res.json({ ok: true, channel: 'qq_onebot', reply: onebotApr.replyText || '', approvalHandled: true });
        return;
      }
      res.json({ ok: true, approvalHandled: true });
      if (onebotApr.replyText) void sendBackToOneBot(onebotApr.replyText);
      return;
    }

    if (req.query.sync === '1') {
      const out = await ctx.orchestrator.handleUserMessage(`[来自QQ-${groupId ? `群${groupId}` : `私聊${userId}`}] ${cleanText}`, {
        source: 'remote',
      });
      await sendBackToOneBot(out.reply);
      res.json({ ok: true, channel: 'qq_onebot', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
      return;
    }

    res.json({ ok: true, queued: true });
    void ctx.orchestrator
      .handleUserMessage(`[来自QQ-${groupId ? `群${groupId}` : `私聊${userId}`}] ${cleanText}`, { source: 'remote' })
      .then((out) => sendBackToOneBot(out.reply))
      .catch(() => undefined);
  });

  // 3a. WeCom Official Self-Built App URL Verification (GET /api/remote/wechat/webhook)
  // Strictly implements WXBizMsgCrypt SHA1 signature check + AES-256-CBC echostr decryption
  app.get('/api/remote/wechat/webhook', (req, res) => {
    const cfg = ctx.llm.getConfig().remote.wechat;
    const msgSignature = String(req.query.msg_signature || '');
    const timestamp = String(req.query.timestamp || '');
    const nonce = String(req.query.nonce || '');
    const echostr = String(req.query.echostr || '');
    if (!msgSignature || !echostr) {
      res.status(400).send('Missing msg_signature or echostr');
      return;
    }
    if (!cfg.callbackToken || !cfg.encodingAesKey) {
      res.status(400).send('请先在 TimeHeron 设置中填写企业微信 Token 与 EncodingAESKey');
      return;
    }
    const expectedSig = computeWeComSignature(cfg.callbackToken, timestamp, nonce, echostr);
    if (expectedSig !== msgSignature) {
      res.status(401).send('WeCom msg_signature mismatch');
      return;
    }
    try {
      const { message } = decryptWeComMessage(cfg.encodingAesKey, echostr, cfg.corpId || undefined);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send(message);
    } catch (err) {
      res.status(400).send(err instanceof Error ? err.message : 'Decrypt failed');
    }
  });

  // 3b. WeCom Official XML+AES Callback & WeChat Bridge Inbound (POST /api/remote/wechat/webhook)
  app.post('/api/remote/wechat/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.wechat?.enabled) {
      res.status(403).json({ error: '微信 / 企业微信远程通道未开启' });
      return;
    }

    // Branch A: Official WeCom Self-Built App Encrypted XML Callback
    if (typeof req.body === 'string' && req.body.includes('<xml>')) {
      const msgSignature = String(req.query.msg_signature || '');
      const timestamp = String(req.query.timestamp || '');
      const nonce = String(req.query.nonce || '');
      const encryptedXml = extractXmlTag(req.body, 'Encrypt');
      if (!encryptedXml || !cfg.wechat.callbackToken || !cfg.wechat.encodingAesKey) {
        res.status(400).send('Invalid WeCom XML callback or missing callbackToken/encodingAesKey');
        return;
      }
      const expectedSig = computeWeComSignature(cfg.wechat.callbackToken, timestamp, nonce, encryptedXml);
      if (expectedSig !== msgSignature) {
        res.status(401).send('WeCom XML signature mismatch');
        return;
      }
      let innerXml = '';
      try {
        innerXml = decryptWeComMessage(cfg.wechat.encodingAesKey, encryptedXml, cfg.wechat.corpId || undefined).message;
      } catch (err) {
        res.status(400).send(err instanceof Error ? err.message : 'WeCom XML decrypt error');
        return;
      }

      const msgId = extractXmlTag(innerXml, 'MsgId');
      if (msgId && markEventSeen(`wecom_${msgId}`)) {
        res.send('success');
        return;
      }
      const fromUser = extractXmlTag(innerXml, 'FromUserName');
      const content = extractXmlTag(innerXml, 'Content').trim();
      if (!content) {
        res.send('success');
        return;
      }
      if (cfg.wechat.allowedSenders.length > 0 && fromUser && !cfg.wechat.allowedSenders.includes(fromUser)) {
        res.status(403).send('Sender not in allowlist');
        return;
      }

      const replyWeCom = async (replyText: string) => {
        if (!cfg.wechat.corpId || !cfg.wechat.corpSecret || !cfg.wechat.agentId || !fromUser) return;
        await sendWeComAppMessage({
          corpId: cfg.wechat.corpId,
          corpSecret: cfg.wechat.corpSecret,
          agentId: cfg.wechat.agentId,
          toUser: fromUser,
          content: replyText,
        }).catch(() => undefined);
      };

      // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
      const isAuthorizedWeCom = Boolean(
        fromUser &&
          (cfg.wechat.allowedSenders.length > 0
            ? cfg.wechat.allowedSenders.includes(fromUser)
            : Boolean(cfg.wechat.defaultToUser && fromUser === cfg.wechat.defaultToUser))
      );
      const wecomApr = ctx.bridges.tryHandleRemoteApprovalCommand(content, {
        channel: 'wechat',
        senderId: fromUser,
        isAuthorizedSender: isAuthorizedWeCom,
      });
      if (wecomApr.handled) {
        if (req.query.sync === '1') {
          if (wecomApr.replyText) await replyWeCom(wecomApr.replyText);
          res.json({ ok: true, channel: 'wecom_app', fromUser, reply: wecomApr.replyText || '', approvalHandled: true });
          return;
        }
        res.send('success');
        if (wecomApr.replyText) void replyWeCom(wecomApr.replyText);
        return;
      }

      if (req.query.sync === '1') {
        const out = await ctx.orchestrator.handleUserMessage(`[来自企业微信-${fromUser}] ${content}`, { source: 'remote' });
        await replyWeCom(out.reply);
        res.json({ ok: true, channel: 'wecom_app', fromUser, reply: out.reply });
        return;
      }

      // WeCom requires fast HTTP 200 acknowledgement (<5s)
      res.send('success');
      void ctx.orchestrator
        .handleUserMessage(`[来自企业微信-${fromUser}] ${content}`, { source: 'remote' })
        .then((out) => replyWeCom(out.reply))
        .catch(() => undefined);
      return;
    }

    // Branch B: JSON Bridge (Gewechat / Wechaty / Custom Forwarder)
    // P0-1: Fail closed when no valid bridge or inbound token matches
    const reqToken = String(
      req.headers['x-timeheron-token'] ||
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        req.body?.token ||
        ''
    ).trim();
    const expectedWechat = (cfg.wechat.token || cfg.wechat.webhookSecret || '').trim();
    const expectedInbound = (cfg.inboundToken || '').trim();
    const tokenValid =
      (Boolean(expectedWechat) && reqToken === expectedWechat) ||
      (Boolean(expectedInbound) && reqToken === expectedInbound);
    if (!tokenValid) {
      res.status(401).json({ error: '微信桥接 Token 校验失败' });
      return;
    }

    const body = req.body || {};
    const sender = String(body.sender || body.fromUser || body.FromUserName || body.Data?.FromUserName?.string || '');
    if (cfg.wechat.allowedSenders.length > 0 && sender && !cfg.wechat.allowedSenders.includes(sender)) {
      res.status(403).json({ error: '该发送者不在微信白名单内' });
      return;
    }
    const text = String(
      body.message || body.content || body.text || body.Content || body.Data?.Content?.string || ''
    ).trim();
    if (!text) {
      res.json({ ok: true, ignored: 'empty' });
      return;
    }

    // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
    const isAuthorizedBridge = Boolean(
      sender &&
        (cfg.wechat.allowedSenders.length > 0
          ? cfg.wechat.allowedSenders.includes(sender)
          : Boolean(cfg.wechat.defaultToUser && sender === cfg.wechat.defaultToUser))
    );
    const bridgeApr = ctx.bridges.tryHandleRemoteApprovalCommand(text, {
      channel: 'wechat',
      senderId: sender,
      isAuthorizedSender: isAuthorizedBridge,
    });
    if (bridgeApr.handled) {
      if (bridgeApr.replyText && cfg.wechat.webhookUrl) {
        void ctx.tools.sendRemoteNotification('wechat', bridgeApr.replyText).catch(() => undefined);
      }
      res.json({ ok: true, channel: 'wechat', reply: bridgeApr.replyText || '', approvalHandled: true });
      return;
    }

    const out = await ctx.orchestrator.handleUserMessage(`[来自微信${sender ? `-${sender}` : ''}] ${text}`, {
      source: 'remote',
    });
    if (cfg.wechat.webhookUrl) {
      void ctx.tools.sendRemoteNotification('wechat', out.reply).catch(() => undefined);
    }
    res.json({ ok: true, channel: 'wechat', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
  });

  // 4. Feishu / Lark Official Event Subscription Webhook
  // Supports Encrypt Key AES-256-CBC decryption, url_verification challenge, and official im/v1/messages/:id/reply!
  app.post('/api/remote/feishu/events', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    let body = (req.body || {}) as Record<string, any>;
    let wasEncrypted = false;

    // Official Feishu Encrypt Key AES-256-CBC decryption if payload is encrypted
    if (typeof body.encrypt === 'string') {
      if (!cfg.feishu?.encryptKey) {
        res.status(400).json({ error: '收到飞书加密事件，请先在设置中填写 Encrypt Key' });
        return;
      }
      try {
        body = decryptFeishuEvent(cfg.feishu.encryptKey, body.encrypt);
        wasEncrypted = true;
      } catch (err) {
        res.status(400).json({ error: `飞书事件解密失败: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
    }

    // Feishu URL challenge handshake (works in both plaintext and Encrypt Key modes!)
    if (body.type === 'url_verification' && body.challenge) {
      res.json({ challenge: body.challenge });
      return;
    }

    if (!cfg.enabled || !cfg.feishu?.enabled) {
      res.status(403).json({ error: '飞书远程通道未开启' });
      return;
    }
    const incomingToken = String(body.header?.token || body.token || req.headers['x-timeheron-token'] || '').trim();
    const expectedFsToken = (cfg.feishu.verificationToken || '').trim();
    if (expectedFsToken) {
      if (!incomingToken || (incomingToken !== expectedFsToken && incomingToken !== (cfg.inboundToken || '').trim())) {
        res.status(401).json({ error: '飞书 Verification Token 校验失败' });
        return;
      }
    } else if (!wasEncrypted && !checkInboundToken(req)) {
      res.status(401).json({ error: '飞书 Webhook 缺少校验凭证' });
      return;
    }

    const eventId = body.header?.event_id || body.uuid || '';
    if (eventId && markEventSeen(`fs_${eventId}`)) {
      res.json({ ok: true, duplicate: true });
      return;
    }

    const messageId = String(body.event?.message?.message_id || '');
    const senderOpenId = String(
      body.event?.sender?.sender_id?.open_id || body.event?.sender?.sender_id?.user_id || ''
    );
    const feishuChatId = String(body.event?.message?.chat_id || '');
    let text = '';
    const msgContent = body.event?.message?.content;
    if (typeof msgContent === 'string') {
      try {
        const parsed = JSON.parse(msgContent);
        text = String(parsed.text || '');
      } catch {
        text = msgContent;
      }
    } else if (body.text || body.message) {
      text = String(body.text || body.message);
    }
    text = text.replace(/@_user_\d+\s*/g, '').trim();
    if (!text) {
      res.json({ ok: true, ignored: 'empty' });
      return;
    }

    const sendFeishuReply = async (replyText: string) => {
      // Official Feishu Self-Built App reply API (works for both 1-on-1 DM and Group @ mentions!)
      if (cfg.feishu.mode === 'app' && cfg.feishu.appId && cfg.feishu.appSecret && messageId) {
        await replyFeishuMessage(cfg.feishu.appId, cfg.feishu.appSecret, messageId, replyText).catch(() => undefined);
      } else if (cfg.feishu.webhookUrl) {
        await ctx.tools.sendRemoteNotification('feishu', replyText).catch(() => undefined);
      }
    };

    // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
    const isAuthorizedFeishu = Boolean(
      !cfg.feishu.defaultReceiveId ||
        (senderOpenId && senderOpenId === cfg.feishu.defaultReceiveId) ||
        (feishuChatId && feishuChatId === cfg.feishu.defaultReceiveId)
    );
    const feishuApr = ctx.bridges.tryHandleRemoteApprovalCommand(text, {
      channel: 'feishu',
      senderId: senderOpenId || feishuChatId,
      isAuthorizedSender: isAuthorizedFeishu,
    });
    if (feishuApr.handled) {
      if (req.query.sync === '1') {
        if (feishuApr.replyText) await sendFeishuReply(feishuApr.replyText);
        res.json({ ok: true, channel: 'feishu', reply: feishuApr.replyText || '', approvalHandled: true });
        return;
      }
      res.json({ ok: true, received: true, approvalHandled: true });
      if (feishuApr.replyText) void sendFeishuReply(feishuApr.replyText);
      return;
    }

    if (req.query.sync === '1') {
      const out = await ctx.orchestrator.handleUserMessage(`[来自飞书] ${text}`, { source: 'remote' });
      await sendFeishuReply(out.reply);
      res.json({ ok: true, channel: 'feishu', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
      return;
    }

    // Feishu requires <3s HTTP 200 acknowledgement
    res.json({ ok: true, received: true });
    void ctx.orchestrator
      .handleUserMessage(`[来自飞书] ${text}`, { source: 'remote' })
      .then((out) => sendFeishuReply(out.reply))
      .catch(() => undefined);
  });

  // 5. Telegram Bot Webhook (inbound + automatic sendMessage reply)
  app.post('/api/remote/telegram/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.telegram?.enabled) {
      res.status(403).json({ error: 'Telegram 远程通道未开启' });
      return;
    }
    // P0-1: Mandatory non-empty secret verification (no null short-circuit!)
    const expectedSecret = (cfg.telegram.webhookSecret || cfg.inboundToken || '').trim();
    const providedSecret = String(
      req.headers['x-telegram-bot-api-secret-token'] ||
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        ''
    ).trim();
    if (!expectedSecret || !providedSecret || providedSecret !== expectedSecret) {
      res.status(401).json({ error: 'Telegram Webhook Secret 校验失败' });
      return;
    }

    const msg = req.body?.message || req.body?.edited_message;
    const chatId = msg?.chat?.id ? String(msg.chat.id) : '';
    const text = String(msg?.text || '').trim();
    if (!text) {
      res.json({ ok: true, ignored: 'empty' });
      return;
    }
    if (cfg.telegram.chatId && chatId && chatId !== cfg.telegram.chatId) {
      res.status(403).json({ error: '该 Chat ID 不在授权范围内' });
      return;
    }

    const replyTg = async (replyText: string) => {
      if (!cfg.telegram.botToken || !(chatId || cfg.telegram.chatId)) return;
      await fetch(`https://api.telegram.org/bot${cfg.telegram.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId || cfg.telegram.chatId, text: replyText }),
      }).catch(() => undefined);
    };

    // FEAT-1: Intercept mobile approval commands (`批准 #短号` / `驳回 #短号`)
    const tgApr = ctx.bridges.tryHandleRemoteApprovalCommand(text, {
      channel: 'telegram',
      senderId: chatId,
      isAuthorizedSender: Boolean(!cfg.telegram.chatId || chatId === cfg.telegram.chatId),
    });
    if (tgApr.handled) {
      if (req.query.sync === '1') {
        if (tgApr.replyText) await replyTg(tgApr.replyText);
        res.json({ ok: true, channel: 'telegram', reply: tgApr.replyText || '', approvalHandled: true });
        return;
      }
      res.json({ ok: true, approvalHandled: true });
      if (tgApr.replyText) void replyTg(tgApr.replyText);
      return;
    }

    if (req.query.sync === '1') {
      const out = await ctx.orchestrator.handleUserMessage(`[来自Telegram] ${text}`, { source: 'remote' });
      await replyTg(out.reply);
      res.json({ ok: true, channel: 'telegram', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
      return;
    }

    res.json({ ok: true });
    void ctx.orchestrator
      .handleUserMessage(`[来自Telegram] ${text}`, { source: 'remote' })
      .then((out) => replyTg(out.reply))
      .catch(() => undefined);
  });

  // 6. Test outbound push to any channel from UI
  app.post('/api/remote/test-push', async (req, res) => {
    const channel = String(req.body?.channel || 'all');
    const text = String(req.body?.text || '✨ TimeHeron（时间鹤）远程推送连通测试成功！');
    const result = await ctx.tools.sendRemoteNotification(channel, text);
    res.json({ ok: true, result });
  });

  // 7. Zero-Tunnel Live Bot Bridges (WeChat ClawBot Official iLink QR Login + QQ Official WS + Telegram Polling)
  app.get('/api/remote/bridges/status', (_req, res) => {
    res.json({ ok: true, status: ctx.bridges.getStatus() });
  });

  app.post('/api/remote/wechat/clawbot/qr-start', async (_req, res) => {
    const out = await ctx.bridges.startWechatQrLogin();
    res.json(out);
  });

  app.post('/api/remote/wechat/clawbot/verify-code', (req, res) => {
    const code = String(req.body?.code || '').trim();
    if (!code) {
      res.status(400).json({ ok: false, error: '验证码不能为空' });
      return;
    }
    const ok = ctx.bridges.submitWechatVerifyCode(code);
    res.json({ ok });
  });

  app.post('/api/remote/wechat/clawbot/disconnect', (_req, res) => {
    ctx.bridges.disconnectWechatClawbot();
    res.json({ ok: true, config: ctx.llm.getSanitizedConfig() });
  });

  // MCP (Model Context Protocol) Servers & Progressive SKILL.md Skills
  app.get('/api/mcp/status', (_req, res) => {
    res.json({
      servers: ctx.mcpSkills.getServerStatuses(),
      skills: ctx.mcpSkills.listSkills().map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        filePath: s.filePath,
      })),
    });
  });

  app.post('/api/mcp/sync', async (_req, res) => {
    const servers = await ctx.mcpSkills.syncServers();
    res.json({ ok: true, servers });
  });

  app.post('/api/mcp/import-json', async (req, res) => {
    const raw = String(req.body?.json || '').trim();
    if (!raw) {
      res.status(400).json({ ok: false, error: '请粘贴 mcpServers JSON 配置' });
      return;
    }
    const result = ctx.mcpSkills.importStandardMcpJson(raw);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    const servers = await ctx.mcpSkills.syncServers();
    res.json({ ok: true, imported: result.imported, servers, config: ctx.llm.getSanitizedConfig() });
  });

  // FEAT-2: Local Personal MCP Server Configuration & Token Rotation
  app.get('/api/mcp-server/config', (_req, res) => {
    res.json({ ok: true, ...ctx.mcpServerHost.getClientConfig(PORT) });
  });

  app.post('/api/mcp-server/rotate-token', (_req, res) => {
    const token = ctx.mcpServerHost.rotateToken();
    res.json({ ok: true, ...ctx.mcpServerHost.getClientConfig(PORT), token });
  });

  // FEAT-6: 0-Token Watchers (Folder & Webpage) + Built-in `/skill` Recipes
  app.get('/api/watchers', (_req, res) => {
    res.json({ ok: true, rules: ctx.watchers.listRules() });
  });

  app.post('/api/watchers', (req, res) => {
    const out = ctx.watchers.addRule({
      name: String(req.body?.name || ''),
      kind: req.body?.kind === 'webpage' ? 'webpage' : 'folder',
      target: String(req.body?.target || ''),
      pattern: req.body?.pattern !== undefined ? String(req.body.pattern) : undefined,
      intervalMinutes: req.body?.intervalMinutes !== undefined ? Number(req.body.intervalMinutes) : undefined,
      prompt: String(req.body?.prompt || ''),
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : true,
      pushRemote: req.body?.pushRemote !== undefined ? Boolean(req.body.pushRemote) : true,
    });
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.patch('/api/watchers/:id', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = String(body.name);
    if (body.kind !== undefined) patch.kind = body.kind === 'webpage' ? 'webpage' : 'folder';
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.target !== undefined) patch.target = String(body.target);
    if (body.pattern !== undefined) patch.pattern = String(body.pattern);
    if (body.intervalMinutes !== undefined) patch.intervalMinutes = Number(body.intervalMinutes);
    if (body.prompt !== undefined) patch.prompt = String(body.prompt);
    if (body.pushRemote !== undefined) patch.pushRemote = Boolean(body.pushRemote);
    const out = ctx.watchers.updateRule(req.params.id, patch);
    if (!out.ok) {
      res.status(out.error?.includes('未找到') ? 404 : 400).json(out);
      return;
    }
    res.json(out);
  });

  app.delete('/api/watchers/:id', (req, res) => {
    const out = ctx.watchers.deleteRule(req.params.id);
    res.status(out.ok ? 200 : 404).json(out);
  });

  app.post('/api/watchers/:id/run', async (req, res) => {
    const forceTrigger = Boolean(req.body?.forceTrigger);
    const result = await ctx.watchers.runRuleNow(req.params.id, { forceTrigger });
    if (!result.ok && result.error?.includes('未找到')) {
      res.status(404).json({ ok: false, error: result.error, result });
      return;
    }
    res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      result,
      ...(result.error ? { error: result.error } : {}),
    });
  });

  app.get('/api/recipes', (_req, res) => {
    res.json({ ok: true, recipes: ctx.watchers.listBuiltinRecipes() });
  });

  // Natural Language Scheduler (One-shot Reminders + Local Cron Automation)
  app.get('/api/schedules', (_req, res) => {
    res.json({ jobs: ctx.scheduler.listJobs() });
  });

  app.post('/api/schedules', (req, res) => {
    const out = ctx.scheduler.createJob({
      title: String(req.body?.title || '定时任务'),
      kind: req.body?.kind === 'cron' ? 'cron' : 'once',
      delayMinutes: req.body?.delayMinutes !== undefined ? Number(req.body.delayMinutes) : undefined,
      runAt: req.body?.runAt ? String(req.body.runAt) : undefined,
      cron: req.body?.cron ? String(req.body.cron) : undefined,
      action: req.body?.action === 'agent_task' ? 'agent_task' : 'reminder',
      prompt: String(req.body?.prompt || ''),
      pushRemote: req.body?.pushRemote !== false,
    });
    res.status(out.ok ? 200 : 400).json(out);
  });

  // P2-20 & UX-5: Full-field schedule editing with strict 5-field Cron validation
  app.patch('/api/schedules/:id', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const editableKeys = ['title', 'kind', 'cron', 'runAt', 'delayMinutes', 'action', 'prompt', 'pushRemote'];
    const hasEditFields = editableKeys.some((k) => body[k] !== undefined);

    if (!hasEditFields && body.enabled !== undefined) {
      const out = ctx.scheduler.toggleJob(req.params.id, Boolean(body.enabled));
      res.status(out.ok ? 200 : 404).json(out);
      return;
    }

    if (body.cron !== undefined && (body.kind === undefined || body.kind === 'cron')) {
      const cronCheck = validateCronExpr(String(body.cron));
      if (!cronCheck.valid) {
        res.status(400).json({
          ok: false,
          error: `无效的 5 位 Cron 表达式（${cronCheck.error}）`,
        });
        return;
      }
    }

    const out = ctx.scheduler.updateJob(req.params.id, {
      ...(body.title !== undefined ? { title: String(body.title) } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.kind !== undefined ? { kind: body.kind === 'cron' ? 'cron' : 'once' } : {}),
      ...(body.cron !== undefined ? { cron: String(body.cron) } : {}),
      ...(body.runAt !== undefined ? { runAt: String(body.runAt) } : {}),
      ...(body.delayMinutes !== undefined ? { delayMinutes: Number(body.delayMinutes) } : {}),
      ...(body.action !== undefined ? { action: body.action === 'agent_task' ? 'agent_task' : 'reminder' } : {}),
      ...(body.prompt !== undefined ? { prompt: String(body.prompt) } : {}),
      ...(body.pushRemote !== undefined ? { pushRemote: Boolean(body.pushRemote) } : {}),
    });
    if (!out.ok) {
      res.status(out.error?.includes('未找到') ? 404 : 400).json(out);
      return;
    }
    res.json(out);
  });

  app.post('/api/schedules/:id/run', async (req, res) => {
    const out = await ctx.scheduler.runJobNow(req.params.id);
    res.status(out.ok ? 200 : 400).json(out);
  });

  app.delete('/api/schedules/:id', (req, res) => {
    const out = ctx.scheduler.deleteJob(req.params.id);
    res.status(out.ok ? 200 : 404).json(out);
  });

  // Cordis Hot-Plug Local Plugin Manager & Creator Mode
  app.get('/api/plugins', (_req, res) => {
    res.json({
      plugins: ctx.creator.listPlugins(),
      pluginsDir: ctx.creator.getPluginsDir(),
    });
  });

  app.post('/api/plugins/sync', async (_req, res) => {
    const plugins = await ctx.creator.syncAllPlugins();
    res.json({ ok: true, plugins });
  });

  app.post('/api/plugins/starter', async (_req, res) => {
    const out = await ctx.creator.createStarterPlugin();
    res.status(out.ok ? 200 : 400).json({ ...out, plugins: ctx.creator.listPlugins() });
  });

  app.get('/api/plugins/:id/source', (req, res) => {
    const out = ctx.creator.getPluginSource(req.params.id);
    res.status(out.ok ? 200 : 404).json(out);
  });

  app.post('/api/plugins/:id/toggle', async (req, res) => {
    const out = await ctx.creator.setPluginEnabled(req.params.id, Boolean(req.body?.enabled));
    res.status(out.ok ? 200 : 400).json({ ...out, plugins: ctx.creator.listPlugins() });
  });

  app.post('/api/plugins/:id/reload', async (req, res) => {
    const out = await ctx.creator.reloadPlugin(req.params.id);
    res.status(out.ok ? 200 : 400).json({ ...out, plugins: ctx.creator.listPlugins() });
  });

  app.delete('/api/plugins/:id', (req, res) => {
    const out = ctx.creator.removePlugin(req.params.id);
    res.json({ ...out, plugins: ctx.creator.listPlugins() });
  });

  // Built-in Cross-Platform Persistent Browser Controller
  app.get('/api/browser/status', async (_req, res) => {
    const status = await ctx.browser.getStatus();
    res.json({ ok: true, status });
  });

  app.get('/api/browser/kernels', (_req, res) => {
    const catalog = ctx.browser.getKernelCatalog();
    res.json({ ok: true, ...catalog });
  });

  app.post('/api/browser/kernel', async (req, res) => {
    try {
      const mode = req.body?.mode === 'custom' ? 'custom' : 'auto';
      const presetId = typeof req.body?.presetId === 'string' ? req.body.presetId.trim() : mode;
      const rawPath = typeof req.body?.executablePath === 'string' ? req.body.executablePath.trim() : '';
      let resolvedPath = '';
      if (mode === 'custom') {
        if (!rawPath) {
          res.status(400).json({ ok: false, error: '请填入或选择浏览器内核可执行文件路径' });
          return;
        }
        const resolved = ctx.browser.resolveCustomKernelPath(rawPath);
        if (!resolved) {
          res.status(400).json({ ok: false, error: `未找到可执行文件：${rawPath}` });
          return;
        }
        resolvedPath = resolved;
      }
      ctx.llm.updateConfig({
        browser: {
          mode,
          presetId: presetId || mode,
          executablePath: resolvedPath,
        },
      });
      await ctx.browser.refreshKernelIfChanged();
      const status = await ctx.browser.getStatus();
      const catalog = ctx.browser.getKernelCatalog();
      res.json({ ok: true, status, catalog, config: ctx.llm.getSanitizedConfig() });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/browser/launch', async (req, res) => {
    try {
      const headless = req.body?.headless !== false;
      const url = typeof req.body?.url === 'string' ? req.body.url : undefined;
      const status = await ctx.browser.launch({ headless, url });
      res.json({ ok: true, status });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/browser/action', async (req, res) => {
    try {
      const output = await ctx.browser.performAction(req.body || { action: 'snapshot' });
      const status = await ctx.browser.getStatus();
      res.json({ ok: true, output, status });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/browser/close', async (_req, res) => {
    await ctx.browser.close();
    const status = await ctx.browser.getStatus();
    res.json({ ok: true, status });
  });

  app.get('/api/browser/screenshot', (_req, res) => {
    const p = ctx.browser.getLatestScreenshotPath();
    if (!fs.existsSync(p)) {
      res.status(404).send('No screenshot yet');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(p, { dotfiles: 'allow' });
  });

  // Auto-start any configured zero-tunnel bot bridges & enabled MCP servers
  ctx.bridges.syncBridges();
  void ctx.mcpSkills.syncServers().catch(() => undefined);

  // Serve built React frontend in production
  const webDist = opts?.webDistDir || path.join(ROOT_DIR, 'web', 'dist');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist, { dotfiles: 'allow' }));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/mcp') return next();
      res.sendFile(path.join(webDist, 'index.html'), { dotfiles: 'allow' });
    });
  } else {
    app.get('/', (_req, res) => {
      res.send('TimeHeron 后端服务已启动，请先运行 npm run build:web 或在开发模式访问 http://127.0.0.1:5173');
    });
  }

  // P2-19: Unified JSON error middleware (handles malformed JSON payloads gracefully without leaking HTML stack traces)
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!err) return next();
    const status = typeof (err as { status?: number }).status === 'number' ? (err as { status: number }).status : 500;
    const msg = err instanceof Error ? err.message : String(err);
    if (req.path === '/mcp') {
      res.status(status === 413 ? 413 : 400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${msg}` },
      });
      return;
    }
    res.status(status).json({ ok: false, error: msg });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const srv = app.listen(requestedPort, HOST, () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        PORT = addr.port;
      }
      ctx.mcpServerHost?.setPort(PORT);
      console.log(`✨ TimeHeron (时间鹤) 私人 AI 助理已就绪: http://${HOST}:${PORT}`);
      resolve(srv);
    });
    srv.once('error', reject);
  });

  // P0-6: Fast, non-blocking graceful shutdown even with active SSE connections
  let isStopped = false;
  const stop = async () => {
    if (isStopped) return;
    isStopped = true;

    for (const [res, entry] of [...sseClients.entries()]) {
      clearInterval(entry.keepAlive);
      sseClients.delete(res);
      try {
        res.end();
      } catch {
        // ignore
      }
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const forceTimer = setTimeout(finish, 400);
      forceTimer.unref?.();

      server.close(() => {
        clearTimeout(forceTimer);
        finish();
      });
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });

    await kernel.stop();
  };

  return {
    url: `http://${HOST}:${PORT}`,
    port: PORT,
    host: HOST,
    dataDir,
    stop,
  };
}

const isDirectEntry = Boolean(process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename));
if (isDirectEntry) {
  startTimeHeronServer()
    .then((running) => {
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        await running.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown());
      process.on('SIGTERM', () => void shutdown());
    })
    .catch((err) => {
      console.error('TimeHeron 启动失败:', err);
      process.exit(1);
    });
}
