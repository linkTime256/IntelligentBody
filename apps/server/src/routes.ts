// 对接相关接口：登录、消息渠道、IM 应用、业务系统、执行节点、通讯录、定时任务
import fs from 'node:fs';
import path from 'node:path';
import { router } from './api.ts';
import { clearCookie, clientIp, issueCookie, loginThrottled, needsSetup, publicLink, recordFailure, userFromCookie, userOf } from './auth.ts';
import { checkPassword, createUser, listUsers, updateUser, verifyLogin, type User } from './store/users.ts';
import { db } from './store/db.ts';
import { config } from './config.ts';
import { HttpError, sendText } from './http/router.ts';
import { BOT_LABEL, getBot, sendBot, validateWebhook } from './integrations/bots.ts';
import { handleCallback, ImError, providerFor } from './integrations/im/gateway.ts';
import { callConnector, normalizeOps, parseOpenApi, type HttpCfg } from './connectors/http.ts';
import { runWeb, type WebCfg } from './connectors/browser.ts';
import { authNode, complete, createNode, JOB_LABEL, nodeOnline, poll, recentJobs, rotateToken, runJob, type NodeCfg } from './nodes/hub.ts';
import { enableLocal, isLocal, localStatus, NODE_SCRIPT, serverAddress, shellLauncher, startCommand, startLocal, stopLocal, windowsLauncher } from './nodes/launcher.ts';
import { deleteSchedule, describeSchedule, fire, getSchedule, listSchedules, saveSchedule, setEnabled } from './scheduler/scheduler.ts';
import { deleteSkill, listSkills, setSkillAccess, setSkillEnabled } from './agent/skills.ts';
import { setMonthlyQuota, usageSummary } from './store/usage.ts';
import { deleteKnowledgeDoc, listKnowledgeDocs, saveKnowledgeDoc } from './store/knowledge.ts';
import {
  deleteContact,
  deleteIntegration,
  getIntegration,
  getSecrets,
  listBindings,
  listContacts,
  listIntegrations,
  maskedSecrets,
  saveContact,
  saveIntegration,
  type Integration,
  type IntegrationType,
} from './store/integrations.ts';
import * as repo from './store/repo.ts';

const TYPES: IntegrationType[] = ['bot.wecom', 'bot.dingtalk', 'bot.feishu', 'app.wecom', 'app.dingtalk', 'app.feishu', 'conn.http', 'conn.web'];

// ---------- 登录与账号 ----------
const userView = (u: User) => ({ id: u.id, username: u.username, display_name: u.display_name, role: u.role, disabled: u.disabled, created_at: u.created_at, last_login_at: u.last_login_at });

