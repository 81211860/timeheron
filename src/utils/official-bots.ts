import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RemoteChannelConfig } from '../types.js';

/**
 * Official Bot Platform Protocol & Cryptography Helpers (Zero External Dependencies)
 *
 * Strictly implements:
 * 1. QQ Official Bot API v2 (bots.qq.com / api.sgroup.qq.com):
 *    - Ed25519 seed derivation & op=13 webhook validation signature
 *    - X-Signature-Ed25519 request verification
 *    - Cached getAppAccessToken + C2C & Group message reply/push
 * 2. Feishu / Lark Open Platform (open.feishu.cn):
 *    - Encrypt Key AES-256-CBC event decryption (SHA256(key), 16B IV prefix)
 *    - Cached tenant_access_token/internal + im/v1/messages reply & send + file/image upload
 *    - Custom group webhook HMAC-SHA256 signing
 * 3. WeCom (企业微信 Official Self-Built App: qyapi.weixin.qq.com):
 *    - WXBizMsgCrypt SHA1 msg_signature verification
 *    - AES-256-CBC + 32-byte PKCS#7 decrypt/encrypt (EncodingAESKey)
 *    - Cached cgi-bin/gettoken + cgi-bin/message/send
 * 4. Telegram Bot API (api.telegram.org):
 *    - Safe 4000-char chunked sendMessage with optional Inline Keyboard
 *    - answerCallbackQuery & editMessageReplyMarkup for interactive remote approvals
 *    - sendDocument / sendPhoto / downloadTelegramFile for artifact delivery & voice STT
 */

// PKCS#8 DER prefix for a raw 32-byte Ed25519 private seed (RFC 8410)
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

function secretHash(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12);
}

export function clearBotTokenCache(prefix?: string): void {
  if (!prefix) {
    tokenCache.clear();
    return;
  }
  for (const key of tokenCache.keys()) {
    if (key.startsWith(prefix)) tokenCache.delete(key);
  }
}

/**
 * Split long text into safe chunks without exceeding maxLen, preferring paragraph/line boundaries.
 */
export function splitTextIntoChunks(text: string, maxLen = 4000): string[] {
  const limit = Math.max(200, Math.floor(maxLen));
  const normalized = String(text || '');
  if (!normalized) return [''];
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > limit) {
    const windowStr = remaining.slice(0, limit);
    let splitIdx = windowStr.lastIndexOf('\n\n');
    if (splitIdx < Math.floor(limit * 0.4)) {
      splitIdx = windowStr.lastIndexOf('\n');
    }
    if (splitIdx < Math.floor(limit * 0.4)) {
      splitIdx = windowStr.lastIndexOf(' ');
    }
    if (splitIdx < Math.floor(limit * 0.25)) {
      splitIdx = limit;
    }
    const piece = remaining.slice(0, splitIdx).trimEnd();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitIdx).replace(/^\n+/, '');
    if (!remaining) break;
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.length > 0 ? chunks : [normalized.slice(0, limit)];
}

function guessMimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.pdf':
      return 'application/pdf';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.txt':
      return 'text/plain; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

// ============================================================================
// 1. QQ Official Bot API v2 (bots.qq.com / api.sgroup.qq.com)
// ============================================================================

export function deriveQqEd25519KeyPair(clientSecret: string): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
} {
  let seedStr = clientSecret;
  if (!seedStr) throw new Error('QQ Bot clientSecret is empty');
  while (Buffer.byteLength(seedStr, 'utf8') < 32) {
    seedStr += clientSecret;
  }
  const seed = Buffer.from(seedStr, 'utf8').subarray(0, 32);
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * Official QQ Bot Webhook op=13 callback validation:
 * signature = hex(ed25519.Sign(privateKey, Buffer.from(event_ts + plain_token)))
 */
export function signQqWebhookChallenge(clientSecret: string, eventTs: string, plainToken: string): string {
  const { privateKey } = deriveQqEd25519KeyPair(clientSecret);
  const msg = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  return crypto.sign(null, msg, privateKey).toString('hex');
}

export function verifyQqWebhookSignature(
  clientSecret: string,
  timestamp: string,
  rawBody: string,
  signatureHex: string
): boolean {
  try {
    const { publicKey } = deriveQqEd25519KeyPair(clientSecret);
    const msg = Buffer.from(`${timestamp}${rawBody}`, 'utf8');
    const sig = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, msg, publicKey, sig);
  } catch {
    return false;
  }
}

