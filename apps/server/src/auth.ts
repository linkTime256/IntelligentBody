// 登录、权限与签名链接。
// - 第一次打开时创建管理员账号；之后所有页面和接口都需要登录
// - 登录态是签名 Cookie，改密码或停用账号后立即失效
// - IM 回调、执行节点、带签名的文件链接走各自的校验，不需要登录
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.ts';
import { db } from './store/db.ts';
import { createUser, getPwHash, getUser, userCount, type User } from './store/users.ts';

function hmacKey() {
  const r = db.prepare("SELECT value FROM settings WHERE key = 'auth_hmac_key'").get() as { value: string } | undefined;
  if (r) return Buffer.from(JSON.parse(r.value), 'base64');
  const k = crypto.randomBytes(32);
  db.prepare("INSERT INTO settings (key, value) VALUES ('auth_hmac_key', ?)").run(JSON.stringify(k.toString('base64')));
  return k;
}
const HMAC_KEY = hmacKey();
const mac = (s: string) => crypto.createHmac('sha256', HMAC_KEY).update(s).digest('base64url');

// ---------- 首次启动 ----------
// 旧版"访问密码"迁移为 admin 账号；或用环境变量直接创建管理员（适合 Docker 部署）
if (userCount() === 0) {
  const legacy = db.prepare("SELECT value FROM settings WHERE key = 'access_password_hash'").get() as { value: string } | undefined;
  const envUser = process.env.ADMIN_USERNAME || 'admin';
  const envPw = process.env.ADMIN_PASSWORD || process.env.ACCESS_PASSWORD;
  try {
    if (legacy) {
      createUser({ username: envUser, display_name: '管理员', pw_hash: JSON.parse(legacy.value) });
      console.log(`[auth] 已把原来的访问密码迁移为管理员账号「${envUser}」，用原密码登录`);
    } else if (envPw) {
      createUser({ username: envUser, display_name: '管理员', password: envPw });
      console.log(`[auth] 已按环境变量创建管理员账号「${envUser}」`);
    }
  } catch (e) {
    console.error('[auth] 创建管理员失败：', (e as Error).message);
  }
}
export const needsSetup = () => userCount() === 0;

// ---------- 登录态 Cookie：用户编号.过期时间.签名（签名包含密码摘要，改密码后旧 Cookie 失效） ----------
const COOKIE = 'zq_session';
const pwTag = (uid: string) => crypto.createHash('sha256').update(getPwHash(uid)).digest('base64url').slice(0, 12);

export function issueCookie(res: ServerResponse, user: User, remember = true) {
  const days = remember ? 30 : 1;
  const exp = Date.now() + days * 86400_000;
  const v = `${user.id}.${exp}.${mac(`s:${user.id}:${exp}:${pwTag(user.id)}`)}`;
  res.setHeader('Set-Cookie', `${COOKIE}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${config.publicUrl.startsWith('https') ? '; Secure' : ''}`);
}
export function clearCookie(res: ServerResponse) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function userFromCookie(req: IncomingMessage): User | null {
  const m = String(req.headers.cookie ?? '').match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return null;
  const [uid, exp, sig] = m[1].split('.');
  if (!uid || Number(exp) < Date.now() || !sig) return null;
  const expect = mac(`s:${uid}:${exp}:${pwTag(uid)}`);
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  const u = getUser(uid);
  return u && !u.disabled ? u : null;
}

// ---------- 登录失败限流：同一 IP 15 分钟内最多 10 次 ----------
const attempts = new Map<string, number[]>();
export function loginThrottled(ip: string) {
  const now = Date.now();
  const list = (attempts.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
  attempts.set(ip, list);
  return list.length >= 10;
}
export function recordFailure(ip: string) {
  attempts.set(ip, [...(attempts.get(ip) ?? []), Date.now()]);
}
// 只有在反向代理后面（设置了 TRUST_PROXY=1）才信任 X-Forwarded-For，否则攻击者可以伪造它绕过限流
export const clientIp = (req: IncomingMessage) =>
  (process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || '';

// ---------- 签名链接（发到 IM 里的文件下载地址） ----------
export function signedPath(pathname: string, ttlSec = 7 * 86400) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${pathname}?exp=${exp}&sig=${mac(`${pathname}:${exp}`)}`;
}
export function verifySigned(pathname: string, q: URLSearchParams) {
  const exp = Number(q.get('exp'));
  const sig = q.get('sig') ?? '';
  return exp * 1000 > Date.now() && sig === mac(`${pathname}:${exp}`);
}
export const publicLink = (p: string) => (config.publicUrl ? config.publicUrl + p : '');

// ---------- 接口访问控制 ----------
const OPEN = [/^\/api\/health$/, /^\/api\/auth\//, /^\/api\/im\/[^/]+\/callback$/, /^\/api\/node-agent\//];
// 只有管理员能用的接口
const ADMIN = [
  /^\/api\/integrations/,
  /^\/api\/nodes/,
  /^\/api\/skills/,
  /^\/api\/users/,
  /^\/api\/audit/,
  /^\/api\/im\/bindings/,
  /^\/api\/sandbox\/(allowlist|egress-logs)/,
];
const ADMIN_WRITE = [/^\/api\/settings/, /^\/api\/contacts/];

export type AuthResult = { ok: true; user: User | null; signed?: boolean } | { ok: false; status: number; body: Record<string, unknown> };

export function authorize(req: IncomingMessage): AuthResult {
  const url = new URL(req.url ?? '/', 'http://x');
  if (OPEN.some((r) => r.test(url.pathname))) return { ok: true, user: userFromCookie(req) };
  if (/^\/api\/files\/[^/]+\/download$/.test(url.pathname) && verifySigned(url.pathname, url.searchParams)) return { ok: true, user: null, signed: true };
  if (needsSetup()) return { ok: false, status: 401, body: { error: '请先创建管理员账号', setup: true } };
  const user = userFromCookie(req);
  if (!user) return { ok: false, status: 401, body: { error: '请先登录', login: true } };
  const isAdmin = user.role === 'admin';
  if (!isAdmin && ADMIN.some((r) => r.test(url.pathname))) return { ok: false, status: 403, body: { error: '只有管理员可以这样做' } };
  if (!isAdmin && req.method !== 'GET' && ADMIN_WRITE.some((r) => r.test(url.pathname))) return { ok: false, status: 403, body: { error: '只有管理员可以修改' } };
  return { ok: true, user };
}

export const userOf = (req: IncomingMessage): User | null => (req as any).zqUser ?? null;
