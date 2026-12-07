import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import QRCode from 'qrcode';
import type { ImageAttachment } from '../types.js';
import { getQqAccessToken, sendQqOfficialMessage } from '../utils/official-bots.js';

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
const ILINK_CLIENT_VERSION_NUM = (2 << 16) | (4 << 8) | 10; // 132106
const ILINK_BOT_AGENT = 'TimeHeron/1.0.0';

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

export class BotBridgesService extends Service {
  static inject = ['llm', 'orchestrator'];

  private cursorPath: string;
  private disposed = false;

  // WeChat ClawBot (Official iLink)
  private qrSession: QrLoginSession | null = null;
  private clawbotAbort: AbortController | null = null;
  private clawbotRunning = false;
  private clawbotLastError = '';
  private clawbotSeenMsgIds = new Set<string>();
  private clawbotUpdatesBuf = '';

  // QQ Official Bot WebSocket Gateway
  private qqWs: WebSocket | null = null;
  private qqHeartbeatTimer: NodeJS.Timeout | null = null;
  private qqReconnectTimer: NodeJS.Timeout | null = null;
  private qqRunning = false;
  private qqConnected = false;
  private qqLastSeq: number | null = null;
  private qqLastError = '';
  private qqSeenMsgIds = new Set<string>();

  // Telegram Official Long Polling
  private tgAbort: AbortController | null = null;
  private tgRunning = false;
  private tgOffset = 0;
  private tgLastError = '';

  constructor(ctx: Context, public pluginConfig: BotBridgesConfig) {
    super(ctx, 'bridges');
    this.cursorPath = path.join(pluginConfig.dataDir, 'clawbot_cursor.json');
    this.loadClawbotCursor();
    ctx.effect(() => () => {
      this.disposed = true;
      this.stopAll();
    });
  }

  private loadClawbotCursor(): void {
    try {
      if (fs.existsSync(this.cursorPath)) {
        const j = JSON.parse(fs.readFileSync(this.cursorPath, 'utf8')) as { buf?: string };
        this.clawbotUpdatesBuf = j.buf || '';
      }
    } catch {
      this.clawbotUpdatesBuf = '';
    }
  }