export async function getQqAccessToken(appId: string, clientSecret: string): Promise<string> {
  const cacheKey = `qq:${appId}:${secretHash(clientSecret)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const resp = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await resp.json()) as { access_token?: string; expires_in?: number | string; message?: string };
  if (!resp.ok || !data.access_token) {
    throw new Error(`QQ getAppAccessToken 失败 (${resp.status}): ${data.message || JSON.stringify(data)}`);
  }
  const expiresSec = Number(data.expires_in) || 7200;
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + expiresSec * 1000,
  });
  return data.access_token;
}

export async function sendQqOfficialMessage(opts: {
  appId: string;
  clientSecret: string;
  sandbox?: boolean;
  targetType: 'c2c' | 'group';
  openid: string;
  content: string;
  msgId?: string;
  msgSeq?: number;
}): Promise<{ ok: boolean; status: number; detail?: string }> {
  const token = await getQqAccessToken(opts.appId, opts.clientSecret);
  const apiBase = opts.sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
  const endpoint =
    opts.targetType === 'group'
      ? `${apiBase}/v2/groups/${encodeURIComponent(opts.openid)}/messages`
      : `${apiBase}/v2/users/${encodeURIComponent(opts.openid)}/messages`;

  const payload: Record<string, unknown> = {
    content: opts.content,
    msg_type: 0,
  };
  if (opts.msgId) {
    payload.msg_id = opts.msgId;
    payload.msg_seq = opts.msgSeq ?? 1;
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `QQBot ${token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await resp.text().catch(() => '');
  return { ok: resp.ok, status: resp.status, detail: text.slice(0, 200) };
}

// ============================================================================
// 2. Feishu / Lark Open Platform (open.feishu.cn)
// ============================================================================

/**
 * Official Feishu Encrypt Key AES-256-CBC decryption:
 * key = SHA256(encryptKey), iv = raw[0..16], ciphertext = raw[16..]
 */
export function decryptFeishuEvent(encryptKey: string, encryptedBase64: string): Record<string, any> {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const buf = Buffer.from(encryptedBase64, 'base64');
  const iv = buf.subarray(0, 16);
  const ciphertext = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as Record<string, any>;
}

/**
 * Helper for tests & verification: encrypt JSON payload using official Feishu scheme
 */
export function encryptFeishuEvent(encryptKey: string, payloadObj: Record<string, unknown>, iv?: Buffer): string {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const realIv = iv ?? crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, realIv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payloadObj), 'utf8'), cipher.final()]);
  return Buffer.concat([realIv, encrypted]).toString('base64');
}

export async function getFeishuTenantAccessToken(appId: string, appSecret: string): Promise<string> {
  const cacheKey = `feishu:${appId}:${secretHash(appSecret)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await resp.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
  if (!resp.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`飞书获取 tenant_access_token 失败: ${data.msg || resp.status}`);
  }
  tokenCache.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: Date.now() + (data.expire || 7200) * 1000,
  });
  return data.tenant_access_token;
}

export async function replyFeishuMessage(
  appId: string,
  appSecret: string,
  messageId: string,
  text: string
): Promise<{ ok: boolean; status: number }> {
  const token = await getFeishuTenantAccessToken(appId, appSecret);
  const resp = await fetch(
    `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        msg_type: 'text',
        content: JSON.stringify({ text }),
      }),
      signal: AbortSignal.timeout(15_000),
    }
  );
  return { ok: resp.ok, status: resp.status };
}

