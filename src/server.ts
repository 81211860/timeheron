import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { bootMuseKernel } from './kernel.js';
import type { ThinkingLevel, VolumeName } from './types.js';
import { VOLUME_NAMES } from './plugins/aoci-memory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.TIMEHERON_PORT || process.env.MUSE_PORT || 3800);
const HOST = process.env.TIMEHERON_HOST || process.env.MUSE_HOST || '127.0.0.1';

async function main() {
  const kernel = await bootMuseKernel(process.env.TIMEHERON_DATA_DIR || process.env.MUSE_DATA_DIR || path.join(ROOT_DIR, 'data'));
  const { ctx, dataDir } = kernel;

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  // Remote Web Access PIN Guard (protects public tunnel / frp / Tailscale access while keeping localhost frictionless)
  const parseCookies = (cookieHeader?: string): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return out;
  };

  const isLocalDirectRequest = (req: express.Request): boolean => {
    if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
      return false;
    }
    const host = (req.headers.host || '').split(':')[0].toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  };

  const isPinAuthorized = (req: express.Request): boolean => {
    const pin = (ctx.llm.getConfig().remote.webAccessPin || '').trim();
    if (!pin) return true;
    if (isLocalDirectRequest(req)) return true;
    const cookies = parseCookies(req.headers.cookie);
    const headerPin = String(req.headers['x-timeheron-pin'] || '');
    const queryPin = typeof req.query.pin === 'string' ? req.query.pin : '';
    return cookies.th_pin === pin || headerPin === pin || queryPin === pin;
  };

  app.get('/api/auth/status', (req, res) => {
    const pin = (ctx.llm.getConfig().remote.webAccessPin || '').trim();
    const locked = Boolean(pin) && !isPinAuthorized(req);
    res.json({ locked, remoteProtected: Boolean(pin), isLocal: isLocalDirectRequest(req) });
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

  app.use('/api', (req, res, next) => {
    if (
      req.path === '/health' ||
      req.path.startsWith('/auth/') ||
      req.path.startsWith('/remote/')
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

  // SSE Event Stream
  const sseClients = new Set<express.Response>();
  const broadcast = (event: { type: string; data: unknown }) => {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
    for (const res of sseClients) {
      res.write(payload);
    }
  };

  ctx.orchestrator.subscribe(broadcast);
  ctx.sentinel.subscribe(broadcast);
  ctx.memory.subscribe(broadcast);
  ctx.tools.subscribe(broadcast);
  ctx.ideas.subscribe(broadcast);

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString(), port: PORT });
  });

  // Boss Chat & History
  app.get('/api/chat/history', (_req, res) => {
    const turns = ctx.sessions.getRecentTurns('boss', 100);
    res.json({ turns });
  });

  app.post('/api/chat', async (req, res) => {
    const message = String(req.body?.message || '').trim();
    if (!message) {
      res.status(400).json({ error: '消息不能为空' });
      return;
    }
    const rawThinking = req.body?.thinkingLevel;
    const validThinking: ThinkingLevel[] = ['auto', 'off', 'low', 'medium', 'high'];
    const thinkingLevel = validThinking.includes(rawThinking) ? (rawThinking as ThinkingLevel) : undefined;
    try {
      const out = await ctx.orchestrator.handleUserMessage(message, { source: 'web', thinkingLevel });
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/chat/stop', (_req, res) => {
    const stopped = ctx.orchestrator.abortBossStream();
    res.json({ stopped });
  });

  app.post('/api/upload', upload.single('file'), (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: '未收到文件' });
      return;
    }
    const safeOrig = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const dest = path.join(uploadsDir, `${Date.now()}_${path.basename(safeOrig)}`);
    fs.renameSync(req.file.path, dest);
    res.json({ ok: true, path: dest, name: safeOrig, size: req.file.size });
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
    res.sendFile(data.record.filePath);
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

  app.post('/api/memory/index-folder', (req, res) => {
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
      res.json(out);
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
    ctx.ideas.startScheduler();
    res.json({ config: ctx.llm.getSanitizedConfig() });
  });

  app.post('/api/providers/test', async (req, res) => {
    const out = await ctx.llm.testProvider(req.body || {});
    res.json(out);
  });

  app.get('/api/metrics', (_req, res) => {
    res.json({ metrics: ctx.llm.getMetrics(), budgetAudit: ctx.llm.getBudgetAudit() });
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
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.inboundToken) return true;
    const token =
      req.headers['x-timeheron-token'] ||
      req.headers['x-muse-token'] ||
      (typeof req.query.token === 'string' ? req.query.token : '') ||
      req.body?.token ||
      '';
    return token === cfg.inboundToken;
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

  // 2. QQ Bot Inbound (OneBot v11 / NapCat / Lagrange / go-cqhttp)
  app.post('/api/remote/qq/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.qq?.enabled) {
      res.status(403).json({ error: 'QQ 远程通道未开启' });
      return;
    }
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const tokenOk =
      (!cfg.qq.accessToken && checkInboundToken(req)) ||
      (cfg.qq.accessToken && (bearer === cfg.qq.accessToken || req.headers['x-timeheron-token'] === cfg.inboundToken));
    if (!tokenOk && cfg.qq.accessToken) {
      res.status(401).json({ error: 'QQ OneBot Access Token 校验失败' });
      return;
    }

    const body = req.body || {};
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

    const sendBackToQQ = async (replyText: string) => {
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
          ...(cfg.qq.accessToken ? { Authorization: `Bearer ${cfg.qq.accessToken}` } : {}),
        },
        body: JSON.stringify(payload),
      }).catch(() => undefined);
    };

    if (req.query.sync === '1') {
      const out = await ctx.orchestrator.handleUserMessage(`[来自QQ-${groupId ? `群${groupId}` : `私聊${userId}`}] ${cleanText}`, {
        source: 'remote',
      });
      await sendBackToQQ(out.reply);
      res.json({ ok: true, channel: 'qq', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
      return;
    }

    res.json({ ok: true, queued: true });
    void ctx.orchestrator
      .handleUserMessage(`[来自QQ-${groupId ? `群${groupId}` : `私聊${userId}`}] ${cleanText}`, { source: 'remote' })
      .then((out) => sendBackToQQ(out.reply))
      .catch(() => undefined);
  });

  // 3. WeChat / WeCom / Gewechat / Wechaty Bridge Inbound
  app.post('/api/remote/wechat/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.wechat?.enabled) {
      res.status(403).json({ error: '微信远程通道未开启' });
      return;
    }
    const reqToken = String(req.headers['x-timeheron-token'] || req.query.token || req.body?.token || '');
    const expected = cfg.wechat.token || cfg.inboundToken;
    if (expected && reqToken !== expected && reqToken !== cfg.inboundToken) {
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

    const out = await ctx.orchestrator.handleUserMessage(`[来自微信${sender ? `-${sender}` : ''}] ${text}`, {
      source: 'remote',
    });
    if (cfg.wechat.webhookUrl) {
      void ctx.tools.sendRemoteNotification('wechat', out.reply).catch(() => undefined);
    }
    res.json({ ok: true, channel: 'wechat', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
  });

  // 4. Feishu / Lark Event Subscription Webhook (handles url_verification + im.message.receive_v1)
  app.post('/api/remote/feishu/events', async (req, res) => {
    const body = req.body || {};
    // Feishu URL challenge handshake (must work immediately when saving Event URL in Feishu console)
    if (body.type === 'url_verification' && body.challenge) {
      res.json({ challenge: body.challenge });
      return;
    }

    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.feishu?.enabled) {
      res.status(403).json({ error: '飞书远程通道未开启' });
      return;
    }
    const incomingToken = body.header?.token || body.token || req.headers['x-timeheron-token'] || '';
    if (cfg.feishu.verificationToken && incomingToken !== cfg.feishu.verificationToken && incomingToken !== cfg.inboundToken) {
      res.status(401).json({ error: '飞书 Verification Token 校验失败' });
      return;
    }

    const eventId = body.header?.event_id || body.uuid || '';
    if (eventId && markEventSeen(`fs_${eventId}`)) {
      res.json({ ok: true, duplicate: true });
      return;
    }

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

    if (req.query.sync === '1') {
      const out = await ctx.orchestrator.handleUserMessage(`[来自飞书] ${text}`, { source: 'remote' });
      if (cfg.feishu.webhookUrl) {
        void ctx.tools.sendRemoteNotification('feishu', out.reply).catch(() => undefined);
      }
      res.json({ ok: true, channel: 'feishu', reply: out.reply, spawnedTaskIds: out.spawnedTaskIds });
      return;
    }

    // Feishu requires <3s HTTP 200 acknowledgement
    res.json({ ok: true, received: true });
    void ctx.orchestrator
      .handleUserMessage(`[来自飞书] ${text}`, { source: 'remote' })
      .then((out) => {
        if (cfg.feishu.webhookUrl) {
          return ctx.tools.sendRemoteNotification('feishu', out.reply);
        }
      })
      .catch(() => undefined);
  });

  // 5. Telegram Bot Webhook (inbound + automatic sendMessage reply)
  app.post('/api/remote/telegram/webhook', async (req, res) => {
    const cfg = ctx.llm.getConfig().remote;
    if (!cfg.enabled || !cfg.telegram?.enabled) {
      res.status(403).json({ error: 'Telegram 远程通道未开启' });
      return;
    }
    const secret = String(req.headers['x-telegram-bot-api-secret-token'] || req.query.token || '');
    if (cfg.inboundToken && secret && secret !== cfg.inboundToken) {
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

  // Serve built React frontend in production
  const webDist = path.join(ROOT_DIR, 'web', 'dist');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(webDist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.send('TimeHeron 后端服务已启动，请先运行 npm run build:web 或在开发模式访问 http://127.0.0.1:5173');
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`✨ TimeHeron (时间鹤) 私人 AI 助理已就绪: http://${HOST}:${PORT}`);
  });

  const shutdown = async () => {
    server.close();
    await kernel.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('TimeHeron 启动失败:', err);
  process.exit(1);
});