router.get('/api/auth/status', ({ req }) => {
  const u = userFromCookie(req);
  return { setup: needsSetup(), user: u ? userView(u) : null, public_url: config.publicUrl || null };
});
// 第一次使用：创建管理员（只在还没有任何账号时可用）
router.post('/api/auth/setup', async ({ req, res, body }) => {
  if (!needsSetup()) throw new HttpError(409, '已经有管理员了，请直接登录');
  const b = await body();
  try {
    const u = createUser({ username: String(b.username ?? ''), display_name: b.display_name, password: String(b.password ?? '') });
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), u.id);
    issueCookie(res, u);
    return userView(u);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
router.post('/api/auth/login', async ({ req, res, body }) => {
  const ip = clientIp(req);
  if (loginThrottled(ip)) throw new HttpError(429, '尝试次数太多，请 15 分钟后再试');
  const b = await body();
  await new Promise((r) => setTimeout(r, 200));
  let u: User | null;
  try {
    u = verifyLogin(String(b.username ?? ''), String(b.password ?? ''));
  } catch (e) {
    throw new HttpError(403, (e as Error).message);
  }
  if (!u) {
    recordFailure(ip);
    throw new HttpError(401, '用户名或密码不对');
  }
  issueCookie(res, u, b.remember !== false);
  return userView(u);
});
router.post('/api/auth/logout', ({ res }) => {
  clearCookie(res);
  return { ok: true };
});
// 修改自己的资料和密码
router.put('/api/account', async ({ req, res, body }) => {
  const u = userOf(req);
  if (!u) throw new HttpError(401, '请先登录');
  const b = await body();
  try {
    if (b.new_password) {
      if (!checkPassword(u.id, String(b.current_password ?? ''))) throw new Error('当前密码不对');
      updateUser(u.id, { password: String(b.new_password) });
    }
    const nu = updateUser(u.id, { display_name: b.display_name });
    if (b.new_password) issueCookie(res, nu); // 改密码后旧的登录全部失效，当前浏览器重新签发
    return userView(nu);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});

// ---------- 成员管理（管理员） ----------
router.get('/api/users', () =>
  listUsers().map((u) => ({ ...userView(u), session_count: (db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ? AND archived = 0').get(u.id) as any).n })),
);
router.post('/api/users', async ({ body }) => {
  const b = await body();
  try {
    return userView(createUser({ username: String(b.username ?? ''), display_name: b.display_name, password: String(b.password ?? ''), role: b.role === 'admin' ? 'admin' : 'member' }));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
router.put('/api/users/:id', async ({ req, params, body }) => {
  const b = await body();
  if (params.id === userOf(req)?.id && (b.disabled || (b.role && b.role !== 'admin'))) throw new HttpError(400, '不能停用自己或取消自己的管理员身份');
  try {
    return userView(updateUser(params.id, { display_name: b.display_name, role: b.role, disabled: b.disabled, password: b.password || undefined }));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});

// ---------- 集成（渠道 / 应用 / 系统） ----------
function view(i: Integration) {
  const extra: Record<string, unknown> = {};
  if (i.type.startsWith('app.')) {
    const p = `/api/im/${i.id}/callback`;
    extra.callback_path = p;
    extra.callback_url = publicLink(p) || null;
  }
  if (i.type === 'node') extra.online = nodeOnline(i.id);
  return { ...i, secrets: maskedSecrets(i.id), ...extra };
}

function validate(type: string, cfg: any, secrets: any, isNew: boolean) {
  if (!TYPES.includes(type as IntegrationType)) throw new HttpError(400, '不支持的类型');
  if (type.startsWith('bot.') && (isNew || secrets?.webhook) && !String(secrets?.webhook ?? '').startsWith('••••')) {
    try {
      validateWebhook(type, String(secrets?.webhook ?? ''));
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  if (type === 'conn.http' && cfg?.operations !== undefined) cfg.operations = normalizeOps(cfg.operations);
  if (type === 'conn.http') {
    try {
      const u = new URL(String(cfg?.base_url ?? ''));
      if (!['http:', 'https:'].includes(u.protocol)) throw 0;
    } catch {
      throw new HttpError(400, '请填写正确的系统地址，例如 https://oa.example.com/api');
    }
  }
  if (type === 'conn.web') {
    try {
      new URL(String(cfg?.start_url ?? ''));
    } catch {
      throw new HttpError(400, '请填写正确的网址');
    }
  }
  if (type === 'app.wecom' && secrets?.aes_key && !String(secrets.aes_key).startsWith('••••') && String(secrets.aes_key).length !== 43) throw new HttpError(400, 'EncodingAESKey 应为 43 位');
}

router.get('/api/integrations', ({ query }) => listIntegrations(query.get('prefix') ?? undefined).filter((i) => i.type !== 'node').map(view));
router.post('/api/integrations', async ({ body }) => {
  const b = await body();
  if (!String(b.name ?? '').trim()) throw new HttpError(400, '请填写名称');
  validate(b.type, b.config, b.secrets, true);
  return view(saveIntegration({ type: b.type, name: String(b.name).trim(), config: b.config ?? {}, secrets: b.secrets ?? {}, enabled: b.enabled }));
});
router.put('/api/integrations/:id', async ({ params, body }) => {
  const old = getIntegration(params.id);
  if (!old) throw new HttpError(404, '不存在');
  const b = await body();
  validate(old.type, b.config ?? old.config, b.secrets, false);
  return view(saveIntegration({ id: old.id, type: old.type, name: String(b.name ?? old.name).trim(), config: b.config ?? old.config, secrets: b.secrets, enabled: b.enabled }));
});
router.del('/api/integrations/:id', ({ params }) => {
  deleteIntegration(params.id);
  return { ok: true };
});

// 测试连接：群机器人发一条测试消息；应用获取令牌；接口系统请求一次；网页系统打开首页
router.post('/api/integrations/:id/test', async ({ params, body }) => {
  const i = getIntegration(params.id);
  if (!i) throw new HttpError(404, '不存在');
  const b = await body();
  try {
    if (i.type.startsWith('bot.')) return { ok: true, message: await sendBot(getBot(i.id)!, String(b.text || '这是一条来自智能躯体的测试消息，看到说明配置成功了。')) };
    if (i.type.startsWith('app.')) return { ok: true, message: await providerFor(i).test(i) };
    if (i.type === 'conn.http') {
      const r = await callConnector(i as Integration<HttpCfg>, { method: 'GET', path: String(b.path || '') || '/' });
      return { ok: r.status < 400, message: `HTTP ${r.status}：${r.text.slice(0, 300) || r.contentType}` };
    }
    if (i.type === 'conn.web') {
      const text = await runWeb(i as Integration<WebCfg>, [], { readFile: async () => null, writeFile: async () => {} });
      return { ok: true, message: text.slice(0, 400) };
    }
    return { ok: false, message: '这个类型不支持测试' };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
});

// 解析 OpenAPI / Swagger：粘贴内容或填文档地址
router.post('/api/integrations/openapi-parse', async ({ body }) => {
  const b = await body();
  let doc: any;
  try {
    if (b.url) {
      const res = await fetch(String(b.url), { signal: AbortSignal.timeout(15_000) });
      doc = await res.json();
    } else doc = typeof b.text === 'string' ? JSON.parse(b.text) : b.doc;
    const r = parseOpenApi(doc);
    return { base_url: r.base_url ?? null, operations: r.operations, title: doc.info?.title ?? null };
  } catch (e) {
    throw new HttpError(400, `解析失败：${(e as Error).message}（目前支持 JSON 格式的 OpenAPI 3 / Swagger 2）`);
  }
});

// ---------- IM 回调（企业微信 / 钉钉 / 飞书 推送到这里） ----------
async function imCallback(ctx: Parameters<Parameters<typeof router.get>[1]>[0]) {
  try {
    const r = await handleCallback(ctx.params.id, ctx);
    if (typeof r.body === 'string') return sendText(ctx.res, r.status ?? 200, r.body, r.contentType ?? 'text/plain; charset=utf-8');
    ctx.res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8' });
    ctx.res.end(JSON.stringify(r.body));
  } catch (e) {
    const status = e instanceof ImError ? e.status : 500;
    if (status === 500) console.error('[im]', e);
    sendText(ctx.res, status, (e as Error).message);
  }
}
router.get('/api/im/:id/callback', imCallback);
router.post('/api/im/:id/callback', imCallback);
router.get('/api/im/bindings', () => listBindings().map((b) => ({ ...b, reply: undefined, session_title: repo.getSession(b.session_id)?.title })));

// ---------- 通讯录 ----------
router.get('/api/contacts', () => listContacts());
router.post('/api/contacts', async ({ body }) => {
  const b = await body();
  if (!String(b.name ?? '').trim()) throw new HttpError(400, '请填写姓名');
  return saveContact({ ...b, id: undefined, name: String(b.name).trim() });
});
router.put('/api/contacts/:id', async ({ params, body }) => saveContact({ ...(await body()), id: params.id }));
router.del('/api/contacts/:id', ({ params }) => {
  deleteContact(params.id);
  return { ok: true };
});

// ---------- 执行节点 ----------
// server：前端传来的「用户打开网页用的地址」，节点程序用它连回平台
const addr = (req: any, hint?: unknown) => serverAddress(hint, req.headers?.host);
const nodeView = (n: Integration<NodeCfg>) => ({ ...view(n), secrets: undefined, jobs: recentJobs(n.id), local: isLocal(n), local_status: isLocal(n) ? localStatus(n.id) : undefined });
router.get('/api/nodes', () => listIntegrations('node').map((n) => nodeView(n as Integration<NodeCfg>)));
router.get('/api/nodes/local-info', () => ({ platform: process.platform, script: fs.existsSync(NODE_SCRIPT), public_url: config.publicUrl || null }));
router.post('/api/nodes', async ({ req, body }) => {
  const b = await body();
  if (!String(b.name ?? '').trim()) throw new HttpError(400, '请填写名称');
  const allow = (Array.isArray(b.allow) ? b.allow : ['http', 'browser', 'ui', 'file_put', 'file_get', 'screenshot']).filter((k: string) => k in JOB_LABEL);
  const { node, token } = createNode(String(b.name).trim(), allow, b.description);
  return { node: view(node), token, server: addr(req, b.server), command: startCommand(addr(req, b.server), token, allow) };
});
// 平台和桌面软件在同一台电脑：平台自己启动节点程序，什么都不用装
router.post('/api/nodes/local', async ({ body }) => {
  const b = await body();
  const allow = (Array.isArray(b.allow) && b.allow.length ? b.allow : ['http', 'browser', 'ui', 'file_put', 'file_get', 'screenshot', 'shell']).filter((k: string) => k in JOB_LABEL);
  const n = enableLocal(allow);
  for (let i = 0; i < 40 && !nodeOnline(n.id); i++) await new Promise((r) => setTimeout(r, 250));
  return { ...nodeView(n), online: nodeOnline(n.id) };
});
router.put('/api/nodes/:id', async ({ params, body }) => {
  const n = getIntegration(params.id) as Integration<NodeCfg> | undefined;
  if (!n) throw new HttpError(404, '节点不存在');
  const b = await body();
  const allow = Array.isArray(b.allow) ? b.allow.filter((k: string) => k in JOB_LABEL) : n.config.allow;
  const saved = saveIntegration({ id: n.id, type: 'node', name: String(b.name ?? n.name), config: { ...n.config, allow, description: b.description ?? n.config.description }, enabled: b.enabled }) as Integration<NodeCfg>;
  if (isLocal(saved)) saved.enabled ? startLocal(saved) : stopLocal(saved.id);
  return view(saved);
});
// 查看启动命令（令牌加密保存在平台上，随时可以再看）
router.get('/api/nodes/:id/command', ({ req, params, query }) => {
  const n = getIntegration(params.id) as Integration<NodeCfg> | undefined;
  if (!n) throw new HttpError(404, '节点不存在');
  const server = addr(req, query.get('server'));
  return { server, command: startCommand(server, getSecrets(n.id).token ?? '', n.config.allow ?? []) };
});
// 下载双击就能运行的启动文件
router.get('/api/nodes/:id/launcher', ({ req, res, params, query }) => {
  const n = getIntegration(params.id) as Integration<NodeCfg> | undefined;
  if (!n) throw new HttpError(404, '节点不存在');
  const server = addr(req, query.get('server'));
  const token = getSecrets(n.id).token ?? '';
  const mac = query.get('os') === 'mac';
  const body = mac ? shellLauncher(server, token, n.config.allow ?? []) : windowsLauncher(n.name, server, token, n.config.allow ?? []);
  const file = mac ? `启动智能躯体节点-${n.name}.command` : `启动智能躯体节点-${n.name}.bat`;
  res.writeHead(200, { 'Content-Type': mac ? 'text/x-shellscript; charset=utf-8' : 'application/x-bat; charset=utf-8', 'Content-Disposition': `attachment; filename="node-launcher${mac ? '.command' : '.bat'}"; filename*=UTF-8''${encodeURIComponent(file)}`, 'Cache-Control': 'no-store' });
  res.end(body);
});
// 电脑自检：在那台电脑上把看屏幕、认字、打字、核对、让开各跑一遍，结果和截图显示在网页上
const selftestDir = (id: string) => path.join(config.dataDir, 'selftest', id.replace(/[^\w-]/g, ''));
router.post('/api/nodes/:id/selftest', async ({ params }) => {
  const n = getIntegration(params.id) as Integration<NodeCfg> | undefined;
  if (!n) throw new HttpError(404, '电脑不存在');
  if (!nodeOnline(n.id)) throw new HttpError(409, `「${n.name}」现在不在线`);
  const allow = n.config.allow ?? [];
  if (!allow.includes('ui') || !allow.includes('screenshot')) throw new HttpError(400, `「${n.name}」需要开启"操作桌面软件"和"截屏"权限才能自检`);
  const r: any = await runJob(n.id, 'ui', { selftest: true }, 150_000);
  const dir = selftestDir(n.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [k, v] of Object.entries(r.images ?? {})) if (/^\w+$/.test(k)) fs.writeFileSync(path.join(dir, `${k}.jpg`), Buffer.from(String(v), 'base64'));
  const result = { at: new Date().toISOString(), version: r.version, checks: (r.checks ?? []).map((c: any) => ({ ...c, image: r.images?.[c.key] ? `/api/nodes/${n.id}/selftest/${c.key}.jpg` : undefined })) };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  return result;
});
router.get('/api/nodes/:id/selftest', ({ params }) => {
  const f = path.join(selftestDir(params.id), 'result.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
});
router.get('/api/nodes/:id/selftest/:img', ({ res, params }) => {
  if (!/^\w+\.jpg$/.test(params.img)) throw new HttpError(400, '图片名不对');
  const f = path.join(selftestDir(params.id), params.img);
  if (!fs.existsSync(f)) throw new HttpError(404, '截图不存在');
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(f));
});

router.post('/api/nodes/:id/token', ({ req, params, query }) => {
  const n = getIntegration(params.id) as Integration<NodeCfg> | undefined;
  if (!n) throw new HttpError(404, '节点不存在');
  const token = rotateToken(params.id);
  if (isLocal(n)) startLocal(getIntegration(n.id) as Integration<NodeCfg>);
  const server = addr(req, query.get('server'));
  return { token, server, command: startCommand(server, token, n.config.allow ?? []) };
});
router.del('/api/nodes/:id', ({ params }) => {
  stopLocal(params.id);
  deleteIntegration(params.id);
  return { ok: true };
});

// 节点程序调用（用节点令牌认证，不需要登录）
router.post('/api/node-agent/poll', async ({ req, res, body }) => {
  const node = authNode(req.headers.authorization);
  if (!node) throw new HttpError(401, '令牌无效');
  const job = await poll(node, await body());
  if (!job) {
    res.writeHead(204).end();
    return;
  }
  return job;
});
router.post('/api/node-agent/result', async ({ req, body }) => {
  const node = authNode(req.headers.authorization);
  if (!node) throw new HttpError(401, '令牌无效');
  const b = await body();
  complete(node, String(b.job_id), !!b.ok, b.result);
  return { ok: true };
});
router.get('/api/node-agent/download', ({ res }) => {
  res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Disposition': 'attachment; filename="node.mjs"', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(NODE_SCRIPT));
});

// ---------- 定时任务 ----------
const schView = (s: ReturnType<typeof listSchedules>[number]) => ({ ...s, when: describeSchedule(s), session_title: s.session_id ? repo.getSession(s.session_id)?.title : null, owner_name: (db.prepare('SELECT display_name FROM users WHERE id = ?').get(s.owner_id) as any)?.display_name ?? null });
const mine = (req: any, id: string) => {
  const s = getSchedule(id);
  const u = userOf(req)!;
  if (!s || (u.role !== 'admin' && s.owner_id !== u.id)) throw new HttpError(404, '定时任务不存在');
  return s;
};
router.get('/api/schedules', ({ req, query }) => {
  const u = userOf(req)!;
  return listSchedules(u.role === 'admin' && query.get('all') === '1' ? null : u.id).map(schView);
});
router.post('/api/schedules', async ({ req, body }) => {
  try {
    return schView(saveSchedule({ ...(await body()), created_by: 'user', owner_id: userOf(req)!.id }));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
router.put('/api/schedules/:id', async ({ req, params, body }) => {
  mine(req, params.id);
  try {
    const b = await body();
    delete b.owner_id;
    return schView(saveSchedule({ ...b, id: params.id }));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
router.post('/api/schedules/:id/enabled', async ({ req, params, body }) => {
  mine(req, params.id);
  setEnabled(params.id, !!(await body()).enabled);
  return schView(getSchedule(params.id)!);
});
router.post('/api/schedules/:id/run', ({ req, params }) => {
  const s = mine(req, params.id);
  return fire(s, true);
});
router.del('/api/schedules/:id', ({ req, params }) => {
  mine(req, params.id);
  deleteSchedule(params.id);
  return { ok: true };
});

export const integrationTypeLabels = { ...BOT_LABEL, 'app.wecom': '企业微信应用', 'app.dingtalk': '钉钉应用', 'app.feishu': '飞书应用', 'conn.http': '接口系统', 'conn.web': '网页系统' };

// ---------- 技能管理（管理员） ----------
router.get('/api/skills', () => listSkills(false));
router.put('/api/skills/:id', async ({ params, body }) => {
  const b = await body();
  try {
    let s;
    if (b.enabled !== undefined) s = setSkillEnabled(params.id, !!b.enabled);
    if (b.access !== undefined) s = setSkillAccess(params.id, b.access);
    return s ?? listSkills(false).find((x) => x.id === params.id);
  } catch (e) {
    throw new HttpError(404, (e as Error).message);
  }
});
router.del('/api/skills/:id', ({ params }) => {
  deleteSkill(params.id);
  return { ok: true };
});

// ---------- 用量与费用看板 ----------
router.get('/api/usage', ({ req, query }) => {
  const u = userOf(req);
  const days = Number(query.get('days') ?? 30) || 30;
  return usageSummary({ days, userId: u?.role === 'admin' ? undefined : u?.id });
});
router.put('/api/usage/quota', async ({ req, body }) => {
  if (userOf(req)?.role !== 'admin') throw new HttpError(403, '只有管理员可以修改配额');
  const b = await body();
  setMonthlyQuota(Number(b.monthly_token_quota ?? 0));
  return { ok: true, quota: Number(b.monthly_token_quota ?? 0) };
});

// ---------- 组织知识库 ----------
router.get('/api/knowledge', ({ req }) => {
  const u = userOf(req);
  return listKnowledgeDocs(u?.role === 'admin' ? undefined : u?.id);
});
router.post('/api/knowledge', async ({ req, body }) => {
  if (userOf(req)?.role !== 'admin') throw new HttpError(403, '只有管理员可以上传知识文档');
  const b = await body();
  try {
    return saveKnowledgeDoc({
      title: String(b.title ?? ''),
      content: String(b.content ?? ''),
      category: b.category ? String(b.category) : '通用',
      access: b.access === 'admin' ? 'admin' : 'all',
      created_by: userOf(req)?.id,
    });
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
router.del('/api/knowledge/:id', ({ req, params }) => {
  if (userOf(req)?.role !== 'admin') throw new HttpError(403, '只有管理员可以删除知识文档');
  deleteKnowledgeDoc(params.id);
  return { ok: true };
});
