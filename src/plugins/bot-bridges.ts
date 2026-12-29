import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import QRCode from 'qrcode';
import type { ApprovalRequest, ArtifactRecord, ImageAttachment, TaskRecord } from '../types.js';
import {
  answerTelegramCallbackQuery,
  clearBotTokenCache,
  computeFeishuWebhookSign,
  downloadTelegramFile,
  editTelegramMessageReplyMarkup,
  getQqAccessToken,
  sendFeishuAppMessage,
  sendQqOfficialMessage,
  sendTelegramDocument,
  sendTelegramMessage,
  sendTelegramPhoto,
  sendWeComAppMessage,
  splitTextIntoChunks,
  uploadAndSendFeishuFile,
} from '../utils/official-bots.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    bridges: BotBridgesService;
  }
}

export interface BotBridgesConfig {
  dataDir: string;
}

const ILINK_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
const ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const ILINK_CHANNEL_VERSION = '2.4.10';
const ILINK_CLIENT_VERSION_NUM = (2 << 16) | (4 << 8) | 10; // 132106
const ILINK_BOT_AGENT = 'TimeHeron/1.0.0';

const MAX_SEEN_MSG_IDS = 2000;
const STRICT_APPROVAL_CMD_RE = /^(批准|同意|驳回|拒绝)\s+#([A-Za-z0-9]{3,12})(?:\s+([\s\S]+))?$/;

function addToBoundedSet(set: Set<string>, id: string, maxSize = MAX_SEEN_MSG_IDS): boolean {
  if (!id) return false;
  if (set.has(id)) {
    // Refresh LRU recency
    set.delete(id);
    set.add(id);
    return true;
  }
  set.add(id);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return false;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // ignore disk errors
  }
}

function detectImageMime(buf: Buffer): { mimeType: string; ext: string } {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: 'image/png', ext: '.png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mimeType: 'image/webp', ext: '.webp' };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
    return { mimeType: 'image/gif', ext: '.gif' };
  }
  return { mimeType: 'image/jpeg', ext: '.jpg' };
}

function parseWechatAesKey(rawKey?: string): Buffer | null {
  if (!rawKey) return null;
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{32}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 16) return b64;
  if (b64.length === 32 && /^[0-9a-fA-F]{32}$/.test(b64.toString('ascii'))) {
    return Buffer.from(b64.toString('ascii'), 'hex');
  }
  return null;
}