export async function sendFeishuAppMessage(
  appId: string,
  appSecret: string,
  receiveId: string,
  receiveIdType: 'open_id' | 'chat_id' | 'user_id',
  text: string
): Promise<{ ok: boolean; status: number }> {
  const token = await getFeishuTenantAccessToken(appId, appSecret);
  const resp = await fetch(
    `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        receive_id: receiveId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      }),
      signal: AbortSignal.timeout(15_000),
    }
  );
  return { ok: resp.ok, status: resp.status };
}

/**
 * Upload a local file or image to Feishu Open Platform and deliver it directly to a user/chat.
 */
export async function uploadAndSendFeishuFile(opts: {
  appId: string;
  appSecret: string;
  receiveId: string;
  receiveIdType: 'open_id' | 'chat_id' | 'user_id';
  filePath: string;
  filename?: string;
  isImage?: boolean;
}): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (!fs.existsSync(opts.filePath)) {
    return { ok: false, error: `文件不存在：${opts.filePath}` };
  }
  try {
    const token = await getFeishuTenantAccessToken(opts.appId, opts.appSecret);
    const buf = fs.readFileSync(opts.filePath);
    const fileName = opts.filename || path.basename(opts.filePath);
    const ext = path.extname(fileName).toLowerCase();
    const isImg = opts.isImage ?? /\.(png|jpe?g|webp|gif|bmp)$/i.test(ext);
    const blob = new Blob([buf], { type: guessMimeFromPath(fileName) });

    if (isImg) {
      const form = new FormData();
      form.append('image_type', 'message');
      form.append('image', blob, fileName);
      const upResp = await fetch('https://open.feishu.cn/open-apis/im/v1/images', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      const upData = (await upResp.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        data?: { image_key?: string };
      };
      if (!upResp.ok || upData.code !== 0 || !upData.data?.image_key) {
        return { ok: false, status: upResp.status, error: `飞书图片上传失败: ${upData.msg || upResp.status}` };
      }
      const sendResp = await fetch(
        `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(opts.receiveIdType)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            receive_id: opts.receiveId,
            msg_type: 'image',
            content: JSON.stringify({ image_key: upData.data.image_key }),
          }),
          signal: AbortSignal.timeout(15_000),
        }
      );
      return { ok: sendResp.ok, status: sendResp.status, ...(sendResp.ok ? {} : { error: `HTTP ${sendResp.status}` }) };
    }

    const feishuFileType =
      ext === '.pdf'
        ? 'pdf'
        : ext === '.doc' || ext === '.docx'
          ? 'doc'
          : ext === '.xls' || ext === '.xlsx'
            ? 'xls'
            : ext === '.ppt' || ext === '.pptx'
              ? 'ppt'
              : 'stream';
    const form = new FormData();
    form.append('file_type', feishuFileType);
    form.append('file_name', fileName);
    form.append('file', blob, fileName);

    const upResp = await fetch('https://open.feishu.cn/open-apis/im/v1/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const upData = (await upResp.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { file_key?: string };
    };
    if (!upResp.ok || upData.code !== 0 || !upData.data?.file_key) {
      return { ok: false, status: upResp.status, error: `飞书文件上传失败: ${upData.msg || upResp.status}` };
    }
    const sendResp = await fetch(
      `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(opts.receiveIdType)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: opts.receiveId,
          msg_type: 'file',
          content: JSON.stringify({ file_key: upData.data.file_key }),
        }),
        signal: AbortSignal.timeout(15_000),
      }
    );
    return { ok: sendResp.ok, status: sendResp.status, ...(sendResp.ok ? {} : { error: `HTTP ${sendResp.status}` }) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function computeFeishuWebhookSign(timestamp: string, secret: string): string {
  const stringToSign = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

// ============================================================================
// 3. WeCom Official Self-Built App (企业微信 qyapi.weixin.qq.com)
//    Official WXBizMsgCrypt: SHA1 signature + AES-256-CBC (32-byte PKCS#7)
// ============================================================================

export function computeWeComSignature(token: string, timestamp: string, nonce: string, encryptedMsg: string): string {
  const sorted = [token, timestamp, nonce, encryptedMsg].sort().join('');
  return crypto.createHash('sha1').update(sorted, 'utf8').digest('hex');
}

function decodeWeComAesKey(encodingAesKey: string): Buffer {
  const key = Buffer.from(`${encodingAesKey.trim()}=`, 'base64');
  if (key.length !== 32) {
    throw new Error(`企业微信 EncodingAESKey 长度无效（需为 43 位字符，解码后 32 字节）`);
  }
  return key;
}

export function decryptWeComMessage(
  encodingAesKey: string,
  encryptedBase64: string,
  expectedCorpId?: string
): { message: string; receiveId: string } {
  const aesKey = decodeWeComAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
  decipher.setAutoPadding(false);

  const raw = Buffer.concat([decipher.update(Buffer.from(encryptedBase64, 'base64')), decipher.final()]);
  // Remove PKCS#7 32-byte block padding
  const pad = raw[raw.length - 1];
  if (pad < 1 || pad > 32) {
    throw new Error('企业微信消息 PKCS#7 填充校验失败');
  }
  const unpadded = raw.subarray(0, raw.length - pad);

  // Format: 16B random + 4B big-endian msgLen + msg + receiveId
  const msgLen = unpadded.readUInt32BE(16);
  const msgBuf = unpadded.subarray(20, 20 + msgLen);
  const receiveId = unpadded.subarray(20 + msgLen).toString('utf8');

  if (expectedCorpId && receiveId && receiveId !== expectedCorpId) {
    throw new Error(`企业微信 CorpID 校验不匹配 (expected=${expectedCorpId}, actual=${receiveId})`);
  }
  return { message: msgBuf.toString('utf8'), receiveId };
}

/**
 * Helper for tests & verification: encrypt message using official WXBizMsgCrypt 32-byte PKCS#7 scheme
 */
export function encryptWeComMessage(encodingAesKey: string, plainText: string, corpId: string): string {
  const aesKey = decodeWeComAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const random16 = crypto.randomBytes(16);
  const msgBuf = Buffer.from(plainText, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, 'utf8');

  const body = Buffer.concat([random16, lenBuf, msgBuf, corpBuf]);
  const blockSize = 32;
  const padLen = blockSize - (body.length % blockSize);
  const padded = Buffer.concat([body, Buffer.alloc(padLen, padLen)]);

  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

export function extractXmlTag(xml: string, tag: string): string {
  const cdataRe = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`, 'i');
  const m1 = xml.match(cdataRe);
  if (m1) return m1[1];
  const plainRe = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
  const m2 = xml.match(plainRe);
  return m2 ? m2[1].trim() : '';
}

