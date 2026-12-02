// 凭证保险库：Webhook 地址、签名密钥、系统账号密码、接口令牌等全部用 AES-256-GCM 加密后存库。
// 主密钥来自环境变量 ZQ_MASTER_KEY；没有设置时自动生成并保存在 data/master.key（请妥善备份，丢失后已存凭证无法解密）。
// 模型和前端永远拿不到明文：工具在服务端执行时才解密并注入请求。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

function loadKey(): Buffer {
  const env = process.env.ZQ_MASTER_KEY;
  if (env) return crypto.createHash('sha256').update(env).digest();
  const file = path.join(config.dataDir, 'master.key');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
    console.log(`[vault] 已生成主密钥 ${file}，请备份；生产环境建议改用环境变量 ZQ_MASTER_KEY`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8').trim()).digest();
}

const KEY = loadKey();

export function seal(data: unknown): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(data ?? {}), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function open<T = Record<string, string>>(sealed: string | null | undefined): T {
  if (!sealed) return {} as T;
  const [v, iv, tag, enc] = sealed.split(':');
  if (v !== 'v1') throw new Error('无法识别的凭证格式');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8'));
}

// 前端展示用：只显示是否已填写和末尾几位
export function maskSecrets(s: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v ? `••••${String(v).slice(-4)}` : '']));
}

// 合并更新：前端传回打码值或空值时保留原值
export function mergeSecrets(old: Record<string, string>, patch: Record<string, unknown> | undefined): Record<string, string> {
  const out = { ...old };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (typeof v !== 'string') continue;
    if (v.startsWith('••••')) continue;
    out[k] = v;
  }
  return out;
}

// 防止凭证明文出现在返回给模型的内容里
export function redact(text: string, secrets: Record<string, string>): string {
  let t = text;
  for (const v of Object.values(secrets)) if (v && v.length >= 4) t = t.split(v).join('••••');
  return t;
}
