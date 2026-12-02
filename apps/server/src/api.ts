// 对外接口：REST 发起动作，SSE 推送事件
import fs from 'node:fs';
import path from 'node:path';
import type { Settings } from '../../../packages/contracts/src/index.ts';
import type { IncomingMessage } from 'node:http';
import { HttpError, Router } from './http/router.ts';
import { userOf } from './auth.ts';
import { appendEvent, bus, listEvents } from './store/events.ts';
import * as repo from './store/repo.ts';
import { abortRun } from './agent/runtime.ts';
import { testModel } from './agent/models.ts';
import { testVision } from './agent/vision-check.ts';
import * as svc from './services/sessions.ts';

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof svc.ServiceError) throw new HttpError(e.status, e.message);
    throw e;
  }
}
import { deliveriesDir } from './agent/tools.ts';
import { config } from './config.ts';
import { createSnapshot, listSnapshots, quotaBytes, quotaCheck, restoreSnapshot, sandbox, securityWarnings, snapshotsSupported, usage } from './sandbox/index.ts';
import { getAllowlist, readLogs, setAllowlist } from './sandbox/egress.ts';

export const router = new Router();

const must = <T>(v: T | undefined, msg = '不存在'): T => {
  if (!v) throw new HttpError(404, msg);
  return v;
};

// 只能访问自己的会话（管理员可以访问所有人的）
function ownSession(req: IncomingMessage, id: string) {
  const s = repo.getSession(id);
  const u = userOf(req);
  if (!s || !u || (u.role !== 'admin' && s.user_id !== u.id)) throw new HttpError(404, '会话不存在');
  return s;
}
const me = (req: IncomingMessage) => {
  const u = userOf(req);
  if (!u) throw new HttpError(401, '请先登录');
  return u;
};
const listFor = (req: IncomingMessage, q: URLSearchParams) => {
  const u = me(req);
  return repo.listSessions(u.role === 'admin' && q.get('all') === '1' ? null : u.id, q.get('q') ?? '');
};

router.get('/api/health', () => ({ ok: true, sandbox: sandbox.name }));

// ---------- 会话 ----------
router.get('/api/sessions', ({ req, query }) => listFor(req, query));

router.post('/api/sessions', async ({ req, body }) => {
  const b = await body();
  return repo.createSession(b.title, me(req).id);
});

router.get('/api/sessions/:id', ({ req, params }) => ownSession(req, params.id));

router.put('/api/sessions/:id', async ({ req, params, body }) => {
  ownSession(req, params.id);
  const b = await body();
  if (b.title) repo.renameSession(params.id, String(b.title));
  return repo.getSession(params.id);
});

router.del('/api/sessions/:id', ({ req, params }) => {
  ownSession(req, params.id);
  const run = repo.activeRun(params.id);
  if (run) {
    repo.setRunStatus(run.id, 'cancelled');
    abortRun(run.id);
  }
  repo.archiveSession(params.id);
  sandbox.hibernate(params.id).catch(() => {});
  return { ok: true };
});

// 发消息：没有进行中的任务就新建一个 Run；有的话作为"插话"追加，下一轮自动带上
router.post('/api/sessions/:id/messages', async ({ req, params, body }) => {
  ownSession(req, params.id);
  const b = await body();
  return wrap(() => svc.postMessage(params.id, String(b.text ?? '')));
});

router.post('/api/sessions/:id/cancel', ({ req, params }) => {
  ownSession(req, params.id);
  const run = repo.activeRun(params.id);
  if (run) {
    repo.setRunStatus(run.id, 'cancelled', '用户停止了任务');
    abortRun(run.id);
  }
  return { ok: true };
});

router.get('/api/sessions/:id/events', ({ req, params, query }) => (ownSession(req, params.id), listEvents(params.id, Number(query.get('since') ?? 0))));