export async function getWeComAccessToken(corpId: string, corpSecret: string): Promise<string> {
  const cacheKey = `wecom:${corpId}:${secretHash(corpSecret)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const data = (await resp.json()) as { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number };
  if (!resp.ok || data.errcode !== 0 || !data.access_token) {
    throw new Error(`企业微信获取 access_token 失败: ${data.errmsg || resp.status}`);
  }
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 7200) * 1000,
  });
  return data.access_token;
}

export async function sendWeComAppMessage(opts: {
  corpId: string;
  corpSecret: string;
  agentId: string;
  toUser: string;
  content: string;
}): Promise<{ ok: boolean; status: number; errcode?: number; errmsg?: string }> {
  const token = await getWeComAccessToken(opts.corpId, opts.corpSecret);
  const resp = await fetch(
    `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        touser: opts.toUser,
        msgtype: 'text',
        agentid: Number(opts.agentId) || opts.agentId,
        text: { content: opts.content },
      }),
      signal: AbortSignal.timeout(15_000),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
  return { ok: resp.ok && data.errcode === 0, status: resp.status, errcode: data.errcode, errmsg: data.errmsg };
}

// ============================================================================
// 4. Telegram Bot API Helpers (Chunked Text, Inline Keyboard, Callback, Media)
// ============================================================================

