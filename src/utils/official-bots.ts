import crypto from 'node:crypto';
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
 *    - Cached tenant_access_token/internal + im/v1/messages reply & send
 *    - Custom group webhook HMAC-SHA256 signing
 * 3. WeCom (企业微信 Official Self-Built App: qyapi.weixin.qq.com):
 *    - WXBizMsgCrypt SHA1 msg_signature verification
 *    - AES-256-CBC + 32-byte PKCS#7 decrypt/encrypt (EncodingAESKey)
 *    - Cached cgi-bin/gettoken + cgi-bin/message/send
 */

// PKCS#8 DER prefix for a raw 32-byte Ed25519 private seed (RFC 8410)
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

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
  const cacheKey = `qq:${appId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const resp = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret }),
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
  const cacheKey = `feishu:${appId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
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
    }
  );
  return { ok: resp.ok, status: resp.status };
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
  const cacheKey = `wecom:${corpId}:${corpSecret.slice(0, 6)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`;
  const resp = await fetch(url);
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
    }
  );
  const data = (await resp.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
  return { ok: resp.ok && data.errcode === 0, status: resp.status, errcode: data.errcode, errmsg: data.errmsg };
}

// Keep unused type import clean if needed
export type _RemoteCfgRef = RemoteChannelConfig;