async function downloadWechatCdnImage(
  uploadsDir: string,
  encryptQueryParam: string,
  rawAesKey?: string
): Promise<ImageAttachment | null> {
  try {
    const url = `${ILINK_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!resp.ok) return null;
    const rawBuf = Buffer.from(await resp.arrayBuffer());
    let finalBuf = rawBuf;
    const keyBuf = parseWechatAesKey(rawAesKey);
    if (keyBuf) {
      const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
      finalBuf = Buffer.concat([decipher.update(rawBuf), decipher.final()]);
    }
    const { mimeType, ext } = detectImageMime(finalBuf);
    fs.mkdirSync(uploadsDir, { recursive: true });
    const storedName = `${Date.now()}_wx_image${ext}`;
    const dest = path.join(uploadsDir, storedName);
    fs.writeFileSync(dest, finalBuf);
    return {
      name: `微信图片${ext}`,
      mimeType,
      url: `/api/uploads/${encodeURIComponent(storedName)}`,
      filePath: dest,
      size: finalBuf.length,
    };
  } catch {
    return null;
  }
}

function ensureTrailingSlash(u: string): string {
  return u.endsWith('/') ? u : `${u}/`;
}

function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf8').toString('base64');
}

function ilinkCommonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION_NUM),
  };
}

function ilinkAuthHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...ilinkCommonHeaders(),
  };
  if (token?.trim()) {
    h.Authorization = `Bearer ${token.trim()}`;
  }
  return h;
}

function ilinkBaseInfo() {
  return {
    channel_version: ILINK_CHANNEL_VERSION,
    bot_agent: ILINK_BOT_AGENT,
  };
}

interface QrLoginSession {
  qrcode: string;
  qrcodeUrl: string;
  qrcodeSvg: string;
  apiBaseUrl: string;
  status: 'wait' | 'scaned' | 'confirmed' | 'expired' | 'need_verifycode' | 'error';
  message: string;
  startedAt: number;
  pendingVerifyCode?: string;
  abort: AbortController;
}

interface RemotePersistedState {
  tgOffset: number;
  clawbotUpdatesBuf: string;
  updatedAt?: string;
}

export interface BridgeStatusSnapshot {
  wechatClawbot: {
    connected: boolean;
    running: boolean;
    botId: string;
    userId: string;
    lastError: string;
    qrSession: null | {
      status: QrLoginSession['status'];
      message: string;
      qrcodeUrl: string;
      qrcodeSvg: string;
    };
  };
  qqWebsocket: {
    running: boolean;
    connected: boolean;
    lastError: string;
  };
  telegramPolling: {
    running: boolean;
    lastError: string;
  };
}

export interface RemoteApprovalCommandResult {
  handled: boolean;
  replyText?: string;
  approved?: boolean;
  approvalId?: string;
  shortCode?: string;
}

export class BotBridgesService extends Service {
  static inject = ['llm', 'orchestrator', 'sentinel', 'tools'];

  private cursorPath: string;
  private remoteStatePath: string;
  private disposed = false;

  // WeChat ClawBot (Official iLink)
  private qrSession: QrLoginSession | null = null;
  private clawbotAbort: AbortController | null = null;
  private clawbotRunning = false;
  private clawbotSessionExpired = false;
  private clawbotExpiredToken = '';
  private clawbotLastError = '';
  private clawbotSeenMsgIds = new Set<string>();
  private clawbotUpdatesBuf = '';
  private clawbotConfigFingerprint = '';

  // QQ Official Bot WebSocket Gateway
  private qqWs: WebSocket | null = null;
  private qqHeartbeatTimer: NodeJS.Timeout | null = null;
  private qqReconnectTimer: NodeJS.Timeout | null = null;
  private qqRunning = false;
  private qqConnected = false;
  private qqLastSeq: number | null = null;
  private qqLastError = '';
  private qqSeenMsgIds = new Set<string>();
  private qqConfigFingerprint = '';

  // Telegram Official Long Polling
  private tgAbort: AbortController | null = null;
  private tgRunning = false;
  private tgOffset = 0;
  private tgLastError = '';
  private tgConfigFingerprint = '';
  private lastTgBotToken = '';

  constructor(ctx: Context, public pluginConfig: BotBridgesConfig) {
    super(ctx, 'bridges');
    this.cursorPath = path.join(pluginConfig.dataDir, 'clawbot_cursor.json');
    this.remoteStatePath = path.join(pluginConfig.dataDir, 'remote-state.json');
    this.loadRemoteState();
    ctx.effect(() => () => {
      this.disposed = true;
      this.stopAll();
    });
  }

  private loadRemoteState(): void {
    try {
      if (fs.existsSync(this.remoteStatePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.remoteStatePath, 'utf8')) as Partial<RemotePersistedState>;
        if (typeof parsed.tgOffset === 'number' && Number.isFinite(parsed.tgOffset) && parsed.tgOffset >= 0) {
          this.tgOffset = Math.floor(parsed.tgOffset);
        }
        if (typeof parsed.clawbotUpdatesBuf === 'string') {
          this.clawbotUpdatesBuf = parsed.clawbotUpdatesBuf;
        }
        return;
      }
    } catch {
      // fall through to legacy cursor file
    }

    // Legacy backwards-compatibility with clawbot_cursor.json
    try {
      if (fs.existsSync(this.cursorPath)) {
        const j = JSON.parse(fs.readFileSync(this.cursorPath, 'utf8')) as { buf?: string };
        this.clawbotUpdatesBuf = j.buf || '';
      }
    } catch {
      this.clawbotUpdatesBuf = '';
    }
  }

  private saveRemoteState(): void {
    const payload: RemotePersistedState = {
      tgOffset: this.tgOffset,
      clawbotUpdatesBuf: this.clawbotUpdatesBuf,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.remoteStatePath, payload);
  }

  private saveClawbotCursor(buf: string): void {
    this.clawbotUpdatesBuf = buf;
    this.saveRemoteState();
    writeJsonAtomic(this.cursorPath, { buf, updatedAt: new Date().toISOString() });
  }

  private saveTelegramOffset(offset: number): void {
    const next = Math.max(0, Math.floor(offset));
    if (next === this.tgOffset) return;
    this.tgOffset = next;
    this.saveRemoteState();
  }

  getStatus(): BridgeStatusSnapshot {
    const cfg = this.ctx.llm.getConfig().remote;
    const clawbotConnected = Boolean(cfg.wechat.clawbotToken) && !this.clawbotSessionExpired && this.clawbotRunning;
    return {
      wechatClawbot: {
        connected: clawbotConnected,
        running: this.clawbotRunning,
        botId: cfg.wechat.clawbotBotId || '',
        userId: cfg.wechat.clawbotUserId || '',
        lastError: this.clawbotLastError,
        qrSession: this.qrSession
          ? {
              status: this.qrSession.status,
              message: this.qrSession.message,
              qrcodeUrl: this.qrSession.qrcodeUrl,
              qrcodeSvg: this.qrSession.qrcodeSvg,
            }
          : null,
      },
      qqWebsocket: {
        running: this.qqRunning,
        connected: this.qqConnected,
        lastError: this.qqLastError,
      },
      telegramPolling: {
        running: this.tgRunning,
        lastError: this.tgLastError,
      },
    };
  }

  /**
   * Synchronize background long-lived connections with current AppConfig.
   * Detects token/appId/secret/enabled changes and cleanly restarts affected bridges.
   * Safe to call on boot and after every PUT /api/config.
   */
  syncBridges(): void {
    if (this.disposed) return;
    const cfg = this.ctx.llm.getConfig().remote;

    // 1. WeChat ClawBot Official iLink Long-Poll
    const wxToken = (cfg.wechat.clawbotToken || '').trim();
    if (wxToken && this.clawbotExpiredToken && wxToken !== this.clawbotExpiredToken) {
      this.clawbotSessionExpired = false;
      this.clawbotExpiredToken = '';
    }
    const wantClawbot =
      cfg.enabled &&
      cfg.wechat.enabled &&
      cfg.wechat.mode === 'clawbot' &&
      Boolean(wxToken) &&
      !(this.clawbotSessionExpired && wxToken === this.clawbotExpiredToken);
    const nextClawbotFp = [
      cfg.enabled,
      cfg.wechat.enabled,
      cfg.wechat.mode,
      cfg.wechat.clawbotBaseUrl || ILINK_DEFAULT_BASE_URL,
      wxToken,
      cfg.wechat.clawbotBotId || '',
    ].join('|');

    if (wantClawbot) {
      if (!this.clawbotRunning || this.clawbotConfigFingerprint !== nextClawbotFp) {
        this.clawbotConfigFingerprint = nextClawbotFp;
        this.startClawbotLoop();
      }
    } else {
      if (this.clawbotRunning) {
        this.stopClawbotLoop();
      }
      this.clawbotConfigFingerprint = '';
    }

    // 2. QQ Official Bot WebSocket Gateway
    const wantQqWs =
      cfg.enabled &&
      cfg.qq.enabled &&
      cfg.qq.mode === 'official' &&
      (cfg.qq.transport ?? 'websocket') === 'websocket' &&
      Boolean(cfg.qq.appId && cfg.qq.clientSecret);
    const nextQqFp = [
      cfg.enabled,
      cfg.qq.enabled,
      cfg.qq.mode,
      cfg.qq.transport ?? 'websocket',
      cfg.qq.appId || '',
      cfg.qq.clientSecret || '',
      Boolean(cfg.qq.sandbox),
    ].join('|');

    if (wantQqWs) {
      if (!this.qqRunning || this.qqConfigFingerprint !== nextQqFp) {
        if (this.qqConfigFingerprint && this.qqConfigFingerprint !== nextQqFp) {
          clearBotTokenCache('qq:');
        }
        this.qqConfigFingerprint = nextQqFp;
        this.startQqWebsocket();
      }
    } else {
      if (this.qqRunning) {
        this.stopQqWebsocket();
      }
      this.qqConfigFingerprint = '';
    }

    // 3. Telegram Official getUpdates Long-Poll
    const tgToken = (cfg.telegram.botToken || '').trim();
    const wantTgPoll =
      cfg.enabled &&
      cfg.telegram.enabled &&
      (cfg.telegram.transport ?? 'polling') === 'polling' &&
      Boolean(tgToken);
    const nextTgFp = [
      cfg.enabled,
      cfg.telegram.enabled,
      cfg.telegram.transport ?? 'polling',
      tgToken,
      cfg.telegram.chatId || '',
    ].join('|');

    if (wantTgPoll) {
      if (this.lastTgBotToken && this.lastTgBotToken !== tgToken) {
        // Switched to a different Telegram bot token -> reset offset so new bot does not skip updates
        this.tgOffset = 0;
        this.saveRemoteState();
      }
      this.lastTgBotToken = tgToken;
      if (!this.tgRunning || this.tgConfigFingerprint !== nextTgFp) {
        this.tgConfigFingerprint = nextTgFp;
        this.startTelegramPolling();
      }
    } else {
      if (this.tgRunning) {
        this.stopTelegramPolling();
      }
      this.tgConfigFingerprint = '';
    }
  }

  stopAll(): void {
    if (this.qrSession) {
      this.qrSession.abort.abort();
      this.qrSession = null;
    }
    this.stopClawbotLoop();
    this.stopQqWebsocket();
    this.stopTelegramPolling();
  }

  // ==========================================================================
  // FEAT-1: Remote Approval Loop & Rich Task Completion Push
  // ==========================================================================

  /**
   * Strictly intercept inbound remote approval commands (`批准 #1001` / `同意 #1001` / `驳回 #1001` / `拒绝 #1001`).
   * Requires ALL THREE conditions to prevent accidental approval during casual chat:
   * 1. Sender is authorized (in allowlist or bound owner)
   * 2. Message starts strictly with `批准|同意|驳回|拒绝 #<shortCode>`
   * 3. A matching PENDING approval exists for that exact shortCode
   */
  tryHandleRemoteApprovalCommand(
    rawText: string,
    opts: {
      channel: 'wechat' | 'qq' | 'feishu' | 'telegram';
      senderId?: string;
      isAuthorizedSender: boolean;
    }
  ): RemoteApprovalCommandResult {
    const trimmed = String(rawText || '').trim();
    const match = trimmed.match(STRICT_APPROVAL_CMD_RE);
    if (!match) {
      return { handled: false };
    }
    if (!opts.isAuthorizedSender) {
      return { handled: false };
    }

    const verb = match[1];
    const shortCode = match[2];
    const noteTail = (match[3] || '').trim();
    const approved = verb === '批准' || verb === '同意';
    const note = `通过 ${opts.channel} 远程${approved ? '批准' : '驳回'}${opts.senderId ? ` (${opts.senderId})` : ''}${noteTail ? `：${noteTail}` : ''}`;

    // Verify a matching pending approval exists BEFORE consuming the message
    const pendingList = this.ctx.sentinel.listApprovals().filter((a) => a.status === 'pending');
    const matchedPending = pendingList.find(
      (a) => a.shortCode && a.shortCode.toLowerCase() === shortCode.toLowerCase()
    );
    if (!matchedPending) {
      return { handled: false };
    }

    let resolved: ApprovalRequest | null = null;
    const sentinelAny = this.ctx.sentinel as any;
    if (typeof sentinelAny.resolveApprovalByShortCode === 'function') {
      const res = sentinelAny.resolveApprovalByShortCode(shortCode, approved, note) as {
        ok?: boolean;
        approval?: ApprovalRequest;
      };
      if (res?.ok && res.approval) {
        resolved = res.approval;
      }
    }
    if (!resolved) {
      resolved = this.ctx.sentinel.resolveApproval(matchedPending.id, approved, note);
    }
    if (!resolved) {
      return { handled: false };
    }

    const replyText = approved
      ? `✅ 已批准审批 #${shortCode}：${resolved.actionSummary}`
      : `❌ 已驳回审批 #${shortCode}：${resolved.actionSummary}`;

    return {
      handled: true,
      replyText,
      approved,
      approvalId: resolved.id,
      shortCode,
    };
  }

  private formatApprovalMessage(apr: ApprovalRequest, includeReplyHint: boolean): string {
    const codeTag = apr.shortCode ? ` [#${apr.shortCode}]` : '';
    const lines: string[] = [`🟡 TimeHeron 敏感操作待确认${codeTag}`];
    if (apr.taskTitle) {
      lines.push(`任务：${apr.taskTitle}`);
    }
    lines.push(`操作：${apr.actionSummary}`);
    if (apr.taintReason) {
      lines.push(`⚠️ 安全污点警示：${apr.taintReason}`);
    }
    if (apr.diffPreview) {
      const diffExcerpt = apr.diffPreview.length > 900 ? `${apr.diffPreview.slice(0, 900)}\n...(Diff 过长已截断)` : apr.diffPreview;
      lines.push(`变更预览：\n${diffExcerpt}`);
    }
    if (includeReplyHint) {
      if (apr.shortCode) {
        lines.push(`\n请直接回复「批准 #${apr.shortCode}」放行，或回复「驳回 #${apr.shortCode}」拒绝。`);
      } else {
        lines.push(`\n请前往 TimeHeron 网页端右侧抽屉点击确认或驳回。`);
      }
    }
    return lines.join('\n');
  }

  /**
   * Push a newly created yellow-tier ApprovalRequest to all enabled & connected mobile channels.
   * Telegram receives native Inline Keyboard buttons (`approve:<id>` / `reject:<id>`).
   */
  async pushApprovalRequest(apr: ApprovalRequest): Promise<Record<string, string>> {
    const cfg = this.ctx.llm.getConfig().remote;
    if (!cfg.enabled) return {};

    const out: Record<string, string> = {};
    const tgText = this.formatApprovalMessage(apr, false);
    const textWithHint = this.formatApprovalMessage(apr, true);

    // 1. Telegram (with native Inline Keyboard)
    if (cfg.telegram.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
      const res = await sendTelegramMessage({
        botToken: cfg.telegram.botToken,
        chatId: cfg.telegram.chatId,
        text: tgText,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: '✅ 批准', callback_data: `approve:${apr.id}` },
              { text: '❌ 驳回', callback_data: `reject:${apr.id}` },
            ],
          ],
        },
      });
      if (!res.ok) {
        this.tgLastError = res.error || 'Telegram 推送审批失败';
        console.warn('[BotBridges/Telegram] pushApprovalRequest failed:', res.error);
      }
      out.telegram = res.ok ? 'sent' : res.error || 'error';
    }

    // 2. WeChat
    if (cfg.wechat?.enabled) {
      out.wechat = await this.sendWechatChannelText(textWithHint);
    }

    // 3. QQ
    if (cfg.qq?.enabled) {
      out.qq = await this.sendQqChannelText(textWithHint);
    }

    // 4. Feishu
    if (cfg.feishu?.enabled) {
      out.feishu = await this.sendFeishuChannelText(textWithHint);
    }

    // 5. OpenClaw
    if (cfg.openclaw?.enabled && cfg.openclaw.webhookUrl) {
      out.openclaw = await this.sendOpenclawWebhook(textWithHint, { event: 'approval_created', approval: apr });
    }

    return out;
  }

  /**
   * Push full task completion summary + artifacts to all enabled mobile channels.
   * - Telegram / Feishu App: directly sends artifact files/photos (`sendDocument`/`sendPhoto` or Feishu file/image API).
   * - WeChat / QQ: sends segmented full report (never arbitrarily truncated to 300 chars) + artifact access note.
   */
  async pushTaskCompletion(task: TaskRecord): Promise<Record<string, string>> {
    if (task.source !== 'remote') return {};
    const cfg = this.ctx.llm.getConfig().remote;
    if (!cfg.enabled) return {};

    const out: Record<string, string> = {};
    const statusLabel =
      task.status === 'completed'
        ? '✅ 任务完成'
        : task.status === 'failed'
          ? '⚠️ 任务未达标'
          : '🛑 任务已取消';
    const rawSummary = (task.summary || task.error || task.currentAction || '已完成处理').trim();
    const boundedSummary = rawSummary.length > 10_000 ? `${rawSummary.slice(0, 10_000)}\n...(正文过长，完整内容请查看成品文件或网页端)` : rawSummary;
    const artifacts = (task.artifacts || []).filter((a) => Boolean(a));
    // Never broadcast partial/unverified artifacts on failed or cancelled tasks!
    const safeArtifacts = task.status === 'completed' ? artifacts : [];
    const existingArtifacts = safeArtifacts.filter((a) => a.filePath && fs.existsSync(a.filePath));

    const artListLines =
      safeArtifacts.length > 0
        ? `\n\n📎 已产出 ${safeArtifacts.length} 个成品文件：\n${safeArtifacts.map((a) => `- 《${a.title}》 (${a.relativePath})`).join('\n')}`
        : '';

    const fullHeaderAndBody = `${statusLabel} · ${task.title}\n\n${boundedSummary}${artListLines}`;

    // 1. Telegram: chunked summary + native sendPhoto / sendDocument for artifacts
    if (cfg.telegram.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
      const textRes = await sendTelegramMessage({
        botToken: cfg.telegram.botToken,
        chatId: cfg.telegram.chatId,
        text: fullHeaderAndBody,
      });
      if (!textRes.ok) {
        this.tgLastError = textRes.error || 'Telegram 推送任务完成失败';
        console.warn('[BotBridges/Telegram] pushTaskCompletion text failed:', textRes.error);
        out.telegram = textRes.error || 'error';
      } else {
        let filesSent = 0;
        const fileErrors: string[] = [];
        for (const art of existingArtifacts.slice(0, 5)) {
          const isImg = art.kind === 'image' || /\.(png|jpe?g|webp|gif)$/i.test(art.filePath);
          const fRes = isImg
            ? await sendTelegramPhoto({
                botToken: cfg.telegram.botToken,
                chatId: cfg.telegram.chatId,
                filePath: art.filePath,
                filename: path.basename(art.filePath),
                caption: `🖼️ ${art.title}`,
              })
            : await sendTelegramDocument({
                botToken: cfg.telegram.botToken,
                chatId: cfg.telegram.chatId,
                filePath: art.filePath,
                filename: path.basename(art.filePath),
                caption: `📄 ${art.title}`,
              });
          if (fRes.ok) filesSent += 1;
          else if (fRes.error) fileErrors.push(fRes.error);
        }
        out.telegram = fileErrors.length > 0 ? `sent_text_files_partial(${filesSent}/${existingArtifacts.length})` : filesSent > 0 ? `sent_with_${filesSent}_files` : 'sent';
      }
    }

    // 2. Feishu: chunked summary + native file/image upload when in app mode
    if (cfg.feishu?.enabled) {
      const fsTextRes = await this.sendFeishuChannelText(fullHeaderAndBody);
      if (
        cfg.feishu.mode === 'app' &&
        cfg.feishu.appId &&
        cfg.feishu.appSecret &&
        cfg.feishu.defaultReceiveId &&
        existingArtifacts.length > 0
      ) {
        let filesSent = 0;
        for (const art of existingArtifacts.slice(0, 5)) {
          const isImg = art.kind === 'image' || /\.(png|jpe?g|webp|gif)$/i.test(art.filePath);
          const fRes = await uploadAndSendFeishuFile({
            appId: cfg.feishu.appId,
            appSecret: cfg.feishu.appSecret,
            receiveId: cfg.feishu.defaultReceiveId,
            receiveIdType: cfg.feishu.defaultReceiveIdType || 'open_id',
            filePath: art.filePath,
            filename: path.basename(art.filePath),
            isImage: isImg,
          });
          if (fRes.ok) filesSent += 1;
        }
        out.feishu = filesSent > 0 ? `${fsTextRes}_with_${filesSent}_files` : fsTextRes;
      } else {
        out.feishu = fsTextRes;
      }
    }

    // 3. WeChat: segmented full report + readable text artifact excerpt + clear access instructions
    if (cfg.wechat?.enabled) {
      const wxReport = this.buildSegmentedReportWithArtifacts(statusLabel, task.title, boundedSummary, safeArtifacts);
      out.wechat = await this.sendWechatChannelText(wxReport);
    }

    // 4. QQ: segmented full report + artifact access instructions
    if (cfg.qq?.enabled) {
      const qqReport = this.buildSegmentedReportWithArtifacts(statusLabel, task.title, boundedSummary, safeArtifacts);
      out.qq = await this.sendQqChannelText(qqReport);
    }

    // 5. OpenClaw
    if (cfg.openclaw?.enabled && cfg.openclaw.webhookUrl) {
      out.openclaw = await this.sendOpenclawWebhook(fullHeaderAndBody, {
        event: 'task_completed',
        taskId: task.id,
        status: task.status,
        artifacts: safeArtifacts.map((a) => ({ id: a.id, title: a.title, kind: a.kind, relativePath: a.relativePath })),
      });
    }

    return out;
  }

  private buildSegmentedReportWithArtifacts(
    statusLabel: string,
    title: string,
    summary: string,
    artifacts: ArtifactRecord[]
  ): string {
    const parts: string[] = [`${statusLabel} · ${title}`, summary];

    // If there's a primary markdown/text artifact whose content adds detail beyond summary, include a clean excerpt
    const textArt = artifacts.find(
      (a) => (a.kind === 'markdown' || a.kind === 'text' || a.kind === 'csv') && a.filePath && fs.existsSync(a.filePath)
    );
    if (textArt) {
      try {
        const content = fs.readFileSync(textArt.filePath, 'utf8').trim();
        if (content && content.length > summary.length + 120) {
          const excerpt = content.length > 4800 ? `${content.slice(0, 4800)}\n...(完整报告共 ${content.length} 字)` : content;
          parts.push(`--- 成品报告正文《${textArt.title}》 ---\n${excerpt}`);
        }
      } catch {
        // ignore unreadable artifact
      }
    }

    if (artifacts.length > 0) {
      const accessLines = artifacts.map((a) => `- 《${a.title}》：本地路径 ${a.relativePath}`).join('\n');
      parts.push(`📎 成品文件访问说明：\n${accessLines}\n可在 TimeHeron 网页端右侧「任务与成品」抽屉直接预览或下载完整文件。`);
    }
    return parts.join('\n\n');
  }

  private async sendWechatChannelText(text: string): Promise<string> {
    const cfg = this.ctx.llm.getConfig().remote;
    const wx = cfg.wechat;
    try {
      if (wx.mode === 'clawbot') {
        const res = await this.sendWechatClawbotLongText(text);
        return res.ok ? 'sent' : res.detail || 'clawbot_not_connected';
      }
      if (wx.mode === 'wecom_app' && wx.corpId && wx.corpSecret && wx.agentId) {
        const chunks = splitTextIntoChunks(text, 1800);
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const r = await sendWeComAppMessage({
            corpId: wx.corpId,
            corpSecret: wx.corpSecret,
            agentId: wx.agentId,
            toUser: wx.defaultToUser || '@all',
            content: `${prefix}${chunks[i]}`,
          });
          if (!r.ok) return `error_${r.errcode ?? r.status}`;
        }
        return 'sent';
      }
      if (wx.webhookUrl) {
        const chunks = splitTextIntoChunks(text, 1800);
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const content = `${prefix}${chunks[i]}`;
          const payload =
            wx.mode === 'wecom_webhook'
              ? { msgtype: 'text', text: { content } }
              : { source: 'timeheron', mode: wx.mode, text: content, token: wx.token || undefined, timestamp: new Date().toISOString() };
          const r = await fetch(wx.webhookUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(wx.token ? { 'x-timeheron-token': wx.token } : {}),
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) return `error_${r.status}`;
        }
        return 'sent';
      }
      return 'not_configured';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async sendQqChannelText(text: string): Promise<string> {
    const qq = this.ctx.llm.getConfig().remote.qq;
    try {
      const chunks = splitTextIntoChunks(text, 1500);
      if (qq.mode === 'official' && qq.appId && qq.clientSecret && qq.defaultOpenid) {
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const r = await sendQqOfficialMessage({
            appId: qq.appId,
            clientSecret: qq.clientSecret,
            sandbox: qq.sandbox,
            targetType: qq.targetType === 'group' ? 'group' : 'c2c',
            openid: qq.defaultOpenid,
            content: `${prefix}${chunks[i]}`,
          });
          if (!r.ok) return `error_${r.status}`;
        }
        return 'sent';
      }
      if (qq.mode === 'onebot' && qq.onebotApiUrl && qq.targetId) {
        const apiBase = qq.onebotApiUrl.replace(/\/+$/, '');
        const isGroup = qq.targetType === 'group';
        const endpoint = isGroup ? `${apiBase}/send_group_msg` : `${apiBase}/send_private_msg`;
        const onebotToken = qq.onebotAccessToken || qq.accessToken;
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const msgContent = `${prefix}${chunks[i]}`;
          const payload = isGroup
            ? { group_id: Number(qq.targetId) || qq.targetId, message: msgContent }
            : { user_id: Number(qq.targetId) || qq.targetId, message: msgContent };
          const r = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(onebotToken ? { Authorization: `Bearer ${onebotToken}` } : {}),
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) return `error_${r.status}`;
        }
        return 'sent';
      }
      return 'not_configured';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async sendFeishuChannelText(text: string): Promise<string> {
    const fsCfg = this.ctx.llm.getConfig().remote.feishu;
    try {
      const chunks = splitTextIntoChunks(text, 3500);
      if (fsCfg.mode === 'app' && fsCfg.appId && fsCfg.appSecret && fsCfg.defaultReceiveId) {
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const r = await sendFeishuAppMessage(
            fsCfg.appId,
            fsCfg.appSecret,
            fsCfg.defaultReceiveId,
            fsCfg.defaultReceiveIdType || 'open_id',
            `${prefix}${chunks[i]}`
          );
          if (!r.ok) return `error_${r.status}`;
        }
        return 'sent';
      }
      if (fsCfg.webhookUrl) {
        for (let i = 0; i < chunks.length; i++) {
          const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
          const payload: Record<string, unknown> = { msg_type: 'text', content: { text: `${prefix}${chunks[i]}` } };
          if (fsCfg.signSecret) {
            const timestamp = String(Math.floor(Date.now() / 1000));
            payload.timestamp = timestamp;
            payload.sign = computeFeishuWebhookSign(timestamp, fsCfg.signSecret);
          }
          const r = await fetch(fsCfg.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) return `error_${r.status}`;
        }
        return 'sent';
      }
      return 'not_configured';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async sendOpenclawWebhook(text: string, extra?: Record<string, unknown>): Promise<string> {
    const oc = this.ctx.llm.getConfig().remote.openclaw;
    try {
      const r = await fetch(oc.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(oc.secret ? { 'x-timeheron-secret': oc.secret, 'x-muse-secret': oc.secret } : {}),
        },
        body: JSON.stringify({ source: 'timeheron', text, ...(extra || {}), timestamp: new Date().toISOString() }),
        signal: AbortSignal.timeout(15_000),
      });
      return r.ok ? 'sent' : `error_${r.status}`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  // ==========================================================================
  // 1. WeChat ClawBot Official iLink Protocol (QR Login + getupdates + sendmessage)
  // ==========================================================================

  async startWechatQrLogin(): Promise<{
    ok: boolean;
    qrcodeUrl?: string;
    qrcodeSvg?: string;
    status?: string;
    message?: string;
    error?: string;
  }> {
    if (this.qrSession) {
      this.qrSession.abort.abort();
      this.qrSession = null;
    }

    const cfg = this.ctx.llm.getConfig().remote;
    const localTokens = cfg.wechat.clawbotToken ? [cfg.wechat.clawbotToken] : [];

    try {
      const url = new URL('ilink/bot/get_bot_qrcode?bot_type=3', ensureTrailingSlash(ILINK_DEFAULT_BASE_URL));
      const resp = await fetch(url.toString(), {
        method: 'POST',
        headers: ilinkAuthHeaders(),
        body: JSON.stringify({ local_token_list: localTokens }),
        signal: AbortSignal.timeout(15_000),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        throw new Error(`微信 iLink 获取二维码失败 (${resp.status}): ${rawText.slice(0, 160)}`);
      }
      const data = JSON.parse(rawText) as { qrcode?: string; qrcode_img_content?: string };
      if (!data.qrcode || !data.qrcode_img_content) {
        throw new Error(`微信 iLink 返回二维码为空: ${rawText.slice(0, 160)}`);
      }

      const qrcodeSvg = await QRCode.toString(data.qrcode_img_content, {
        type: 'svg',
        margin: 1,
        width: 220,
        color: { dark: '#1C1A17', light: '#FFFFFF' },
      });

      const session: QrLoginSession = {
        qrcode: data.qrcode,
        qrcodeUrl: data.qrcode_img_content,
        qrcodeSvg,
        apiBaseUrl: ILINK_DEFAULT_BASE_URL,
        status: 'wait',
        message: '请打开手机微信扫一扫，点击确认即可绑定个人微信',
        startedAt: Date.now(),
        abort: new AbortController(),
      };
      this.qrSession = session;
      void this.pollQrSessionLoop(session);

      return {
        ok: true,
        qrcodeUrl: session.qrcodeUrl,
        qrcodeSvg: session.qrcodeSvg,
        status: session.status,
        message: session.message,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  submitWechatVerifyCode(code: string): boolean {
    if (!this.qrSession) return false;
    this.qrSession.pendingVerifyCode = code.trim();
    this.qrSession.message = '正在提交安全验证码…';
    return true;
  }

  disconnectWechatClawbot(): void {
    if (this.qrSession) {
      this.qrSession.abort.abort();
      this.qrSession = null;
    }
    this.stopClawbotLoop();
    this.clawbotSessionExpired = false;
    this.clawbotExpiredToken = '';
    this.clawbotLastError = '';
    this.clawbotConfigFingerprint = '';
    const cur = this.ctx.llm.getConfig().remote;
    this.ctx.llm.updateConfig({
      remote: {
        ...cur,
        wechat: {
          ...cur.wechat,
          clawbotToken: '',
          clawbotBotId: '',
          clawbotUserId: '',
          clawbotLastContextToken: '',
        },
      },
    });
    this.saveClawbotCursor('');
  }

  private markClawbotSessionExpired(token: string, detail?: string): void {
    this.clawbotSessionExpired = true;
    this.clawbotExpiredToken = token;
    this.clawbotLastError = detail || '微信登录会话已过期（errcode=-14），已自动停止轮询，请重新扫码绑定';
    this.stopClawbotLoop();
  }

  private async pollQrSessionLoop(session: QrLoginSession): Promise<void> {
    const maxDurationMs = 5 * 60_000;
    while (!session.abort.signal.aborted && !this.disposed && Date.now() - session.startedAt < maxDurationMs) {
      try {
        let ep = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrcode)}`;
        if (session.pendingVerifyCode) {
          ep += `&verify_code=${encodeURIComponent(session.pendingVerifyCode)}`;
          session.pendingVerifyCode = undefined;
        }
        const url = new URL(ep, ensureTrailingSlash(session.apiBaseUrl));
        const res = await fetch(url.toString(), {
          method: 'GET',
          headers: ilinkCommonHeaders(),
          signal: AbortSignal.any([session.abort.signal, AbortSignal.timeout(35_000)]),
        });
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        const st = (await res.json()) as {
          status?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          baseurl?: string;
          ilink_user_id?: string;
          redirect_host?: string;
        };

        if (st.status === 'scaned') {
          session.status = 'scaned';
          session.message = '已扫码！请在手机微信上点击「确认登录」';
        } else if (st.status === 'scaned_but_redirect' && st.redirect_host) {
          session.status = 'scaned';
          session.apiBaseUrl = st.redirect_host.startsWith('http') ? st.redirect_host : `https://${st.redirect_host}`;
          session.message = '已扫码！正在确认绑定节点…';
        } else if (st.status === 'need_verifycode') {
          session.status = 'need_verifycode';
          session.message = '微信要求输入配对验证码，请查看手机微信提示并输入';
          await new Promise((r) => setTimeout(r, 1500));
        } else if (st.status === 'confirmed' || st.status === 'binded_redirect') {
          session.status = 'confirmed';
          session.message = '微信 ClawBot 绑定成功！后台长轮询已自动启动';
          this.clawbotSessionExpired = false;
          this.clawbotExpiredToken = '';
          this.clawbotLastError = '';
          const cur = this.ctx.llm.getConfig().remote;
          this.ctx.llm.updateConfig({
            remote: {
              ...cur,
              enabled: true,
              wechat: {
                ...cur.wechat,
                enabled: true,
                mode: 'clawbot',
                clawbotBaseUrl: st.baseurl || session.apiBaseUrl || ILINK_DEFAULT_BASE_URL,
                clawbotToken: st.bot_token || cur.wechat.clawbotToken || '',
                clawbotBotId: st.ilink_bot_id || cur.wechat.clawbotBotId || '',
                clawbotUserId: st.ilink_user_id || cur.wechat.clawbotUserId || '',
              },
            },
          });
          this.stopClawbotLoop();
          this.clawbotConfigFingerprint = '';
          this.syncBridges();
          setTimeout(() => {
            if (this.qrSession === session) this.qrSession = null;
          }, 5000);
          return;
        } else if (st.status === 'expired') {
          session.status = 'expired';
          session.message = '二维码已过期，请点击重新获取';
          return;
        }
      } catch {
        if (session.abort.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (!session.abort.signal.aborted && session.status !== 'confirmed') {
      session.status = 'expired';
      session.message = '二维码已超时过期，请重新点击扫码登录';
    }
  }

  async sendWechatClawbotLongText(
    text: string,
    toUserId?: string,
    contextToken?: string
  ): Promise<{ ok: boolean; detail?: string }> {
    const chunks = splitTextIntoChunks(text, 1800);
    for (let i = 0; i < chunks.length; i++) {
      const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
      const res = await this.sendWechatClawbotText(`${prefix}${chunks[i]}`, toUserId, contextToken);
      if (!res.ok) return res;
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 260));
      }
    }
    return { ok: true };
  }

  async sendWechatClawbotText(
    text: string,
    toUserId?: string,
    contextToken?: string
  ): Promise<{ ok: boolean; detail?: string }> {
    const wx = this.ctx.llm.getConfig().remote.wechat;
    const token = wx.clawbotToken?.trim();
    const targetUser = toUserId || wx.clawbotUserId || '';
    const ctxTok = contextToken || wx.clawbotLastContextToken || '';
    if (!token || !targetUser || this.clawbotSessionExpired) {
      return {
        ok: false,
        detail: this.clawbotSessionExpired
          ? this.clawbotLastError || '微信登录会话已过期（errcode=-14），请重新扫码绑定'
          : '尚未完成微信 ClawBot 扫码绑定，或暂无可回复的会话用户',
      };
    }
    const baseUrl = wx.clawbotBaseUrl || ILINK_DEFAULT_BASE_URL;
    const url = new URL('ilink/bot/sendmessage', ensureTrailingSlash(baseUrl));
    const payload = {
      msg: {
        from_user_id: '',
        to_user_id: targetUser,
        client_id: `timeheron-${crypto.randomUUID()}`,
        message_type: 2, // BOT
        message_state: 2, // FINISH
        item_list: [{ type: 1, text_item: { text } }],
        ...(ctxTok ? { context_token: ctxTok } : {}),
      },
      base_info: ilinkBaseInfo(),
    };
    const resp = await fetch(url.toString(), {
      method: 'POST',
      headers: ilinkAuthHeaders(token),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const raw = await resp.text().catch(() => '');
    if (!resp.ok) return { ok: false, detail: `HTTP ${resp.status}: ${raw.slice(0, 120)}` };
    try {
      const parsed = JSON.parse(raw) as { ret?: number; errcode?: number; errmsg?: string };
      if (parsed.errcode === -14 || parsed.ret === -14) {
        this.markClawbotSessionExpired(token);
        return { ok: false, detail: this.clawbotLastError };
      }
      if (parsed.ret && parsed.ret !== 0) {
        return { ok: false, detail: `ret=${parsed.ret} ${parsed.errmsg || ''}` };
      }
      if (parsed.errcode && parsed.errcode !== 0) {
        return { ok: false, detail: `errcode=${parsed.errcode} ${parsed.errmsg || ''}` };
      }
    } catch {
      // empty/non-json 200 is ok
    }
    return { ok: true };
  }

  private startClawbotLoop(): void {
    this.stopClawbotLoop();
    const abort = new AbortController();
    this.clawbotAbort = abort;
    this.clawbotRunning = true;
    this.clawbotSessionExpired = false;
    this.clawbotLastError = '';
    void this.runClawbotPollLoop(abort);
  }

  private stopClawbotLoop(): void {
    this.clawbotRunning = false;
    if (this.clawbotAbort) {
      this.clawbotAbort.abort();
      this.clawbotAbort = null;
    }
  }

  private async runClawbotPollLoop(abort: AbortController): Promise<void> {
    let backoffMs = 1500;
    while (!abort.signal.aborted && !this.disposed) {
      const cfg = this.ctx.llm.getConfig().remote;
      const wx = cfg.wechat;
      const token = (wx.clawbotToken || '').trim();
      if (!cfg.enabled || !wx.enabled || wx.mode !== 'clawbot' || !token) {
        this.clawbotRunning = false;
        return;
      }
      const baseUrl = wx.clawbotBaseUrl || ILINK_DEFAULT_BASE_URL;
      try {
        const url = new URL('ilink/bot/getupdates', ensureTrailingSlash(baseUrl));
        const resp = await fetch(url.toString(), {
          method: 'POST',
          headers: ilinkAuthHeaders(token),
          body: JSON.stringify({
            get_updates_buf: this.clawbotUpdatesBuf,
            base_info: ilinkBaseInfo(),
          }),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(40_000)]),
        });
        const raw = await resp.text();
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}: ${raw.slice(0, 120)}`);
        }
        const data = JSON.parse(raw) as {
          ret?: number;
          errcode?: number;
          errmsg?: string;
          get_updates_buf?: string;
          msgs?: Array<{
            message_id?: string | number;
            from_user_id?: string;
            message_type?: number;
            context_token?: string;
            item_list?: Array<{
              type?: number;
              text_item?: { text?: string };
              voice_item?: { text?: string };
              image_item?: {
                aeskey?: string;
                media?: { encrypt_query_param?: string; aes_key?: string };
              };
            }>;
          }>;
        };

        // P1-16: On errcode === -14 (session expired), immediately disconnect & stop polling (no fake green online!)
        if (data.errcode === -14 || data.ret === -14) {
          this.markClawbotSessionExpired(token);
          return;
        }
        this.clawbotSessionExpired = false;
        this.clawbotLastError = '';
        backoffMs = 1500;

        if (typeof data.get_updates_buf === 'string' && data.get_updates_buf) {
          this.saveClawbotCursor(data.get_updates_buf);
        }

        for (const msg of data.msgs || []) {
          // Only handle user messages (message_type === 1)
          if (msg.message_type !== 1) continue;
          const mid = String(msg.message_id || '');
          if (mid && addToBoundedSet(this.clawbotSeenMsgIds, mid, MAX_SEEN_MSG_IDS)) continue;

          const fromUser = String(msg.from_user_id || '');
          if (wx.allowedSenders.length > 0 && fromUser && !wx.allowedSenders.includes(fromUser)) {
            continue;
          }
          const textParts = (msg.item_list || [])
            .map((it) => (it.type === 1 ? it.text_item?.text : it.type === 3 ? it.voice_item?.text : ''))
            .filter(Boolean);
          const text = textParts.join('\n').trim();

          if (msg.context_token) {
            const latest = this.ctx.llm.getConfig().remote;
            this.ctx.llm.updateConfig({
              remote: {
                ...latest,
                wechat: {
                  ...latest.wechat,
                  clawbotUserId: fromUser || latest.wechat.clawbotUserId,
                  clawbotLastContextToken: msg.context_token,
                },
              },
            });
          }

          // FEAT-1: Strict approval command intercept BEFORE invoking Boss LLM
          if (text) {
            const isAuthorizedForApproval = Boolean(
              fromUser &&
                (wx.allowedSenders.length > 0
                  ? wx.allowedSenders.includes(fromUser)
                  : Boolean(wx.clawbotUserId && fromUser === wx.clawbotUserId))
            );
            const aprResult = this.tryHandleRemoteApprovalCommand(text, {
              channel: 'wechat',
              senderId: fromUser,
              isAuthorizedSender: isAuthorizedForApproval,
            });
            if (aprResult.handled) {
              if (aprResult.replyText) {
                void this.sendWechatClawbotText(aprResult.replyText, fromUser, msg.context_token).catch((e) => {
                  this.clawbotLastError = e instanceof Error ? e.message : String(e);
                });
              }
              continue;
            }
          }

          const wxImages: ImageAttachment[] = [];
          const uploadsDir = path.join(this.pluginConfig.dataDir, 'uploads');
          for (const it of msg.item_list || []) {
            if (it.type === 2 && it.image_item?.media?.encrypt_query_param) {
              const keyStr = it.image_item.aeskey || it.image_item.media.aes_key;
              const img = await downloadWechatCdnImage(uploadsDir, it.image_item.media.encrypt_query_param, keyStr);
              if (img) wxImages.push(img);
            }
          }
          if (!text && wxImages.length === 0) continue;

          const promptMsg = text ? `[来自个人微信] ${text}` : '[来自个人微信] 请帮我看看这张图片。';
          void this.ctx.orchestrator
            .handleUserMessage(promptMsg, {
              source: 'remote',
              ...(wxImages.length > 0 ? { images: wxImages } : {}),
            })
            .then((out) => this.sendWechatClawbotLongText(out.reply, fromUser, msg.context_token))
            .then((res) => {
              if (!res.ok && res.detail) {
                this.clawbotLastError = res.detail;
                console.warn('[BotBridges/WeChat] send reply failed:', res.detail);
              }
            })
            .catch((err) => {
              this.clawbotLastError = err instanceof Error ? err.message : String(err);
              console.warn('[BotBridges/WeChat] handle message failed:', err);
            });
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (!isTimeout) {
          this.clawbotLastError = err instanceof Error ? err.message : String(err);
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    }
  }

  // ==========================================================================
  // 2. QQ Official Bot Zero-Tunnel WebSocket Gateway (api.sgroup.qq.com/gateway/bot)
  // ==========================================================================

  private startQqWebsocket(): void {
    this.stopQqWebsocket();
    this.qqRunning = true;
    this.qqLastError = '';
    void this.connectQqWebsocket(1500);
  }

  private stopQqWebsocket(): void {
    this.qqRunning = false;
    this.qqConnected = false;
    if (this.qqHeartbeatTimer) {
      clearInterval(this.qqHeartbeatTimer);
      this.qqHeartbeatTimer = null;
    }
    if (this.qqReconnectTimer) {
      clearTimeout(this.qqReconnectTimer);
      this.qqReconnectTimer = null;
    }
    if (this.qqWs) {
      try {
        this.qqWs.close();
      } catch {
        // ignore
      }
      this.qqWs = null;
    }
  }

  private async connectQqWebsocket(backoffMs: number): Promise<void> {
    if (!this.qqRunning || this.disposed) return;
    const cfg = this.ctx.llm.getConfig().remote.qq;
    if (!cfg.appId || !cfg.clientSecret) return;

    const scheduleReconnect = () => {
      if (!this.qqRunning || this.disposed) return;
      const nextBackoff = Math.min(30_000, backoffMs * 2);
      this.qqReconnectTimer = setTimeout(() => void this.connectQqWebsocket(nextBackoff), backoffMs);
    };

    try {
      const token = await getQqAccessToken(cfg.appId, cfg.clientSecret);
      const apiBase = cfg.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
      const gwResp = await fetch(`${apiBase}/gateway/bot`, {
        headers: { Authorization: `QQBot ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const gw = (await gwResp.json()) as { url?: string; message?: string };
      if (!gwResp.ok || !gw.url) {
        throw new Error(`获取 QQ 网关失败 (${gwResp.status}): ${gw.message || ''}`);
      }

      const ws = new WebSocket(gw.url);
      this.qqWs = ws;

      ws.addEventListener('message', (ev) => {
        try {
          const payload = JSON.parse(String(ev.data)) as { op: number; s?: number; t?: string; d?: any };
          if (typeof payload.s === 'number') this.qqLastSeq = payload.s;

          if (payload.op === 10 && payload.d?.heartbeat_interval) {
            // Identify with GROUP_AND_C2C_EVENT (1 << 25)
            ws.send(
              JSON.stringify({
                op: 2,
                d: {
                  token: `QQBot ${token}`,
                  intents: 1 << 25,
                  shard: [0, 1],
                },
              })
            );
            if (this.qqHeartbeatTimer) clearInterval(this.qqHeartbeatTimer);
            this.qqHeartbeatTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ op: 1, d: this.qqLastSeq }));
              }
            }, Number(payload.d.heartbeat_interval));
          } else if (payload.op === 0 && payload.t === 'READY') {
            this.qqConnected = true;
            this.qqLastError = '';
          } else if (payload.op === 0 && (payload.t === 'C2C_MESSAGE_CREATE' || payload.t === 'GROUP_AT_MESSAGE_CREATE')) {
            const d = payload.d || {};
            const msgId = String(d.id || '');
            // P1-16: Bounded LRU/ring set (max 2000 entries) to prevent unbounded memory leak
            if (msgId && addToBoundedSet(this.qqSeenMsgIds, msgId, MAX_SEEN_MSG_IDS)) return;

            const isGroup = payload.t === 'GROUP_AT_MESSAGE_CREATE';
            const senderOpenid = String(isGroup ? d.author?.member_openid : d.author?.user_openid || '');
            const targetOpenid = String(isGroup ? d.group_openid : senderOpenid);
            const latestQq = this.ctx.llm.getConfig().remote.qq;
            if (latestQq.allowedUserIds.length > 0 && senderOpenid && !latestQq.allowedUserIds.includes(senderOpenid)) {
              return;
            }
            const text = String(d.content || '').trim();
            if (!text || !targetOpenid) return;

            // FEAT-1: Strict approval command intercept (only allowlisted or bound owner)
            const isAuthorizedForApproval = Boolean(
              senderOpenid &&
                (latestQq.allowedUserIds.length > 0
                  ? latestQq.allowedUserIds.includes(senderOpenid)
                  : Boolean(latestQq.defaultOpenid && senderOpenid === latestQq.defaultOpenid))
            );
            const aprResult = this.tryHandleRemoteApprovalCommand(text, {
              channel: 'qq',
              senderId: senderOpenid,
              isAuthorizedSender: isAuthorizedForApproval,
            });
            if (aprResult.handled) {
              if (aprResult.replyText) {
                void sendQqOfficialMessage({
                  appId: latestQq.appId,
                  clientSecret: latestQq.clientSecret,
                  sandbox: latestQq.sandbox,
                  targetType: isGroup ? 'group' : 'c2c',
                  openid: targetOpenid,
                  content: aprResult.replyText,
                  msgId: msgId || undefined,
                }).catch((e) => {
                  this.qqLastError = e instanceof Error ? e.message : String(e);
                });
              }
              return;
            }

            void this.ctx.orchestrator
              .handleUserMessage(`[来自QQ官方-${isGroup ? '群聊' : '私聊'}] ${text}`, { source: 'remote' })
              .then(async (out) => {
                const chunks = splitTextIntoChunks(out.reply, 1500);
                for (let i = 0; i < chunks.length; i++) {
                  const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n` : '';
                  const res = await sendQqOfficialMessage({
                    appId: latestQq.appId,
                    clientSecret: latestQq.clientSecret,
                    sandbox: latestQq.sandbox,
                    targetType: isGroup ? 'group' : 'c2c',
                    openid: targetOpenid,
                    content: `${prefix}${chunks[i]}`,
                    msgId: msgId || undefined,
                    msgSeq: i + 1,
                  });
                  if (!res.ok) {
                    this.qqLastError = `QQ 回复发送失败 (${res.status}): ${res.detail || ''}`;
                    console.warn('[BotBridges/QQ] send reply failed:', res);
                    break;
                  }
                }
              })
              .catch((err) => {
                this.qqLastError = err instanceof Error ? err.message : String(err);
                console.warn('[BotBridges/QQ] handle message failed:', err);
              });
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('close', () => {
        if (this.qqWs !== ws) return;
        this.qqConnected = false;
        if (this.qqHeartbeatTimer) {
          clearInterval(this.qqHeartbeatTimer);
          this.qqHeartbeatTimer = null;
        }
        scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.qqWs !== ws) return;
        this.qqLastError = 'QQ 官方 WebSocket 连接波动，正在自动重连';
      });
    } catch (err) {
      this.qqConnected = false;
      this.qqLastError = err instanceof Error ? err.message : String(err);
      scheduleReconnect();
    }
  }

  // ==========================================================================
  // 3. Telegram Official Zero-Tunnel Long Polling (getUpdates + callback_query + voice STT)
  // ==========================================================================

  private startTelegramPolling(): void {
    this.stopTelegramPolling();
    const abort = new AbortController();
    this.tgAbort = abort;
    this.tgRunning = true;
    this.tgLastError = '';
    void this.runTelegramPollLoop(abort);
  }

  private stopTelegramPolling(): void {
    this.tgRunning = false;
    if (this.tgAbort) {
      this.tgAbort.abort();
      this.tgAbort = null;
    }
  }

  private async handleTelegramCallbackQuery(
    botToken: string,
    allowedChatId: string,
    cb: {
      id: string;
      from?: { id?: number | string; username?: string };
      message?: { message_id?: number; chat?: { id: number | string } };
      data?: string;
    }
  ): Promise<void> {
    const cbChatId = cb.message?.chat?.id !== undefined ? String(cb.message.chat.id) : '';
    if (allowedChatId && cbChatId && cbChatId !== allowedChatId) {
      await answerTelegramCallbackQuery(botToken, cb.id, '无权操作此审批', true);
      return;
    }
    const data = String(cb.data || '').trim();
    const match = data.match(/^(approve|reject):([A-Za-z0-9_-]+)$/);
    if (!match) {
      await answerTelegramCallbackQuery(botToken, cb.id, '未识别的按钮操作');
      return;
    }
    const approved = match[1] === 'approve';
    const approvalId = match[2];
    const who = cb.from?.username ? `@${cb.from.username}` : cb.from?.id ? String(cb.from.id) : 'Telegram';
    const resolved = this.ctx.sentinel.resolveApproval(
      approvalId,
      approved,
      `通过 Telegram 按钮远程${approved ? '批准' : '驳回'} (${who})`
    );

    if (!resolved) {
      await answerTelegramCallbackQuery(botToken, cb.id, '该审批已处理或已过期');
      if (cbChatId && cb.message?.message_id) {
        await editTelegramMessageReplyMarkup(botToken, cbChatId, cb.message.message_id, { inline_keyboard: [] });
      }
      return;
    }

    const shortLabel = resolved.shortCode ? ` #${resolved.shortCode}` : '';
    await answerTelegramCallbackQuery(
      botToken,
      cb.id,
      approved ? `✅ 已批准${shortLabel}` : `❌ 已驳回${shortLabel}`
    );
    if (cbChatId && cb.message?.message_id) {
      await editTelegramMessageReplyMarkup(botToken, cbChatId, cb.message.message_id, { inline_keyboard: [] });
    }
    if (cbChatId) {
      const confirmRes = await sendTelegramMessage({
        botToken,
        chatId: cbChatId,
        text: approved
          ? `✅ 已批准${shortLabel}：${resolved.actionSummary}`
          : `❌ 已驳回${shortLabel}：${resolved.actionSummary}`,
      });
      if (!confirmRes.ok) {
        this.tgLastError = confirmRes.error || 'Telegram 审批回执发送失败';
        console.warn('[BotBridges/Telegram] callback confirmation failed:', confirmRes.error);
      }
    }
  }

  private async runTelegramPollLoop(abort: AbortController): Promise<void> {
    let backoffMs = 2000;
    while (!abort.signal.aborted && !this.disposed) {
      const cfg = this.ctx.llm.getConfig().remote;
      const tg = cfg.telegram;
      if (!cfg.enabled || !tg.enabled || (tg.transport ?? 'polling') !== 'polling' || !tg.botToken) {
        this.tgRunning = false;
        return;
      }
      try {
        const resp = await fetch(
          `https://api.telegram.org/bot${tg.botToken}/getUpdates?timeout=25&offset=${this.tgOffset}`,
          { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(35_000)]) }
        );
        const data = (await resp.json()) as {
          ok?: boolean;
          description?: string;
          result?: Array<{
            update_id: number;
            callback_query?: {
              id: string;
              from?: { id?: number | string; username?: string };
              message?: { message_id?: number; chat?: { id: number | string } };
              data?: string;
            };
            message?: {
              chat?: { id: number | string };
              text?: string;
              caption?: string;
              photo?: Array<{ file_id: string; file_size?: number }>;
              voice?: { file_id: string; duration?: number; mime_type?: string; file_size?: number };
              audio?: { file_id: string; duration?: number; mime_type?: string; file_name?: string; file_size?: number };
            };
          }>;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.description || `HTTP ${resp.status}`);
        }
        this.tgLastError = '';
        backoffMs = 2000;

        let maxUpdateId = this.tgOffset - 1;
        for (const upd of data.result || []) {
          maxUpdateId = Math.max(maxUpdateId, upd.update_id);

          // FEAT-1: Handle Inline Keyboard Approve/Reject callbacks
          if (upd.callback_query) {
            void this.handleTelegramCallbackQuery(tg.botToken, tg.chatId || '', upd.callback_query).catch((err) => {
              this.tgLastError = err instanceof Error ? err.message : String(err);
              console.warn('[BotBridges/Telegram] callback_query error:', err);
            });
            continue;
          }

          const chatId = upd.message?.chat?.id !== undefined ? String(upd.message.chat.id) : '';
          if (!chatId) continue;
          if (tg.chatId && chatId !== tg.chatId) continue;

          let text = String(upd.message?.text || upd.message?.caption || '').trim();
          let voiceTranscriptPrefix = '';

          // FEAT-5: Voice / Audio message -> STT transcription -> Boss task dispatch
          const voiceMedia = upd.message?.voice || upd.message?.audio;
          if (voiceMedia?.file_id) {
            const dl = await downloadTelegramFile(tg.botToken, voiceMedia.file_id);
            if (!dl.ok || !dl.buffer) {
              const errMsg = `🎙️ 语音文件下载失败：${dl.error || '请稍后重试'}`;
              const r = await sendTelegramMessage({ botToken: tg.botToken, chatId, text: errMsg });
              if (!r.ok) this.tgLastError = r.error || 'Telegram 语音提示发送失败';
              continue;
            }
            const rawFileName = 'file_name' in voiceMedia && typeof voiceMedia.file_name === 'string' ? voiceMedia.file_name : '';
            const audioFilename: string = rawFileName || dl.filename || 'voice.ogg';
            const mimeType = voiceMedia.mime_type || 'audio/ogg';
            const transcribeFn = (this.ctx.llm as any).transcribeAudio as
              | ((buf: Buffer, filename: string, mime: string) => Promise<{ ok: boolean; text?: string; error?: string }>)
              | undefined;

            if (typeof transcribeFn !== 'function') {
              const r = await sendTelegramMessage({
                botToken: tg.botToken,
                chatId,
                text: '🎙️ 收到你的语音条，但当前服务尚未开启语音转文字（STT）能力。请前往 TimeHeron 网页端「设置 → 语音设置」配置 STT 接口后再试。',
              });
              if (!r.ok) this.tgLastError = r.error || 'Telegram STT 提示发送失败';
              continue;
            }

            const stt = await transcribeFn.call(this.ctx.llm, dl.buffer, audioFilename, mimeType).catch((err) => ({
              ok: false,
              text: undefined as string | undefined,
              error: err instanceof Error ? err.message : String(err),
            }));

            if (!stt?.ok || !stt.text?.trim()) {
              const detail = stt?.error ? `（${stt.error}）` : '';
              const r = await sendTelegramMessage({
                botToken: tg.botToken,
                chatId,
                text: `🎙️ 收到你的语音条，但尚未配置语音转文字或识别失败${detail}。请前往 TimeHeron 网页端「设置 → 语音设置」配置 STT 接口（或启用兼容 OpenAI 的模型渠道）后再试。`,
              });
              if (!r.ok) this.tgLastError = r.error || 'Telegram STT 失败提示发送失败';
              continue;
            }

            const spoken = stt.text.trim();
            text = text ? `${text}\n${spoken}` : spoken;
            voiceTranscriptPrefix = `🎙️ 语音识别：「${spoken}」\n\n`;
          }

          // FEAT-1: Text approval command fallback on Telegram as well
          if (text) {
            const isAuthorized = Boolean(!tg.chatId || chatId === tg.chatId);
            const aprResult = this.tryHandleRemoteApprovalCommand(text, {
              channel: 'telegram',
              senderId: chatId,
              isAuthorizedSender: isAuthorized,
            });
            if (aprResult.handled) {
              if (aprResult.replyText) {
                const r = await sendTelegramMessage({
                  botToken: tg.botToken,
                  chatId,
                  text: `${voiceTranscriptPrefix}${aprResult.replyText}`,
                });
                if (!r.ok) {
                  this.tgLastError = r.error || 'Telegram 审批回复失败';
                  console.warn('[BotBridges/Telegram] approval reply failed:', r.error);
                }
              }
              continue;
            }
          }

          const tgImages: ImageAttachment[] = [];
          const photos = upd.message?.photo || [];
          if (photos.length > 0) {
            const best = photos[photos.length - 1];
            const dl = await downloadTelegramFile(tg.botToken, best.file_id);
            if (dl.ok && dl.buffer) {
              const { mimeType, ext } = detectImageMime(dl.buffer);
              const uploadsDir = path.join(this.pluginConfig.dataDir, 'uploads');
              fs.mkdirSync(uploadsDir, { recursive: true });
              const storedName = `${Date.now()}_tg_photo${ext}`;
              const dest = path.join(uploadsDir, storedName);
              fs.writeFileSync(dest, dl.buffer);
              tgImages.push({
                name: `Telegram图片${ext}`,
                mimeType,
                url: `/api/uploads/${encodeURIComponent(storedName)}`,
                filePath: dest,
                size: dl.buffer.length,
              });
            }
          }

          if (!text && tgImages.length === 0) continue;

          const sourceTag = voiceTranscriptPrefix ? '[来自Telegram语音]' : '[来自Telegram]';
          const promptMsg = text ? `${sourceTag} ${text}` : '[来自Telegram] 请帮我看看这张图片。';
          const botTokenSnap = tg.botToken;
          void this.ctx.orchestrator
            .handleUserMessage(promptMsg, {
              source: 'remote',
              ...(tgImages.length > 0 ? { images: tgImages } : {}),
            })
            .then(async (out) => {
              const sendRes = await sendTelegramMessage({
                botToken: botTokenSnap,
                chatId,
                text: `${voiceTranscriptPrefix}${out.reply}`,
              });
              if (!sendRes.ok) {
                this.tgLastError = sendRes.error || 'Telegram 回复发送失败';
                console.warn('[BotBridges/Telegram] sendMessage failed:', sendRes.error);
              }
            })
            .catch((err) => {
              this.tgLastError = err instanceof Error ? err.message : String(err);
              console.warn('[BotBridges/Telegram] handle message failed:', err);
            });
        }

        // P1-16: Persist tgOffset to <dataDir>/remote-state.json so restarts never replay old messages
        if (maxUpdateId >= this.tgOffset) {
          this.saveTelegramOffset(maxUpdateId + 1);
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (!isTimeout) {
          this.tgLastError = err instanceof Error ? err.message : String(err);
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    }
  }
}