  private saveClawbotCursor(buf: string): void {
    this.clawbotUpdatesBuf = buf;
    try {
      fs.writeFileSync(this.cursorPath, JSON.stringify({ buf, updatedAt: new Date().toISOString() }), 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  getStatus(): BridgeStatusSnapshot {
    const cfg = this.ctx.llm.getConfig().remote;
    return {
      wechatClawbot: {
        connected: Boolean(cfg.wechat.clawbotToken),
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
   * Safe to call on boot and after every PUT /api/config.
   */
  syncBridges(): void {
    if (this.disposed) return;
    const cfg = this.ctx.llm.getConfig().remote;

    // 1. WeChat ClawBot Official iLink Long-Poll
    const wantClawbot =
      cfg.enabled && cfg.wechat.enabled && cfg.wechat.mode === 'clawbot' && Boolean(cfg.wechat.clawbotToken);
    if (wantClawbot && !this.clawbotRunning) {
      this.startClawbotLoop();
    } else if (!wantClawbot && this.clawbotRunning) {
      this.stopClawbotLoop();
    }

    // 2. QQ Official Bot WebSocket Gateway
    const wantQqWs =
      cfg.enabled &&
      cfg.qq.enabled &&
      cfg.qq.mode === 'official' &&
      (cfg.qq.transport ?? 'websocket') === 'websocket' &&
      Boolean(cfg.qq.appId && cfg.qq.clientSecret);
    if (wantQqWs && !this.qqRunning) {
      this.startQqWebsocket();
    } else if (!wantQqWs && this.qqRunning) {
      this.stopQqWebsocket();
    }

    // 3. Telegram Official getUpdates Long-Poll
    const wantTgPoll =
      cfg.enabled &&
      cfg.telegram.enabled &&
      (cfg.telegram.transport ?? 'polling') === 'polling' &&
      Boolean(cfg.telegram.botToken);
    if (wantTgPoll && !this.tgRunning) {
      this.startTelegramPolling();
    } else if (!wantTgPoll && this.tgRunning) {
      this.stopTelegramPolling();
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

  async sendWechatClawbotText(
    text: string,
    toUserId?: string,
    contextToken?: string
  ): Promise<{ ok: boolean; detail?: string }> {
    const wx = this.ctx.llm.getConfig().remote.wechat;
    const token = wx.clawbotToken?.trim();
    const targetUser = toUserId || wx.clawbotUserId || '';
    const ctxTok = contextToken || wx.clawbotLastContextToken || '';
    if (!token || !targetUser) {
      return { ok: false, detail: '尚未完成微信 ClawBot 扫码绑定，或暂无可回复的会话用户' };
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
      const parsed = JSON.parse(raw) as { ret?: number; errmsg?: string };
      if (parsed.ret && parsed.ret !== 0) {
        return { ok: false, detail: `ret=${parsed.ret} ${parsed.errmsg || ''}` };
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
      if (!cfg.enabled || !wx.enabled || wx.mode !== 'clawbot' || !wx.clawbotToken) {
        this.clawbotRunning = false;
        return;
      }
      const baseUrl = wx.clawbotBaseUrl || ILINK_DEFAULT_BASE_URL;
      try {
        const url = new URL('ilink/bot/getupdates', ensureTrailingSlash(baseUrl));
        const resp = await fetch(url.toString(), {
          method: 'POST',
          headers: ilinkAuthHeaders(wx.clawbotToken),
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

        if (data.errcode === -14) {
          this.clawbotLastError = '微信登录会话已过期（errcode=-14），请重新扫码绑定';
          await new Promise((r) => setTimeout(r, 15_000));
          continue;
        }
        this.clawbotLastError = '';
        backoffMs = 1500;

        if (typeof data.get_updates_buf === 'string' && data.get_updates_buf) {
          this.saveClawbotCursor(data.get_updates_buf);
        }

        for (const msg of data.msgs || []) {
          // Only handle user messages (message_type === 1)
          if (msg.message_type !== 1) continue;
          const mid = String(msg.message_id || '');
          if (mid && this.clawbotSeenMsgIds.has(mid)) continue;
          if (mid) {
            this.clawbotSeenMsgIds.add(mid);
            if (this.clawbotSeenMsgIds.size > 500) {
              const first = this.clawbotSeenMsgIds.values().next().value;
              if (first) this.clawbotSeenMsgIds.delete(first);
            }
          }

          const fromUser = String(msg.from_user_id || '');
          if (wx.allowedSenders.length > 0 && fromUser && !wx.allowedSenders.includes(fromUser)) {
            continue;
          }
          const textParts = (msg.item_list || [])
            .map((it) => (it.type === 1 ? it.text_item?.text : it.type === 3 ? it.voice_item?.text : ''))
            .filter(Boolean);
          const text = textParts.join('\n').trim();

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

          const promptMsg = text ? `[来自个人微信] ${text}` : '[来自个人微信] 请帮我看看这张图片。';
          void this.ctx.orchestrator
            .handleUserMessage(promptMsg, {
              source: 'remote',
              ...(wxImages.length > 0 ? { images: wxImages } : {}),
            })
            .then((out) => this.sendWechatClawbotText(out.reply, fromUser, msg.context_token))
            .catch(() => undefined);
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
            if (msgId && this.qqSeenMsgIds.has(msgId)) return;
            if (msgId) this.qqSeenMsgIds.add(msgId);
            const isGroup = payload.t === 'GROUP_AT_MESSAGE_CREATE';
            const senderOpenid = String(isGroup ? d.author?.member_openid : d.author?.user_openid || '');
            const targetOpenid = String(isGroup ? d.group_openid : senderOpenid);
            const latestQq = this.ctx.llm.getConfig().remote.qq;
            if (latestQq.allowedUserIds.length > 0 && senderOpenid && !latestQq.allowedUserIds.includes(senderOpenid)) {
              return;
            }
            const text = String(d.content || '').trim();
            if (!text || !targetOpenid) return;

            void this.ctx.orchestrator
              .handleUserMessage(`[来自QQ官方-${isGroup ? '群聊' : '私聊'}] ${text}`, { source: 'remote' })
              .then((out) =>
                sendQqOfficialMessage({
                  appId: latestQq.appId,
                  clientSecret: latestQq.clientSecret,
                  sandbox: latestQq.sandbox,
                  targetType: isGroup ? 'group' : 'c2c',
                  openid: targetOpenid,
                  content: out.reply,
                  msgId: msgId || undefined,
                })
              )
              .catch(() => undefined);
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('close', () => {
        this.qqConnected = false;
        if (this.qqHeartbeatTimer) {
          clearInterval(this.qqHeartbeatTimer);
          this.qqHeartbeatTimer = null;
        }
        scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        this.qqLastError = 'QQ 官方 WebSocket 连接波动，正在自动重连';
      });
    } catch (err) {
      this.qqConnected = false;
      this.qqLastError = err instanceof Error ? err.message : String(err);
      scheduleReconnect();
    }
  }

  // ==========================================================================
  // 3. Telegram Official Zero-Tunnel Long Polling (getUpdates)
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
            message?: {
              chat?: { id: number | string };
              text?: string;
              caption?: string;
              photo?: Array<{ file_id: string; file_size?: number }>;
            };
          }>;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.description || `HTTP ${resp.status}`);
        }
        this.tgLastError = '';
        backoffMs = 2000;

        for (const upd of data.result || []) {
          this.tgOffset = Math.max(this.tgOffset, upd.update_id + 1);
          const chatId = upd.message?.chat?.id ? String(upd.message.chat.id) : '';
          const text = String(upd.message?.text || upd.message?.caption || '').trim();
          if (!chatId) continue;
          if (tg.chatId && chatId !== tg.chatId) continue;

          const tgImages: ImageAttachment[] = [];
          const photos = upd.message?.photo || [];
          if (photos.length > 0) {
            const best = photos[photos.length - 1];
            try {
              const fResp = await fetch(
                `https://api.telegram.org/bot${tg.botToken}/getFile?file_id=${encodeURIComponent(best.file_id)}`,
                { signal: AbortSignal.timeout(15_000) }
              );
              const fJson = (await fResp.json()) as { ok?: boolean; result?: { file_path?: string } };
              if (fJson.ok && fJson.result?.file_path) {
                const imgResp = await fetch(
                  `https://api.telegram.org/file/bot${tg.botToken}/${fJson.result.file_path}`,
                  { signal: AbortSignal.timeout(20_000) }
                );
                if (imgResp.ok) {
                  const buf = Buffer.from(await imgResp.arrayBuffer());
                  const { mimeType, ext } = detectImageMime(buf);
                  const uploadsDir = path.join(this.pluginConfig.dataDir, 'uploads');
                  fs.mkdirSync(uploadsDir, { recursive: true });
                  const storedName = `${Date.now()}_tg_photo${ext}`;
                  const dest = path.join(uploadsDir, storedName);
                  fs.writeFileSync(dest, buf);
                  tgImages.push({
                    name: `Telegram图片${ext}`,
                    mimeType,
                    url: `/api/uploads/${encodeURIComponent(storedName)}`,
                    filePath: dest,
                    size: buf.length,
                  });
                }
              }
            } catch {
              // ignore photo download error
            }
          }

          if (!text && tgImages.length === 0) continue;

          const promptMsg = text ? `[来自Telegram] ${text}` : '[来自Telegram] 请帮我看看这张图片。';
          void this.ctx.orchestrator
            .handleUserMessage(promptMsg, {
              source: 'remote',
              ...(tgImages.length > 0 ? { images: tgImages } : {}),
            })
            .then((out) =>
              fetch(`https://api.telegram.org/bot${tg.botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, text: out.reply }),
              })
            )
            .catch(() => undefined);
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
