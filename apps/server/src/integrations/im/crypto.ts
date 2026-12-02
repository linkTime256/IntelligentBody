// 三家开放平台的回调加解密与签名
import crypto from 'node:crypto';

// ---------- 企业微信：msg_signature = sha1(sort(token, timestamp, nonce, encrypt))；AES-256-CBC，PKCS#7 按 32 字节补位 ----------
export function wecomSignature(token: string, timestamp: string, nonce: string, encrypt: string) {
  return crypto.createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join('')).digest('hex');
}

function wecomKey(aesKey: string) {
  const key = Buffer.from(aesKey + '=', 'base64');
  if (key.length !== 32) throw new Error('EncodingAESKey 应为 43 位');
  return key;
}

export function wecomDecrypt(aesKey: string, encrypted: string): { message: string; receiveId: string } {
  const key = wecomKey(aesKey);
  const d = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  d.setAutoPadding(false);
  let buf = Buffer.concat([d.update(Buffer.from(encrypted, 'base64')), d.final()]);
  const pad = buf[buf.length - 1];
  if (pad < 1 || pad > 32) throw new Error('解密失败：补位不正确');
  buf = buf.subarray(0, buf.length - pad);
  const len = buf.readUInt32BE(16);
  return { message: buf.subarray(20, 20 + len).toString('utf8'), receiveId: buf.subarray(20 + len).toString('utf8') };
}

export function wecomEncrypt(aesKey: string, message: string, receiveId: string) {
  const key = wecomKey(aesKey);
  const msg = Buffer.from(message, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(msg.length);
  let buf = Buffer.concat([crypto.randomBytes(16), len, msg, Buffer.from(receiveId, 'utf8')]);
  const pad = 32 - (buf.length % 32);
  buf = Buffer.concat([buf, Buffer.alloc(pad, pad)]);
  const c = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(buf), c.final()]).toString('base64');
}

// 简单的 XML 取值（企业微信回调只有一层，且使用 CDATA）
export function xmlValue(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`));
  return m ? (m[1] ?? m[2] ?? '') : '';
}

// ---------- 飞书：key = sha256(EncryptKey)；密文 = Base64(IV(16) + AES-256-CBC(PKCS#7)) ----------
export function feishuDecrypt(encryptKey: string, encrypted: string): string {
  const key = crypto.createHash('sha256').update(encryptKey).digest();
  const buf = Buffer.from(encrypted, 'base64');
  const d = crypto.createDecipheriv('aes-256-cbc', key, buf.subarray(0, 16));
  return Buffer.concat([d.update(buf.subarray(16)), d.final()]).toString('utf8');
}

export function feishuEncrypt(encryptKey: string, plain: string): string {
  const key = crypto.createHash('sha256').update(encryptKey).digest();
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, c.update(plain, 'utf8'), c.final()]).toString('base64');
}

// X-Lark-Signature = sha256(timestamp + nonce + encryptKey + body) 的十六进制
export function feishuSignature(timestamp: string, nonce: string, encryptKey: string, body: string) {
  return crypto.createHash('sha256').update(timestamp + nonce + encryptKey + body).digest('hex');
}

// ---------- 钉钉机器人回调：sign = Base64(HmacSHA256(appSecret, timestamp + "\n" + appSecret)) ----------
export function dingtalkCallbackSign(appSecret: string, timestamp: string) {
  return crypto.createHmac('sha256', appSecret).update(`${timestamp}\n${appSecret}`).digest('base64');
}

export const safeEqual = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