export async function sendTelegramMessage(opts: {
  botToken: string;
  chatId: string;
  text: string;
  replyMarkup?: Record<string, unknown>;
  parseMode?: string;
  maxChunkLength?: number;
  timeoutMs?: number;
}): Promise<{ ok: boolean; chunksSent: number; status?: number; error?: string }> {
  const chunks = splitTextIntoChunks(opts.text, Math.min(4000, opts.maxChunkLength ?? 4000));
  let chunksSent = 0;

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const body: Record<string, unknown> = {
      chat_id: opts.chatId,
      text: chunks[i],
    };
    if (opts.parseMode) body.parse_mode = opts.parseMode;
    if (isLast && opts.replyMarkup) body.reply_markup = opts.replyMarkup;

    try {
      const resp = await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      });
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (!resp.ok || data.ok === false) {
        return {
          ok: false,
          chunksSent,
          status: resp.status,
          error: data.description || `Telegram sendMessage HTTP ${resp.status}`,
        };
      }
      chunksSent += 1;
    } catch (err) {
      return {
        ok: false,
        chunksSent,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { ok: true, chunksSent };
}

export async function answerTelegramCallbackQuery(
  botToken: string,
  callbackQueryId: string,
  text?: string,
  showAlert = false
): Promise<{ ok: boolean; error?: string }> {
  try {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 190) } : {}),
        show_alert: showAlert,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!resp.ok || data.ok === false) {
      return { ok: false, error: data.description || `HTTP ${resp.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function editTelegramMessageReplyMarkup(
  botToken: string,
  chatId: string,
  messageId: number,
  replyMarkup?: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  try {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup ?? { inline_keyboard: [] },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!resp.ok || data.ok === false) {
      return { ok: false, error: data.description || `HTTP ${resp.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendTelegramDocument(opts: {
  botToken: string;
  chatId: string;
  filePath: string;
  filename?: string;
  caption?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!fs.existsSync(opts.filePath)) {
    return { ok: false, error: `文件不存在：${opts.filePath}` };
  }
  try {
    const buf = fs.readFileSync(opts.filePath);
    const filename = opts.filename || path.basename(opts.filePath);
    const form = new FormData();
    form.append('chat_id', opts.chatId);
    if (opts.caption) form.append('caption', opts.caption.slice(0, 1024));
    form.append('document', new Blob([buf], { type: guessMimeFromPath(filename) }), filename);

    const resp = await fetch(`https://api.telegram.org/bot${opts.botToken}/sendDocument`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!resp.ok || data.ok === false) {
      return { ok: false, error: data.description || `Telegram sendDocument HTTP ${resp.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendTelegramPhoto(opts: {
  botToken: string;
  chatId: string;
  filePath: string;
  filename?: string;
  caption?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (!fs.existsSync(opts.filePath)) {
    return { ok: false, error: `图片不存在：${opts.filePath}` };
  }
  try {
    const buf = fs.readFileSync(opts.filePath);
    const filename = opts.filename || path.basename(opts.filePath);
    const form = new FormData();
    form.append('chat_id', opts.chatId);
    if (opts.caption) form.append('caption', opts.caption.slice(0, 1024));
    form.append('photo', new Blob([buf], { type: guessMimeFromPath(filename) }), filename);

    const resp = await fetch(`https://api.telegram.org/bot${opts.botToken}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!resp.ok || data.ok === false) {
      return { ok: false, error: data.description || `Telegram sendPhoto HTTP ${resp.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string
): Promise<{ ok: boolean; buffer?: Buffer; filePath?: string; filename?: string; error?: string }> {
  try {
    const fResp = await fetch(
      `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { signal: AbortSignal.timeout(15_000) }
    );
    const fJson = (await fResp.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: { file_path?: string };
    };
    if (!fResp.ok || !fJson.ok || !fJson.result?.file_path) {
      return { ok: false, error: fJson.description || `Telegram getFile HTTP ${fResp.status}` };
    }
    const remotePath = fJson.result.file_path;
    const dlResp = await fetch(`https://api.telegram.org/file/bot${botToken}/${remotePath}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!dlResp.ok) {
      return { ok: false, error: `Telegram 文件下载失败 (HTTP ${dlResp.status})` };
    }
    const buffer = Buffer.from(await dlResp.arrayBuffer());
    return {
      ok: true,
      buffer,
      filePath: remotePath,
      filename: path.basename(remotePath) || 'file.bin',
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Keep unused type import clean if needed
export type _RemoteCfgRef = RemoteChannelConfig;