// SSE：先补发 since 之后的事件，再实时推送
router.get('/api/sessions/:id/stream', ({ req, res, params, query }) => {
  const sid = ownSession(req, params.id).id;
  const since = Number(req.headers['last-event-id'] ?? query.get('since') ?? 0);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  let last = since;
  const send = (ev: { seq: number }) => {
    if (ev.seq <= last) return;
    last = ev.seq;
    res.write(`id: ${ev.seq}\nevent: event\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  for (const ev of listEvents(sid, since)) send(ev);
  const onMsg = (m: any) => {
    if (m.kind === 'event') send(m.event);
    else res.write(`event: live\ndata: ${JSON.stringify(m.delta)}\n\n`);
  };
  bus.on(`session:${sid}`, onMsg);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    bus.off(`session:${sid}`, onMsg);
  });
});

// 会话列表的变化通知（左侧列表实时刷新状态）
router.get('/api/stream/sessions', ({ req, res, query }) => {
  me(req);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('retry: 3000\n\n');
  let pending = false;
  const onChange = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      res.write(`event: sessions\ndata: ${JSON.stringify(listFor(req, query))}\n\n`);
    }, 150);
  };
  bus.on('session-list', onChange);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    bus.off('session-list', onChange);
  });
});

// ---------- 审批 ----------
router.post('/api/approvals/:id/decision', async ({ req, params, body }) => {
  const apr = must(repo.getApproval(params.id), '审批单不存在');
  ownSession(req, apr.session_id);
  const b = await body();
  wrap(() => svc.decide(params.id, b.decision === 'approve' ? 'approve' : 'reject', `网页:${me(req).display_name}`, b.scope === 'session' ? 'session' : 'once'));
  return { ok: true };
});

router.post('/api/questions/:id/answer', async ({ req, params, body }) => {
  const apr = must(repo.getApproval(params.id), '这个问题不存在');
  ownSession(req, apr.session_id);
  const b = await body();
  wrap(() => svc.answerQuestion(params.id, { rows: Array.isArray(b.rows) ? b.rows : [], cancelled: !!b.cancelled, note: b.note }, `网页:${me(req).display_name}`));
  return { ok: true };
});

// ---------- 文件 ----------
// 上传附件：放进工作区的 uploads/ 目录，并告诉 AI（随下一条消息一起看到）
router.post('/api/sessions/:id/uploads', async ({ req, params, query, raw }) => {
  ownSession(req, params.id);
  const name = String(query.get('name') ?? 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'file';
  const data = await raw();
  if (!data.length) throw new HttpError(400, '文件是空的');
  if (data.length > 100 * 1024 * 1024) throw new HttpError(413, '单个文件不能超过 100 MB');
  const over = await quotaCheck(params.id, data.length);
  if (over) throw new HttpError(413, over);
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let rel = `uploads/${name}`;
  for (let i = 2; await sandbox.readFile(params.id, rel); i++) rel = `uploads/${base}(${i})${ext}`;
  await sandbox.writeFile(params.id, rel, data);
  const active = repo.activeRun(params.id);
  appendEvent(params.id, active?.id ?? null, 'file.uploaded', { name, path: rel, size: data.length });
  return { name, path: rel, size: data.length };
});

router.get('/api/sessions/:id/files', ({ req, params }) => (ownSession(req, params.id), repo.listFiles(params.id)));

// 电脑操作员的截图（显示在步骤和确认卡片里）
router.get('/api/sessions/:id/screens', async ({ req, res, params, query }) => {
  ownSession(req, params.id);
  const rel = String(query.get('path') ?? '');
  if (!/^screens\/[\w-]+\/\d+\.jpg$/.test(rel)) throw new HttpError(400, '截图路径不对');
  const buf = await sandbox.readFile(params.id, rel);
  if (!buf) throw new HttpError(404, '截图已不存在');
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  res.end(buf);
});

// 交付文件保存在沙箱之外；旧版本交付的文件回退到从工作区读取
async function deliveredBytes(f: { id: string; session_id: string; path: string }) {
  const stored = path.join(deliveriesDir, f.id);
  if (fs.existsSync(stored)) return fs.readFileSync(stored);
  const buf = await sandbox.readFile(f.session_id, f.path).catch(() => null);
  if (!buf) throw new HttpError(404, '文件已不存在');
  return buf;
}

router.get('/api/files/:id/download', async ({ req, res, params }) => {
  const f = must(repo.getFile(params.id), '文件不存在');
  if (userOf(req)) ownSession(req, f.session_id); // 带签名的链接没有登录用户，已在入口校验过签名
  const buf = await deliveredBytes(f);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
});

// 预览文本文件内容（右侧面板）
router.get('/api/files/:id/preview', async ({ req, params }) => {
  const f = must(repo.getFile(params.id), '文件不存在');
  ownSession(req, f.session_id);
  const ext = path.extname(f.name).toLowerCase();
  const textLike = ['.md', '.txt', '.csv', '.json', '.js', '.ts', '.py', '.html', '.css', '.xml', '.yaml', '.yml', '.log', '.sql'].includes(ext);
  if (!textLike || f.size > 500_000) return { previewable: false };
  return { previewable: true, content: (await deliveredBytes(f)).toString('utf8') };
});

// ---------- 沙箱 ----------
router.get('/api/sandbox/status', () => ({
  driver: sandbox.name,
  isolation: sandbox.isolation(),
  network: config.sandbox.network,
  runtime: config.sandbox.runtime || null,
  image: config.sandbox.image,
  allowlist: getAllowlist(),
  quota_mb: config.sandbox.quotaMb,
  idle_minutes: config.sandbox.idleMinutes,
  timeout_sec: Math.round(config.sandbox.commandTimeoutMs / 1000),
  limits: sandbox.name === 'docker' ? { memory: config.sandbox.memory, cpus: config.sandbox.cpus, pids: config.sandbox.pids, user: config.sandbox.user } : null,
  snapshots: snapshotsSupported(),
  warnings: securityWarnings(),
}));

router.put('/api/sandbox/allowlist', async ({ body }) => {
  const b = await body();
  if (!Array.isArray(b.allowlist)) throw new HttpError(400, 'allowlist 需要是域名列表');
  return { allowlist: setAllowlist(b.allowlist.map(String)) };
});

router.get('/api/sandbox/egress-logs', ({ query }) => readLogs(Math.min(Number(query.get('limit') ?? 100), 500)));

router.get('/api/sessions/:id/sandbox', async ({ req, params }) => (ownSession(req, params.id), {
  state: await sandbox.state(params.id).catch(() => 'absent'),
  usage_bytes: await usage(params.id).catch(() => 0),
  quota_bytes: quotaBytes(),
  snapshots: snapshotsSupported() ? listSnapshots(params.id) : null,
}));

router.post('/api/sessions/:id/snapshots', async ({ req, params }) => {
  ownSession(req, params.id);
  if (repo.activeRun(params.id)) throw new HttpError(409, '任务正在运行，请等它结束后再保存快照');
  return createSnapshot(params.id);
});

router.post('/api/sessions/:id/snapshots/restore', async ({ req, params, body }) => {
  ownSession(req, params.id);
  const b = await body();
  if (repo.activeRun(params.id)) throw new HttpError(409, '任务正在运行，请等它结束后再恢复');
  await restoreSnapshot(params.id, String(b.name ?? ''));
  return { ok: true };
});

// ---------- 记忆 ----------
router.get('/api/memory', ({ req }) => repo.listMemory(me(req).id));

// 每个人自己决定要不要开启记忆
router.get('/api/memory/enabled', ({ req }) => ({ enabled: repo.memoryEnabled(me(req).id) }));
router.put('/api/memory/enabled', async ({ req, body }) => {
  const b = await body();
  repo.saveSettings({ [`memory_enabled:${me(req).id}`]: !!b.enabled } as any);
  return { enabled: !!b.enabled };
});

router.put('/api/memory', async ({ req, body }) => {
  const b = await body();
  const p = String(b.path ?? '').trim();
  if (!/^\/[\w\-一-龥/]+\.md$/.test(p)) throw new HttpError(400, '路径需要以 / 开头、以 .md 结尾');
  try {
    return repo.writeMemory(me(req).id, p, String(b.content ?? ''), b.version === undefined ? undefined : Number(b.version), 'user');
  } catch (e) {
    if (e instanceof repo.VersionConflict) throw new HttpError(409, '这个文件刚被修改过，请刷新后再保存');
    throw e;
  }
});

router.del('/api/memory', ({ req, query }) => {
  repo.deleteMemory(me(req).id, String(query.get('path')));
  return { ok: true };
});

// ---------- 设置 ----------
const mask = (k: string) => (k ? `${k.slice(0, 4)}••••${k.slice(-4)}` : '');

router.get('/api/settings', ({ req }) => {
  const s = repo.getSettings();
  // 成员只需要知道用的是哪个模型
  if (me(req).role !== 'admin') return { model_provider: s.model_provider, sandbox: sandbox.name };
  const { sandbox_allowlist: _a, ...rest } = s;
  const clean = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.includes(':') && !k.startsWith('auth_') && k !== 'access_password_hash'));
  return { ...clean, anthropic_api_key: mask(s.anthropic_api_key), openai_api_key: mask(s.openai_api_key), sandbox: sandbox.name };
});

router.put('/api/settings', async ({ body }) => {
  const b = (await body()) as Partial<Settings>;
  // 前端回传的是打码后的密钥时，不覆盖原值
  for (const k of ['anthropic_api_key', 'openai_api_key'] as const) if (b[k]?.includes('••••')) delete b[k];
  delete b.sandbox_allowlist; // 白名单走专门的接口
  delete (b as any).sandbox;
  for (const k of Object.keys(b)) if (k.includes(':') || k.startsWith('auth_') || k === 'access_password_hash') delete (b as any)[k];
  repo.saveSettings(b);
  return { ok: true };
});

// 用表单里当前填写的值测试模型连接（打码的密钥沿用已保存的）
router.post('/api/settings/test', async ({ body }) => {
  const b = (await body()) as Partial<Settings>;
  for (const k of ['anthropic_api_key', 'openai_api_key'] as const) if (b[k]?.includes('••••')) delete b[k];
  return testModel({ ...repo.getSettings(), ...b });
});

// 看图能力自测（用表单里当前填写的值）
router.post('/api/settings/test-vision', async ({ body }) => {
  const b = (await body()) as Partial<Settings>;
  for (const k of ['anthropic_api_key', 'openai_api_key'] as const) if (b[k]?.includes('••••')) delete b[k];
  return testVision({ ...repo.getSettings(), ...b });
});

router.get('/api/audit', ({ query }) =>
  repo.listAudit({ limit: Number(query.get('limit') ?? 100), before: Number(query.get('before') ?? 0) || undefined, q: query.get('q') ?? undefined, decision: query.get('decision') ?? undefined }),
);
