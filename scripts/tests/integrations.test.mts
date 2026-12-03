// 对接功能全链路测试：npm run test:integrations
// 拦截发往企业微信 / 钉钉 / 飞书官方域名的请求，由模拟平台应答并检查格式、签名、令牌；
// 业务系统、网页系统用本地模拟服务；执行节点启动真实的节点程序。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-int-'));
Object.assign(process.env, { DATA_DIR: DATA, PORT: '38877', MODEL_PROVIDER: 'demo', SANDBOX_NETWORK: 'none', SANDBOX_PROXY_PORT: '38977', PUBLIC_URL: 'https://agent.example.com', OPERATOR_TEXT_FIRST: '0' });
const BASE = 'http://127.0.0.1:38877';
let fail = 0;
const ok = (n: string, c: boolean, d = '') => {
  if (!c) fail++;
  console.log(c ? '✅' : '❌', n, d);
};
const section = (t: string) => console.log(`\n—— ${t} ——`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 8000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await fn()) return true;
    await wait(100);
  }
  return false;
}

// ---------- 拦截官方域名 ----------
type Captured = { url: string; method: string; headers: Record<string, string>; body: any };
const sent: Captured[] = [];
const realFetch = globalThis.fetch;
const OFFICIAL = /^https:\/\/(qyapi\.weixin\.qq\.com|oapi\.dingtalk\.com|api\.dingtalk\.com|open\.feishu\.cn)\//;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (!OFFICIAL.test(url)) return realFetch(input, init);
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  let body: any = init.body;
  try {
    body = JSON.parse(init.body);
  } catch {}
  sent.push({ url, method: init.method ?? 'GET', headers, body });
  const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
  const u = new URL(url);
  if (u.pathname === '/cgi-bin/gettoken') return json(u.searchParams.get('corpsecret') === 'wx-secret' ? { errcode: 0, access_token: 'WX_TOKEN', expires_in: 7200 } : { errcode: 40001, errmsg: 'invalid credential' });
  if (u.pathname === '/cgi-bin/message/send') return json(u.searchParams.get('access_token') === 'WX_TOKEN' ? { errcode: 0 } : { errcode: 40014, errmsg: 'invalid token' });
  if (u.pathname === '/cgi-bin/webhook/send') return json({ errcode: 0, errmsg: 'ok' });
  if (u.pathname === '/open-apis/auth/v3/tenant_access_token/internal') return json(body.app_secret === 'fs-secret' ? { code: 0, tenant_access_token: 'FS_TOKEN', expire: 7200 } : { code: 10014, msg: 'app secret invalid' });
  if (u.pathname === '/open-apis/im/v1/messages') return json(headers.authorization === 'Bearer FS_TOKEN' ? { code: 0, data: {} } : { code: 99991663, msg: 'token invalid' });
  if (u.pathname.startsWith('/open-apis/bot/v2/hook/')) return json({ code: 0, msg: 'success' });
  if (u.pathname === '/robot/send') return json({ errcode: 0, errmsg: 'ok' });
  if (u.pathname === '/robot/sendBySession') return json({ errcode: 0 });
  if (u.pathname === '/v1.0/oauth2/accessToken') return json(body.appSecret === 'dt-secret' ? { accessToken: 'DT_TOKEN', expireIn: 7200 } : { code: 'invalid', message: 'bad secret' });
  if (u.pathname.startsWith('/v1.0/robot/')) return json(headers['x-acs-dingtalk-access-token'] === 'DT_TOKEN' ? { processQueryKey: 'x' } : { message: 'token' });
  return new Response('not found', { status: 404 });
}) as typeof fetch;

// ---------- 模拟业务系统 + 网页系统 ----------
const uploads: { name: string; size: number; fields: string }[] = [];
const orders: any[] = [{ id: 1, title: '采购打印纸', status: 'open' }];
const visionCalls: any[] = [];
const opScript = { mode: 'send' };
let visionGood = true;
const biz = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  const u = new URL(req.url!, 'http://x');
  const j = (s: number, o: unknown) => res.writeHead(s, { 'content-type': 'application/json' }).end(JSON.stringify(o));
  // 网页系统
  if (u.pathname === '/web/login') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<html><head><title>报销系统登录</title></head><body><form method="post" action="/web/do-login"><label for="u">用户名</label><input id="u" name="u"><label for="p">密码</label><input id="p" name="p" type="password"><button type="submit">登录</button></form></body></html>`);
  if (u.pathname === '/web/do-login') {
    const f = new URLSearchParams(raw.toString());
    if (f.get('u') === 'zhangsan' && f.get('p') === 'P@ssw0rd!') return res.writeHead(302, { location: '/web/home', 'set-cookie': 'sid=ok; Path=/' }).end();
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>登录失败</title>密码错误');
  }
  if (u.pathname === '/web/slow') {
    await new Promise((r) => setTimeout(r, 18_000));
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>慢页面</title><main>终于打开了</main>');
  }
  if (u.pathname === '/web/home') {
    if (!String(req.headers.cookie).includes('sid=ok')) return res.writeHead(302, { location: '/web/login' }).end();
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<title>报销系统首页</title>
<nav class="sidebar"><a href="#a">工作台</a><a href="#b">学生关注名单</a><a href="#c">课程安排分析</a><a href="#d">一卡通消费分析</a><a href="#e">图书借阅分析</a><a href="#f">系统管理</a></nav>
<main><h1>待审批报销单</h1><table><tr><th>单号</th><th>金额</th></tr><tr><td>BX-001</td><td>320.00</td></tr><tr><td>BX-002</td><td>1,080.50</td></tr></table>
<button id="enter" onclick="setTimeout(()=>{document.getElementById('mgr').style.display='block'},1500)">进入报销管理</button>
<section id="mgr" style="display:none"><h2>报销管理</h2><button onclick="setTimeout(()=>{document.getElementById('dlg').style.display='block'},800)">新建报销</button></section>
<div id="dlg" role="dialog" style="display:none"><h3>新建报销单</h3><div class="row"><span>金额</span><input class="x-input"></div><div class="row"><label for="memo">事由</label><input id="memo"></div>
<button onclick="this.closest('[role=dialog]').style.display='none';document.getElementById('ok').textContent='已创建报销单：金额 '+document.querySelector('.x-input').value+'，事由 '+document.getElementById('memo').value">保存</button></div>
<p id="ok"></p></main>`);
  }
  // 接口系统
  if (req.headers.authorization !== 'Bearer biz-token-123') return j(401, { error: 'unauthorized' });
  if (u.pathname === '/api/orders' && req.method === 'GET') return j(200, { items: orders.filter((o) => !u.searchParams.get('status') || o.status === u.searchParams.get('status')) });
  if (u.pathname === '/api/orders' && req.method === 'POST') {
    const b = JSON.parse(raw.toString());
    orders.push({ id: orders.length + 1, ...b, status: 'open' });
    return j(201, orders.at(-1));
  }
  if (u.pathname.match(/^\/api\/orders\/\d+$/) && req.method === 'GET') return j(200, orders.find((o) => `/api/orders/${o.id}` === u.pathname) ?? {});
  if (u.pathname === '/api/files' && req.method === 'POST') {
    const ct = String(req.headers['content-type']);
    const boundary = ct.split('boundary=')[1];
    const parts = raw.toString('latin1').split('--' + boundary);
    const file = parts.find((p) => p.includes('filename='))!;
    uploads.push({ name: Buffer.from(file.match(/filename="([^"]+)"/)![1], 'latin1').toString('utf8'), size: file.split('\r\n\r\n')[1].length - 2, fields: parts.filter((p) => p.includes('name=') && !p.includes('filename=')).map((p) => p.match(/name="([^"]+)"/)![1]).join(',') });
    return j(200, { ok: true });
  }
  if (u.pathname === '/vision/v1/chat/completions') {
    const b = JSON.parse(raw.toString() || '{}');
    visionCalls.push(b);
    const prompt: string = (b.messages?.[0]?.content ?? []).map((c: any) => c.text ?? '').join('');
    if (prompt.includes('"确定"按钮的中心')) return j(200, { choices: [{ message: { content: JSON.stringify(visionGood ? { x: 730, y: 720, text: '是否保存对“报表.xlsx”的修改？' } : { x: 250, y: 720, text: '' }) } }] });
    if (prompt.includes('替用户操作 Windows 电脑的操作员')) {
      const hist = prompt.split('已经做过的步骤：')[1].split('只输出一个 JSON')[0];
      const n = (hist.match(/^\d+\. /gm) || []).length;
      const say = (o: any) => j(200, { choices: [{ message: { content: '```json\n' + JSON.stringify(o) + '\n```' } }] });
      if (opScript.mode === 'ask' && !prompt.includes('用户补充：')) return say({ thought: '需要登录', action: { type: 'ask_user', question: '微信要扫码登录，请先在手机上确认' } });
      if (opScript.mode === 'ask') return say({ thought: '用户说好了', action: { type: 'done', summary: '已经登录' } });
      const plan: any[] = [
        { thought: '微信在列表里，切过去', action: { type: 'focus_window', title: '微信' }, expect: '微信到前台' },
        { thought: '点搜索框', action: { type: 'click', mark: 1 } },
        { thought: '输入联系人', action: { type: 'type', text: 'K&K小能手' } },
        { thought: '回车打开聊天', action: { type: 'key', keys: 'enter' } },
        { thought: '输入消息', action: { type: 'type', text: '宝，下班了么？' } },
        { thought: '点发送', action: { type: 'click', mark: 2 }, irreversible: false },
        { thought: '看到消息已发出', action: { type: 'done', summary: '聊天记录里能看到「宝，下班了么？」' } },
      ];
      return say(plan[Math.min(n, plan.length - 1)]);
    }
    return j(200, { choices: [{ message: { content: '{}' } }] });
  }
  if (u.pathname === '/api/export') return res.writeHead(200, { 'content-type': 'application/vnd.ms-excel' }).end(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]));
  j(404, { error: 'nf' });
});
await new Promise<void>((r) => biz.listen(38878, '127.0.0.1', r));
const BIZ = 'http://127.0.0.1:38878';

// ---------- 启动平台（同一进程，fetch 拦截对平台也生效） ----------
await import('../../apps/server/src/main.ts');
await wait(500);
const { wecomEncrypt, wecomSignature, feishuEncrypt, feishuSignature, dingtalkCallbackSign } = await import('../../apps/server/src/integrations/im/crypto.ts');
const { db } = await import('../../apps/server/src/store/db.ts');
const { findTool } = await import('../../apps/server/src/agent/tools.ts');
const { nextRun, describeCron } = await import('../../apps/server/src/scheduler/cron.ts');
const { tick } = await import('../../apps/server/src/scheduler/scheduler.ts');
const { buildBotPayload, dingtalkSign, feishuSign } = await import('../../apps/server/src/integrations/bots.ts');

let cookie = '';
{
  const st = await (await realFetch(BASE + '/api/auth/status')).json();
  const blocked = await realFetch(BASE + '/api/sessions');
  const r = await realFetch(BASE + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', display_name: '王经理', password: 'admin-pass-123' }) });
  cookie = String(r.headers.get('set-cookie')).split(';')[0];
  console.log(st.setup && blocked.status === 401 && r.status === 200 ? '✅ 第一次使用必须先创建管理员' : '❌ 首次创建管理员');
}
const api = async (method: string, url: string, body?: unknown, raw = false) => {
  const res = await realFetch(BASE + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (raw) return res;
  const t = await res.text();
  try {
    return { status: res.status, ...JSON.parse(t) };
  } catch {
    return { status: res.status, text: t };
  }
};
const events = async (sid: string) => (await (await realFetch(`${BASE}/api/sessions/${sid}/events?since=0`, { headers: cookie ? { cookie } : {} })).json()) as any[];
let testRunSeq = 0;
const toolCtx = (sid: string) => ({ sessionId: sid, runId: `test_${++testRunSeq}`, signal: new AbortController().signal });

// ===================================================================
section('群机器人：签名与消息格式');
{
  const ts = 1700000000000;
  const expectDt = encodeURIComponent(crypto.createHmac('sha256', 'SECxyz').update(`${ts}\nSECxyz`).digest('base64'));
  ok('钉钉加签算法', dingtalkSign('SECxyz', ts) === expectDt);
  ok('飞书加签算法', feishuSign('fsSec', 1700000000) === crypto.createHmac('sha256', '1700000000\nfsSec').update('').digest('base64'));
  const contact = { id: 'c', name: '张磊', mobile: '13800000001', wecom_userid: 'zhanglei', dingtalk_userid: null, feishu_open_id: 'ou_abc', note: null };
  const wx = buildBotPayload('bot.wecom', '请今天提交周报', { contacts: [contact], unknown: [], all: false }, {}).body as any;
  ok('企业微信 @人（手机号 + 账号）', wx.text.mentioned_mobile_list[0] === '13800000001' && wx.text.mentioned_list[0] === 'zhanglei');
  const dt = buildBotPayload('bot.dingtalk', '请今天提交周报', { contacts: [contact], unknown: [], all: false }, { keyword: '提醒' }, 'SECxyz', ts) as any;
  ok('钉钉：正文带 @手机号、自动补关键词、加签参数', dt.body.text.content.startsWith('【提醒】') && dt.body.text.content.includes('@13800000001') && dt.query === `&timestamp=${ts}&sign=${expectDt}`);
  const fs1 = buildBotPayload('bot.feishu', '周报', { contacts: [contact], unknown: [], all: true }, {}, 'fsSec', ts).body as any;
  ok('飞书：@所有人 + @open_id + 签名字段', fs1.content.text.includes('<at user_id="all">') && fs1.content.text.includes('ou_abc') && fs1.sign && fs1.timestamp === '1700000000');
}

section('消息渠道：保存、加密、真实发送');
{
  const bad = await api('POST', '/api/integrations', { type: 'bot.wecom', name: '假地址', secrets: { webhook: 'http://10.0.0.1/hook' } });
  ok('拒绝非官方 Webhook 地址（防止被改成内网地址）', bad.status === 400, bad.error);
  const bot = await api('POST', '/api/integrations', { type: 'bot.dingtalk', name: '项目群', config: { keyword: '提醒' }, secrets: { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=AAA', secret: 'SECxyz' } });
  ok('创建钉钉群机器人', bot.status === 200 && bot.secrets.webhook.startsWith('••••'), bot.secrets.webhook);
  const row = db.prepare('SELECT secrets FROM integrations WHERE id = ?').get(bot.id) as any;
  ok('Webhook 和密钥加密存库（数据库里看不到明文）', !row.secrets.includes('AAA') && !row.secrets.includes('SECxyz') && row.secrets.startsWith('v1:'));
  await api('POST', '/api/contacts', { name: '张磊', mobile: '13800000001' });
  sent.length = 0;
  const t = await api('POST', `/api/integrations/${bot.id}/test`, {});
  const req = sent.find((s) => s.url.startsWith('https://oapi.dingtalk.com/robot/send'));
  ok('测试发送：真的发出请求并带签名', t.ok && !!req && /&timestamp=\d+&sign=/.test(req.url), t.message);
  // 修改时传回打码值，不覆盖原密钥
  await api('PUT', `/api/integrations/${bot.id}`, { name: '项目群', config: { keyword: '提醒', auto_send: false }, secrets: { webhook: '••••=AAA', secret: '••••Cxyz' } });
  sent.length = 0;
  const tool = findTool('notify_send')!;
  ok('notify_send：默认需要确认（L3）', tool.risk({ message: 'x', channel: '项目群' }) === 'L3');
  const out = await tool.run(toolCtx('none'), { message: '请今天下班前提交周报', channel: '项目群', mention: ['张磊', '李四'] });
  const body = sent[0]?.body;
  ok('notify_send：发到群里并 @ 人', body?.at?.atMobiles?.[0] === '13800000001' && body.text.content.includes('周报'), out.split('\n')[0]);
  ok('notify_send：通讯录里没有的人会提示', out.includes('李四'));
  await api('PUT', `/api/integrations/${bot.id}`, { name: '项目群', config: { keyword: '提醒', auto_send: true } });
  ok('渠道设为"免确认"后风险降为 L1（定时催办可以无人值守发送）', findTool('notify_send')!.risk({ message: 'x', channel: '项目群' }) === 'L1');
  await api('PUT', `/api/integrations/${bot.id}`, { enabled: false }); // 后面的演示流程只保留一个群
}

// ===================================================================
section('企业微信应用：回调验签、解密、收发消息');
const AES = crypto.randomBytes(32).toString('base64').slice(0, 43);
const wxApp = await api('POST', '/api/integrations', { type: 'app.wecom', name: '企业微信', config: { corp_id: 'ww123', agent_id: '1000002' }, secrets: { secret: 'wx-secret', token: 'tok123', aes_key: AES } });
{
  ok('应用回调地址', wxApp.callback_url === `https://agent.example.com/api/im/${wxApp.id}/callback`, wxApp.callback_url);
  const echo = wecomEncrypt(AES, 'echo-123456', 'ww123');
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = wecomSignature('tok123', ts, 'n1', echo);
  const v = await api('GET', `/api/im/${wxApp.id}/callback?msg_signature=${sig}&timestamp=${ts}&nonce=n1&echostr=${encodeURIComponent(echo)}`);
  ok('URL 验证：解密并回显 echostr', v.text === 'echo-123456', v.text);
  const v2 = await api('GET', `/api/im/${wxApp.id}/callback?msg_signature=bad&timestamp=${ts}&nonce=n1&echostr=${encodeURIComponent(echo)}`);
  ok('签名不对被拒绝', v2.status === 403);
  const t = await api('POST', `/api/integrations/${wxApp.id}/test`, {});
  ok('测试连接（获取令牌）', t.ok, t.message);

  const sendWx = async (text: string, msgId: string) => {
    const inner = `<xml><ToUserName><![CDATA[ww123]]></ToUserName><FromUserName><![CDATA[lisi]]></FromUserName><CreateTime>1</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${text}]]></Content><MsgId>${msgId}</MsgId><AgentID>1000002</AgentID></xml>`;
    const enc = wecomEncrypt(AES, inner, 'ww123');
    const sig2 = wecomSignature('tok123', ts, 'n2', enc);
    return realFetch(`${BASE}/api/im/${wxApp.id}/callback?msg_signature=${sig2}&timestamp=${ts}&nonce=n2`, { method: 'POST', body: `<xml><ToUserName><![CDATA[ww123]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>` });
  };
  sent.length = 0;
  const r = await sendWx('帮我整理一份本周周报', 'm1');
  await sendWx('帮我整理一份本周周报', 'm1'); // 平台重试
  ok('收到消息立即回应平台', r.status === 200);
  const done = await until(() => sent.some((s) => s.url.includes('/message/send') && JSON.stringify(s.body).includes('任务完成')), 15000);
  const msgs = sent.filter((s) => s.url.includes('/message/send'));
  ok('先回复"收到，开始处理"', msgs[0]?.body?.text?.content?.startsWith('收到'), msgs[0]?.body?.text?.content?.slice(0, 20));
  ok('任务做完后推送结果（含签名的文件下载链接）', done && JSON.stringify(msgs.at(-1)?.body).includes('/api/files/') && JSON.stringify(msgs.at(-1)?.body).includes('sig='));
  ok('重复推送的消息只处理一次', db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'message.user'").get()!.n === 1);
  sent.length = 0;
  await sendWx('进度', 'm2');
  await until(() => sent.some((s) => s.url.includes('/message/send')));
  ok('「进度」命令', JSON.stringify(sent[0]?.body).includes('当前任务'), '');
}

// ===================================================================
section('飞书应用：加密事件、卡片按钮审批');
const fsApp = await api('POST', '/api/integrations', { type: 'app.feishu', name: '飞书', config: { app_id: 'cli_123' }, secrets: { app_secret: 'fs-secret', verification_token: 'vtok', encrypt_key: 'ekey' } });
let fsSession = '';
{
  const cb = async (payload: unknown, sign = true) => {
    const raw = JSON.stringify({ encrypt: feishuEncrypt('ekey', JSON.stringify(payload)) });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (sign) Object.assign(headers, { 'x-lark-request-timestamp': ts, 'x-lark-request-nonce': 'nn', 'x-lark-signature': feishuSignature(ts, 'nn', 'ekey', raw) });
    return realFetch(`${BASE}/api/im/${fsApp.id}/callback`, { method: 'POST', headers, body: raw });
  };
  const v = await (await cb({ type: 'url_verification', challenge: 'ch-789', token: 'vtok' }, false)).json();
  ok('URL 验证（加密）', v.challenge === 'ch-789');
  const badTok = await cb({ type: 'url_verification', challenge: 'x', token: 'wrong' }, false);
  ok('Verification Token 不对被拒绝', badTok.status === 403);
  // 先配一个需要确认的渠道，让演示流程走到审批
  const b2 = await api('POST', '/api/integrations', { type: 'bot.feishu', name: '通知群', secrets: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/xyz', secret: 'fsSec' } });
  sent.length = 0;
  await cb({
    schema: '2.0',
    header: { event_id: 'ev1', event_type: 'im.message.receive_v1', token: 'vtok' },
    event: { sender: { sender_id: { open_id: 'ou_wang' } }, message: { message_id: 'om1', chat_id: 'oc_chat1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '@_user_1 整理周报并通知同事' }) } },
  });
  const gotCard = await until(() => sent.some((s) => s.url.includes('/im/v1/messages') && s.body?.msg_type === 'interactive' && s.body.content.includes('zq_approval')), 15000);
  const card = sent.find((s) => s.body?.msg_type === 'interactive' && s.body.content.includes('zq_approval'));
  ok('需要确认时推送带「同意 / 不同意」按钮的卡片', gotCard && card!.body.receive_id === 'oc_chat1');
  const approvalId = JSON.parse(card!.body.content).elements[1].actions[0].value.zq_approval;
  fsSession = (db.prepare('SELECT session_id FROM approvals WHERE id = ?').get(approvalId) as any).session_id;
  ok('群消息去掉了 @机器人 标记', (await events(fsSession)).find((e) => e.type === 'message.user')?.payload.text === '整理周报并通知同事');
  sent.length = 0;
  const act = await (await cb({ schema: '2.0', header: { event_id: 'ev2', event_type: 'card.action.trigger', token: 'vtok' }, event: { operator: { open_id: 'ou_wang' }, action: { value: { zq_approval: approvalId, decision: 'approve' } } } })).json();
  ok('点卡片按钮审批，返回提示', act.toast?.content?.includes('已同意'), act.toast?.content);
  const sentBot = await until(() => sent.some((s) => s.url.includes('/open-apis/bot/v2/hook/xyz')), 15000);
  ok('审批后继续执行，真的发到了飞书群（带签名）', sentBot && !!sent.find((s) => s.url.includes('/bot/v2/hook/'))?.body?.sign);
  const fin = await until(() => sent.some((s) => s.url.includes('/im/v1/messages') && s.body.content.includes('任务完成')), 15000);
  ok('完成后推送结果卡片', fin);
  const evs = await events(fsSession);
  ok('审批记录里留下了审批人', evs.find((e) => e.type === 'approval.decided')?.payload.actor === '飞书:ou_wang');
  await api('DELETE', `/api/integrations/${b2.id}`);
}

// ===================================================================
section('钉钉应用：回调验签、会话内回复、文字审批');
const dtApp = await api('POST', '/api/integrations', { type: 'app.dingtalk', name: '钉钉', config: { app_key: 'dingabc' }, secrets: { app_secret: 'dt-secret' } });
{
  const cb = (text: string, msgId: string, badSign = false) => {
    const ts = String(Date.now());
    return realFetch(`${BASE}/api/im/${dtApp.id}/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', timestamp: ts, sign: badSign ? 'xx' : dingtalkCallbackSign('dt-secret', ts) },
      body: JSON.stringify({ msgtype: 'text', text: { content: ` ${text}` }, msgId, senderStaffId: 'staff01', senderNick: '王五', conversationType: '1', conversationId: 'cid1', sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc', sessionWebhookExpiredTime: Date.now() + 3600_000, robotCode: 'dingabc' }),
    });
  };
  ok('签名不对被拒绝', (await cb('hi', 'd0', true)).status === 403);
  // 用需要确认的渠道走一遍"文字审批"
  const b3 = await api('POST', '/api/integrations', { type: 'bot.wecom', name: '研发群', secrets: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k1' } });
  sent.length = 0;
  await cb('整理日报并通知大家', 'd1');
  const asked = await until(() => sent.some((s) => s.url.includes('sendBySession') && JSON.stringify(s.body).includes('回复「同意」')), 15000);
  ok('需要确认时通过会话地址推送，提示回复同意', asked);
  sent.length = 0;
  await cb('同意', 'd2');
  const wxBot = await until(() => sent.some((s) => s.url.includes('/cgi-bin/webhook/send')), 15000);
  ok('回复「同意」后继续执行，消息发到了企业微信群', wxBot);
  ok('回复了"已同意"', sent.some((s) => JSON.stringify(s.body).includes('已同意')));
  await api('DELETE', `/api/integrations/${b3.id}`);
  const t = await api('POST', `/api/integrations/${dtApp.id}/test`, {});
  ok('测试连接（获取令牌）', t.ok, t.message);
  const bad = await api('POST', '/api/integrations', { type: 'app.dingtalk', name: '错的', config: { app_key: 'x' }, secrets: { app_secret: 'wrong' } });
  const t2 = await api('POST', `/api/integrations/${bad.id}/test`, {});
  ok('密钥错误时给出明确提示', !t2.ok && t2.message.includes('钉钉获取令牌失败'), t2.message);
}

// ===================================================================
section('接口系统连接器');
const sid = (await api('POST', '/api/sessions', {})).id;
{
  const c = await api('POST', '/api/integrations', { type: 'conn.http', name: '采购系统', config: { base_url: `${BIZ}/api`, auth: 'bearer', description: '采购订单' }, secrets: { token: 'biz-token-123' } });
  ok('创建接口系统', c.status === 200);
  const call = findTool('connector_call')!;
  ok('查询（GET）不需要确认', call.risk({ system: '采购系统', method: 'GET' }) === 'L0');
  ok('新增（POST）需要确认', call.risk({ system: '采购系统', method: 'POST' }) === 'L2');
  ok('删除（DELETE）视为不可逆', call.risk({ system: '采购系统', method: 'DELETE' }) === 'L3');
  const r1 = await call.run(toolCtx(sid), { system: '采购系统', method: 'GET', path: '/orders', query: { status: 'open' } });
  ok('自动带上认证并返回数据', r1.includes('采购打印纸') && r1.startsWith('HTTP 200'), r1.split('\n')[0]);
  ok('返回内容里不含令牌', !r1.includes('biz-token-123'));
  const r2 = await call.run(toolCtx(sid), { system: '采购系统', method: 'POST', path: '/orders', body: { title: '采购投影仪' } });
  ok('提交数据', r2.startsWith('HTTP 201') && orders.length === 2);
  const r3 = await call.run(toolCtx(sid), { system: '采购系统', method: 'GET', path: 'http://127.0.0.1:8787/api/settings' }).catch((e: Error) => e.message);
  ok('不能把请求发到别的地址', r3.includes('只能访问这个系统自己的地址'), r3);
  const r4 = await call.run(toolCtx(sid), { system: '采购系统', method: 'GET', path: '/../../etc' }).catch((e: Error) => e.message);
  ok('不能跳出系统的路径范围', /路径超出|HTTP 404/.test(r4), r4.slice(0, 30));
  const { sandbox } = await import('../../apps/server/src/sandbox/index.ts');
  await sandbox.writeFile(sid, '发票.pdf', Buffer.from('%PDF-1.4 测试发票'));
  const up = await findTool('connector_upload')!.run(toolCtx(sid), { system: '采购系统', path: '/files', file: '发票.pdf', fields: { order_id: '1' } });
  ok('上传工作区文件', up.startsWith('HTTP 200') && uploads[0]?.name === '发票.pdf' && uploads[0].fields === 'order_id', JSON.stringify(uploads[0]));
  const ex = await call.run(toolCtx(sid), { system: '采购系统', method: 'GET', path: '/export', save_as: '导出/订单.xls' });
  ok('下载二进制结果保存到工作区', ex.includes('已保存到工作区') && (await sandbox.readFile(sid, '导出/订单.xls'))?.length === 7);
  // OpenAPI 导入
  const spec = {
    openapi: '3.0.0',
    info: { title: '采购系统' },
    servers: [{ url: `${BIZ}/api` }],
    paths: {
      '/orders': { get: { operationId: 'listOrders', summary: '查询订单', parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }] }, post: { operationId: 'createOrder', summary: '新建订单', requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } } } },
      '/orders/{id}': { get: { operationId: 'getOrder', summary: '订单详情', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }] } },
    },
    components: { schemas: { Order: { type: 'object', required: ['title'], properties: { title: { type: 'string', description: '订单标题' } } } } },
  };
  const parsed = await api('POST', '/api/integrations/openapi-parse', { text: JSON.stringify(spec) });
  ok('解析 OpenAPI 文档', parsed.operations?.length === 3 && parsed.base_url === `${BIZ}/api`, parsed.operations?.map((o: any) => o.id).join(','));
  ok('解析 $ref 引用的请求体结构', parsed.operations[1].body?.properties?.title?.type === 'string');
  await api('PUT', `/api/integrations/${c.id}`, { name: 'purchase', config: { base_url: `${BIZ}/api`, auth: 'bearer', operations: parsed.operations } });
  const g = findTool('api_purchase_getOrder');
  ok('每个接口自动生成一个工具', !!g && !!findTool('api_purchase_createOrder') && g!.input_schema.required.includes('id'));
  const r5 = await g!.run(toolCtx(sid), { id: 2 });
  ok('生成的工具可以直接调用（路径参数）', r5.includes('采购投影仪'), r5.replace(/\s+/g, ' ').slice(0, 60));
  ok('生成工具的风险按方法分级', findTool('api_purchase_createOrder')!.risk({}) === 'L2' && g!.risk({}) === 'L0');
  // 一个格式不完整的接口定义不能拖垮所有任务
  const broken = await api('POST', '/api/integrations', { type: 'conn.http', name: '坏定义', config: { base_url: `${BIZ}/api`, auth: 'none', operations: [{ id: 'x' }, { id: 'ok1', method: 'get', path: '/orders' }] } });
  ok('保存时自动清理不完整的接口定义', broken.config.operations.length === 1 && broken.config.operations[0].params.length === 0);
  db.prepare('UPDATE integrations SET config = ? WHERE id = ?').run(JSON.stringify({ base_url: `${BIZ}/api`, auth: 'none', operations: [{ id: 'x' }, null, 5] }), broken.id);
  const { allTools } = await import('../../apps/server/src/agent/tools.ts');
  ok('数据库里有坏定义时，工具列表照样能生成', allTools().some((t) => t.name === 'run_command'));
  await api('DELETE', `/api/integrations/${broken.id}`);
}

// ===================================================================
section('网页系统连接器（浏览器自动操作）');
{
  let hasPw = true;
  try {
    // @ts-ignore
    await import('playwright');
  } catch {
    hasPw = false;
  }
  if (!hasPw) console.log('（没有安装 playwright，跳过）');
  else {
    const w = await api('POST', '/api/integrations', { type: 'conn.web', name: '报销系统', config: { start_url: `${BIZ}/web/login`, description: '公司报销' }, secrets: { username: 'zhangsan', password: 'P@ssw0rd!' } });
    const tool = findTool('web_operate')!;
    const steps = [
      { do: 'fill', label: '用户名', value: '{{username}}' },
      { do: 'fill', label: '密码', value: '{{password}}' },
      { do: 'click', text: '登录' },
      { do: 'table' },
    ];
    ok('只读操作风险低（登录按钮不算提交）', tool.risk({ system: '报销系统', steps }) === 'L1');
    ok('点"提交"类按钮需要确认', tool.risk({ system: '报销系统', steps: [{ do: 'click', text: '提交报销' }] }) === 'L2');
    ok('审批卡片里不显示密码', !tool.summary!({ system: '报销系统', steps }).includes('P@ss') && tool.summary!({ system: '报销系统', steps }).includes('（密码）'));
    const out = await tool.run(toolCtx(sid), { system: '报销系统', steps });
    ok('用保存的账号登录并读取表格', out.includes('BX-002') && out.includes('1,080.50'), out.split('\n')[0]);
    ok('返回内容里不含密码', !out.includes('P@ssw0rd!'));
    const out2 = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'goto', url: `${BIZ}/web/home` }, { do: 'read', selector: 'h1' }] });
    ok('登录状态保留，下次直接进首页', out2.includes('待审批报销单'), out2.split('\n')[0]);
    const out3 = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'goto', url: 'https://www.baidu.com/' }] });
    ok('不能打开别的网站', out3.includes('只能打开这个系统的网址'));
    const out4 = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'goto', url: `${BIZ}/web/login` }, { do: 'click', text: '不存在的按钮' }] });
    ok('某一步失败时列出页面上可用的元素，方便纠正', out4.includes('失败') && out4.includes('可点击：') && out4.includes('不需要重新登录'));
    // 模型常见的不规范写法（来自真实使用记录）都要能执行
    const { normalizeStep } = await import('../../apps/server/src/connectors/browser.ts');
    const n = (x: unknown) => JSON.stringify(normalizeStep(x));
    ok('兼容 "fill{账号, admin}"', n({ do: 'fill{账号, admin}' }) === JSON.stringify({ do: 'fill', target: '账号', value: 'admin' }), n({ do: 'fill{账号, admin}' }));
    ok('兼容 "fill 账号 admin"', n({ do: 'fill 账号 admin' }) === JSON.stringify({ do: 'fill', target: '账号', value: 'admin' }));
    ok('兼容 "fill{selector=#u, value=x}"', n({ do: 'fill{selector=#u, value=x}' }) === JSON.stringify({ do: 'fill', selector: '#u', value: 'x' }));
    ok('兼容 JSON 塞进 do 里', n({ do: 'fill{"selector": "#login-username", "value": "admin"}' }) === JSON.stringify({ do: 'fill', selector: '#login-username', value: 'admin' }));
    ok('兼容 "fill label 账号 {{username}}"', n({ do: 'fill label 账号 {{username}}' }) === JSON.stringify({ do: 'fill', label: '账号', value: '{{username}}' }));
    ok('兼容别名 input / open / click 文字', n({ do: 'input{账号, admin}' }).includes('"do":"fill"') && n('open http://x/a').includes('"url":"http://x/a"') && n({ do: 'click{登录}' }) === JSON.stringify({ do: 'click', target: '登录' }));
    ok('兼容 "click submit" 这种选择器', n({ do: 'click button[type=submit]' }) === JSON.stringify({ do: 'click', selector: 'button[type=submit]' }));
    // 单页应用：页面在同一个任务里保持打开，多次调用接着上一次继续；元素晚出现也能等到；弹窗优先
    const { closeWebSession } = await import('../../apps/server/src/connectors/browser.ts');
    const spaSid = (await api('POST', '/api/sessions', {})).id;
    const t0 = Date.now();
    const s1 = await tool.run(toolCtx(spaSid), { system: '报销系统', steps: [{ do: 'goto', url: `${BIZ}/web/home` }, { do: 'click', text: '进入报销管理' }] });
    ok('点击后内容 1.5 秒才出现，也能等到', s1.includes('新建报销'), s1.split('\n')[0]);
    ok('导航菜单压缩成一行，不占用可点击列表', /导航菜单：工作台、学生关注名单/.test(s1) && !/可点击：[^\n]*学生关注名单/.test(s1));
    const s2 = await tool.run(toolCtx(spaSid), { system: '报销系统', steps: [{ do: 'click', text: '新建报销' }] });
    ok('第二次调用接着上一次的页面继续（不会回到首页）', s2.includes('接着上一次的页面继续') && s2.includes('页面上开着一个弹窗'), s2.split('\n').slice(0, 2).join(' '));
    ok('有弹窗时只列弹窗里的输入框和按钮', /可填写：[\s\S]*事由/.test(s2) && /可点击：「保存」/.test(s2));
    const s3 = await tool.run(toolCtx(spaSid), { system: '报销系统', steps: [{ do: 'fill', label: '金额', value: '88.5' }, { do: 'fill', label: '事由', value: '打车' }, { do: 'click', text: '保存' }] });
    ok('标签和输入框分开写的表单也能填（"金额"在旁边的格子里）', s3.includes('已创建报销单：金额 88.5，事由 打车'), s3.match(/已创建[^\n]*/)?.[0]);
    ok('三次连续操作总耗时合理', Date.now() - t0 < 20_000, `${Date.now() - t0}ms`);
    await closeWebSession(spaSid);
    // 打开很慢的页面不会 15 秒就失败
    const slow = await tool.run(toolCtx(spaSid), { system: '报销系统', steps: [{ do: 'goto', url: `${BIZ}/web/slow` }, { do: 'read' }] });
    ok('打开 18 秒才响应的页面也能等到', slow.includes('终于打开了'), slow.split('\n')[0]);
    await closeWebSession(spaSid);
    // 删掉保存的登录状态，验证自动登录
    await closeWebSession();
    fs.rmSync(path.join(DATA, 'browser'), { recursive: true, force: true });
    const outA = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'fill 用户名 {{username}}' }, { do: 'fill{密码, {{password}}}' }, { do: 'click 登录' }, { do: 'table' }] });
    ok('按真实记录里的写法也能登录并读到数据', outA.includes('BX-002'), outA.split('\n')[0]);
    await closeWebSession();
    fs.rmSync(path.join(DATA, 'browser'), { recursive: true, force: true });
    const outB = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'login' }, { do: 'table' }] });
    ok('{"do":"login"} 自动登录', outB.includes('已用保存的账号登录') && outB.includes('BX-002'), outB.split('\n')[0]);
    await closeWebSession();
    fs.rmSync(path.join(DATA, 'browser'), { recursive: true, force: true });
    const outC = await tool.run(toolCtx(sid), { system: '报销系统', steps: [{ do: 'table' }] });
    ok('打开就是登录页时自动先登录', outC.includes('【自动登录】') && outC.includes('BX-002'));
    ok('返回内容里不隐藏账号，只隐藏密码', outC.includes('BX-001') && !outC.includes('P@ssw0rd!'));
    const bad = await api('POST', '/api/integrations', { type: 'conn.web', name: '错密码系统', config: { start_url: `${BIZ}/web/login` }, secrets: { username: 'zhangsan', password: 'wrong-pass' } });
    const outD = await findTool('web_operate')!.run(toolCtx(sid), { system: '错密码系统', steps: [{ do: 'login' }] });
    ok('密码错误时给出明确提示', outD.includes('登录没有成功'), outD.split('\n').find((l: string) => l.includes('登录没有成功'))?.slice(0, 60));
    const t = await api('POST', `/api/integrations/${w.id}/test`, {});
    ok('「测试」按钮会验证能否登录', t.ok && /登录|报销系统首页/.test(t.message), t.message.slice(0, 50));
    await api('DELETE', `/api/integrations/${bad.id}`);
  }
}

// ===================================================================
section('执行节点（真实节点程序）');
{
  const n = await api('POST', '/api/nodes', { name: '财务电脑', allow: ['http', 'file_put', 'file_get', 'shell'], description: '内网' });
  ok('创建节点，生成启动命令', n.command.includes('--token zqn_') && n.command.includes('--allow http,file,shell'), n.command.replace(/zqn_\S+/, 'zqn_…'));
  const offline = await findTool('desktop_command')!.run(toolCtx(sid), { node: '财务电脑', command: 'echo hi' }).catch((e: Error) => e.message);
  ok('节点没启动时给出明确提示', offline.includes('不在线'), offline);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-node-'));
  const desk = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-desk-'));
  fs.writeFileSync(path.join(desk, '订单.csv'), '单号,客户\nSO-1,一中');
  const agent = spawn(process.execPath, ['agents/desktop-node/node.mjs', '--server', BASE, '--token', n.token, '--allow', 'http,file,shell', '--root', root, '--read', desk], { stdio: ['ignore', 'pipe', 'pipe'] });
  let alog = '';
  agent.stdout.on('data', (d) => (alog += d));
  agent.stderr.on('data', (d) => (alog += d));
  const online = await until(async () => (await api('GET', '/api/nodes')).items === undefined && ((await realFetch(BASE + '/api/nodes', { headers: { cookie } }).then((r) => r.json())) as any[]).some((x) => x.online), 10000);
  ok('节点上线', online, alog.split('\n')[0]);
  // 内网系统经节点访问
  const c2 = await api('POST', '/api/integrations', { type: 'conn.http', name: '内网采购', config: { base_url: `${BIZ}/api`, auth: 'bearer', via_node: n.node.id }, secrets: { token: 'biz-token-123' } });
  const r = await findTool('connector_call')!.run(toolCtx(sid), { system: '内网采购', method: 'GET', path: '/orders' });
  ok('内网接口经节点代发', r.includes('采购打印纸'), r.split('\n')[0]);
  const { sandbox } = await import('../../apps/server/src/sandbox/index.ts');
  await sandbox.writeFile(sid, '导入模板.xlsx', Buffer.from('fake-xlsx-内容'));
  const put = await findTool('desktop_send_file')!.run(toolCtx(sid), { node: '财务电脑', file: '导入模板.xlsx' });
  ok('把文件放到节点电脑', put.includes('已放到') && fs.readFileSync(path.join(root, '导入模板.xlsx'), 'utf8') === 'fake-xlsx-内容');
  fs.writeFileSync(path.join(root, '导出结果.csv'), '单号,金额\nBX-1,100');
  const get = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑', path: '导出结果.csv' });
  ok('从节点电脑取回文件', get.includes('已保存') && (await sandbox.readFile(sid, '导出结果.csv'))?.toString().includes('BX-1'));
  const esc = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑', path: '../../etc/passwd' }).catch((e: Error) => e.message);
  ok('节点上只能访问指定目录', esc.includes('只能访问'), esc);
  const roots = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑' });
  const dname = path.basename(desk);
  ok('不带路径时列出可访问的目录', roots.includes(`${dname}/`) && roots.includes('只读') && roots.includes('可读写'), roots.replace(/\n/g, ' | '));
  const dl = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑', path: dname });
  ok('列目录时带大小和修改时间', /订单\.csv　\d+ B　\d{4}/.test(dl), dl);
  const g2 = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑', path: `${dname}/订单.csv` });
  ok('能取回额外开放目录（如桌面）里的文件', g2.includes('已保存') && (await sandbox.readFile(sid, '订单.csv'))?.toString().includes('SO-1'), g2);
  const g3 = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '财务电脑', path: path.join(desk, '订单.csv') });
  ok('绝对路径在开放目录里也可以', g3.includes('已保存'), g3);
  const ro = await findTool('desktop_send_file')!.run(toolCtx(sid), { node: '财务电脑', file: '导入模板.xlsx', dest: `${dname}/x.xlsx` }).catch((e: Error) => e.message);
  ok('桌面等只读目录不能写入', ro.includes('只允许读取') && !fs.existsSync(path.join(desk, 'x.xlsx')), ro);
  const sh = await findTool('desktop_command')!.run(toolCtx(sid), { node: '财务电脑', command: 'echo 节点命令正常' });
  ok('在节点上执行命令', sh.includes('节点命令正常'));
  ok('节点命令每次都要确认', findTool('desktop_command')!.risk({}) === 'L2');
  const ui = await findTool('desktop_ui')!.run(toolCtx(sid), { node: '财务电脑', steps: [{ do: 'windows' }] }).catch((e: Error) => e.message);
  ok('平台侧未开启的能力会被拒绝', ui.includes('没有开启「操作桌面软件界面」'), ui);
  ok('界面操作：只查看不需要确认，点击需要确认', findTool('desktop_ui')!.risk({ steps: [{ do: 'inspect' }] }) === 'L0' && findTool('desktop_ui')!.risk({ steps: [{ do: 'click' }] }) === 'L2');
  agent.kill();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(desk, { recursive: true, force: true });

  // 启动方式：命令里不再有占位符；启动文件双击即可运行
  ok('启动命令里是真实地址（不再出现"<平台地址>"）', !n.command.includes('<') && n.command.includes('https://agent.example.com'), n.command.replace(/zqn_\S+/, 'zqn_…'));
  const cmd2 = await api('GET', `/api/nodes/${n.node.id}/command?server=${encodeURIComponent('http://192.168.1.20:8787')}`);
  ok('随时可以再查看启动命令（令牌不变）', cmd2.command.includes(n.token));
  const bat = await api('GET', `/api/nodes/${n.node.id}/launcher?server=x`, undefined, true) as Response;
  const batText = await bat.text();
  ok('下载 Windows 启动文件', bat.status === 200 && String(bat.headers.get('content-disposition')).includes('.bat') && batText.includes('\r\n') && batText.includes(n.token) && batText.includes('/api/node-agent/download') && batText.includes('where node'), batText.split('\r\n').slice(-5)[0].replace(/zqn_\S+/, 'zqn_…'));
  const macSh = await (await api('GET', `/api/nodes/${n.node.id}/launcher?os=mac`, undefined, true) as Response).text();
  ok('下载 Mac / Linux 启动脚本', macSh.startsWith('#!/bin/sh') && macSh.includes('exec node node.mjs'));
  const agentDl = await realFetch(BASE + '/api/node-agent/download');
  ok('启动文件不用登录就能下载节点程序', agentDl.status === 200 && (await agentDl.text()).includes('智能躯体执行节点'));
  const { serverAddress } = await import('../../apps/server/src/nodes/launcher.ts');
  ok('地址里有奇怪字符时不采用', !serverAddress('http://a.com & del *', 'h:1').includes('del') || serverAddress('http://a.com & del *', 'h:1') === 'https://agent.example.com');

  // 本机节点：平台自己启动节点程序
  const ln = await api('POST', '/api/nodes/local', { allow: ['file_get', 'file_put', 'http'] });
  ok('一键启用本机节点并上线', ln.local === true && ln.online === true, JSON.stringify(ln.local_status?.log?.slice(-2)));
  const lroots = await findTool('desktop_fetch_file')!.run(toolCtx(sid), { node: '本机' }).catch((e: Error) => e.message);
  ok('本机节点能干活', lroots.includes('可读写'), lroots.split('\n')[1]);
  const again = await api('POST', '/api/nodes/local', {});
  ok('重复启用不会多建一个', again.id === ln.id && ((await realFetch(BASE + '/api/nodes', { headers: { cookie } }).then((r) => r.json())) as any[]).filter((x) => x.local).length === 1);
  await api('PUT', `/api/nodes/${ln.id}`, { enabled: false });
  const { localStatus } = await import('../../apps/server/src/nodes/launcher.ts');
  ok('停用后节点程序退出', !localStatus(ln.id).running);
  await api('DELETE', `/api/nodes/${ln.id}`);
}

// ===================================================================
section('执行节点脚本检查');
{
  const { lintPs, nodeScripts } = await import('./ps-lint.mts');
  const scripts = nodeScripts();
  ok('找到节点里的 PowerShell 脚本', ['UI_SCRIPT', 'SHOT_SCRIPT', 'BANNER_SCRIPT'].every((k) => scripts[k]?.length > 100), Object.keys(scripts).join(','));
  for (const [name, src] of Object.entries(scripts)) {
    const errs = lintPs(src);
    ok(`${name} 括号配对`, errs.length === 0, errs.slice(0, 3).join('；'));
  }
  ok('检查器能发现多写的括号', lintPs("[void]$sig.Append([int](($px.R + 1) / 2)).ToString('x'))").length > 0 && lintPs("[void]$sig.Append($v.ToString('x'))").length === 0);
  ok('模板里没有会被 JS 吃掉的 ${', Object.values(scripts).every((src) => !src.includes('${')));
  for (const f of ['desktop/windows/install.ps1', 'desktop/windows/tray.ps1']) {
    const raw = fs.readFileSync(f);
    const errs = lintPs(raw.toString('utf8').replace(/^\uFEFF/, ''));
    ok(`${f} 括号配对、带 BOM（PowerShell 5 才能正确读中文）`, errs.length === 0 && raw[0] === 0xef && raw[1] === 0xbb, errs.slice(0, 3).join('；'));
  }
  const bat = fs.readFileSync('安装智能躯体.bat');
  ok('安装文件：不带 BOM、Windows 换行、先切到 UTF-8', bat[0] !== 0xef && bat.includes('\r\n') && bat.toString('utf8').startsWith('@echo off\r\nchcp 65001'));
}

section('操作电脑：操作员、步骤、确认、本任务不再问');
{
  const { normalizeUiSteps, formatUiResult } = await import('../../apps/server/src/agent/integration-tools.ts');
  const st = normalizeUiSteps([{ do: 'keys', keys: 'K&K小能手' }, { do: 'keys', keys: '你好{ENTER}', window: '微信' }, { do: 'launch', path: '微信' }, { do: 'type', text: '金额' }, { do: 'keys', keys: '^f' }]) as any[];
  ok('用按键打中文会自动改成粘贴输入', st[0].do === 'type_text' && st[0].text === 'K&K小能手', JSON.stringify(st[0]));
  ok('文字加按键会拆开：文字粘贴，回车照按', st[1].do === 'type_text' && st[1].text === '你好' && st[2].do === 'keys' && st[2].keys === '{ENTER}' && st[2].window === '微信', JSON.stringify(st.slice(1, 3)));
  ok('启动程序只给了名字时按名称查找', st[3].do === 'launch' && st[3].app === '微信' && !st[3].path);
  ok('没指定控件的填写改成在光标处输入', st[4].do === 'type_text' && st[4].text === '金额');
  ok('快捷键保持不变', st[5].do === 'keys' && st[5].keys === '^f');
  const steps = [{ do: 'launch', app: '微信' }, { do: 'focus', window: '微信' }, { do: 'click', window: '微信', name: '发送' }];
  let failMsg = '';
  try {
    formatUiResult(steps, { steps: ['已启动 微信', { error: '没有找到标题包含「微信」的窗口', step: 'focus' }] });
  } catch (e) {
    failMsg = (e as Error).message;
  }
  ok('某一步失败时整个操作算失败（不会再说"已打开"）', failMsg.includes('第 2 步（切换到窗口）失败') && failMsg.includes('前 1 步已完成') && failMsg.includes('后面 1 步没有执行'), failMsg.replace(/\n/g, ' | '));
  const few = formatUiResult([{ do: 'inspect', window: '微信' }], { steps: [{ window: '微信', controls: [{ name: 'Weixin', type: 'Pane', id: '', enabled: true }] }] });
  ok('控件很少时提示改用操作员', few.includes('computer_task'), few.split('\n').slice(-1)[0]);
  ok('正常结果整理成好读的文字', formatUiResult([{ do: 'type_text', text: '你好' }], { steps: ['已输入「你好」'] }) === '1. 输入文字：已输入「你好」');

  // 会影响整台电脑的命令：每次都要确认
  const { findTool: ft2 } = await import('../../apps/server/src/agent/tools.ts');
  const rc = ft2('run_command')!;
  ok('结束进程的命令每次都要确认（不能"本任务不再问"）', rc.risk({ command: 'taskkill /f /im WeChatAppEx.exe' }) === 'L3' && rc.risk({ command: 'Get-Process WeChat | Stop-Process -Force' }) === 'L3');
  ok('关机、改注册表、删整个目录也要确认', rc.risk({ command: 'shutdown /r /t 0' }) === 'L3' && rc.risk({ command: 'reg delete HKCU\\Software\\X /f' }) === 'L3' && rc.risk({ command: 'Remove-Item C:\\x -Recurse -Force' }) === 'L3');
  ok('普通命令不受影响', rc.risk({ command: 'tasklist | findstr /i wechat' }) === 'L1' && rc.risk({ command: 'python3 a.py' }) === 'L1');
  ok('节点上结束进程同样每次确认', findTool('desktop_command')!.risk({ command: 'taskkill /im x.exe' }) === 'L3' && findTool('desktop_command')!.risk({ command: 'dir' }) === 'L2');

  // 电脑操作员：动作翻译
  const opM = await import('../../apps/server/src/agent/operator.ts');
  ok('按键写法转换', opM.toSendKeys('ctrl+f') === '^f' && opM.toSendKeys('enter') === '{ENTER}' && opM.toSendKeys('ctrl+a backspace') === '^a{BACKSPACE}' && opM.toSendKeys('shift+tab') === '+{TAB}' && opM.toSendKeys('alt+f4') === '%{F4}');
  const obs = { data: '', left: -1920, top: 0, width: 1920, height: 1080, marks: [{ id: 7, name: '发送', type: 'Button', left: -400, top: 900, width: 80, height: 30 }] };
  ok('点编号：点元素中心的屏幕坐标', JSON.stringify(opM.toUiSteps({ type: 'click', mark: 7 }, obs)) === JSON.stringify([{ do: 'click_at', x: -360, y: 915, double: false, button: 'left' }]));
  ok('点坐标：0~1000 相对坐标换算到屏幕（含副屏偏移）', JSON.stringify(opM.toUiSteps({ type: 'click', x: 500, y: 500 }, obs)) === JSON.stringify([{ do: 'click_at', x: -960, y: 540, double: false, button: 'left' }]));
  ok('打字走粘贴、按键转换、滚动', opM.toUiSteps({ type: 'type', text: '你好' }, obs)[0].do === 'type_text' && opM.toUiSteps({ type: 'key', keys: 'ctrl+f' }, obs)[0].keys === '^f' && opM.toUiSteps({ type: 'scroll', direction: 'down' }, obs)[0].do === 'scroll');
  ok('模型回答带代码块也能解析', opM.parseDecision('好的\n```json\n{"thought":"t","action":{"type":"wait","ms":500}}\n```').action.type === 'wait');
  ok('点"发送"这类按钮，模型没标也会当成收不回的动作', opM.looksIrreversible({ thought: '', action: { type: 'click', mark: 7 }, irreversible: false }, obs) && !opM.looksIrreversible({ thought: '', action: { type: 'type', text: 'x' } }, obs));
  const pr = opM.buildPrompt('发消息', { ...obs, windows: ['微信'], foreground: '微信' }, []);
  ok('给操作员的规矩：接着用已打开的软件，不重启不重新登录', pr.includes('绝对不要重新启动已经在运行的软件') && pr.includes('不要重新登录') && pr.includes('[7] Button「发送」'));

  // 系统自己的核对
  ok('画面指纹比较', opM.sigDiff('0000', '0000') === 0 && opM.sigDiff('0000', '0f00') === 0.25 && opM.sigDiff('00', '0000') === 1);
  ok('认字核对：标点空格不同、拆成几行都能找到', opM.screenHasText({ data: '', left: 0, top: 0, width: 1, height: 1, texts: [{ text: '宝， 下班了么?', left: 0, top: 0, width: 1, height: 1 }] }, '宝，下班了么？') && opM.screenHasText({ data: '', left: 0, top: 0, width: 1, height: 1, texts: [{ text: '宝，下班', left: 0, top: 0, width: 1, height: 1 }, { text: '了么？', left: 0, top: 0, width: 1, height: 1 }] }, '宝，下班了么？') && !opM.screenHasText({ data: '', left: 0, top: 0, width: 1, height: 1, texts: [{ text: '你好', left: 0, top: 0, width: 1, height: 1 }] }, '宝，下班了么？'));
  ok('从窗口标题取程序名', opM.appOf('无标题 - 记事本') === '记事本' && opM.appOf('微信') === '微信' && opM.appOf('报表.xlsx - Excel') === 'Excel');

  // 完整流程：模拟一台电脑 + 看图模型按剧本走
  const { saveSettings, getSettings } = await import('../../apps/server/src/store/repo.ts');
  const before = getSettings();
  const hubM = await import('../../apps/server/src/nodes/hub.ts');
  const pcNode = hubM.createNode('测试电脑', ['ui', 'screenshot']);
  const pcJobs: any[] = [];
  // 模拟电脑的状态：前台窗口、画面是否变化、屏幕上的字、用户是否在用电脑、是否锁屏
  const pc = { fg: '智能躯体 - Edge', frame: 0, sent: false, userActiveOnce: false, locked: false, frozen: false };
  let pcStop = false;
  (async () => {
    const intM = await import('../../apps/server/src/store/integrations.ts');
    while (!pcStop) {
      const nn = intM.getIntegration(pcNode.node.id) as any;
      const job = await hubM.poll(nn, { hostname: 'pc', version: '1.5.0', agent_allow: ['ui', 'screenshot'] }, 300);
      if (!job) continue;
      if (!job.payload.selftest) pcJobs.push(job);
      if (job.kind === 'ui' && job.payload.selftest) {
        hubM.complete(nn, job.id, true, { version: '1.6.0', checks: [{ key: 'see', name: '看屏幕、认字', ok: true, detail: '认出文字 12 处' }, { key: 'type', name: '打字并核对', ok: false, detail: '没认出' }], images: { see: Buffer.from('fakejpeg').toString('base64') } });
        continue;
      }
      if (job.kind === 'ui') {
        const st = job.payload.steps[0];
        if (st.do === 'focus') pc.fg = st.window;
        if (st.do === 'click_at' && st.x === 1850) pc.sent = true;
        if (st.do !== 'banner' && !pc.frozen) pc.frame++;
        hubM.complete(nn, job.id, true, { steps: job.payload.steps.map((x: any) => `已执行 ${x.do}`) });
      } else {
        const ua = pc.userActiveOnce;
        pc.userActiveOnce = false;
        hubM.complete(nn, job.id, true, {
          format: 'jpeg', data: Buffer.from('fakejpeg').toString('base64'), left: 0, top: 0, width: 2000, height: 1000, blank: false,
          windows: ['微信', '智能躯体 - Edge'], foreground: pc.fg, sig: (pc.frame % 2 ? 'f' : '0').repeat(16),
          texts: pc.sent ? [{ text: '宝，下班了么？', left: 1200, top: 600, width: 200, height: 20 }] : [{ text: '搜索', left: 120, top: 55, width: 40, height: 20 }],
          user_active: ua, locked: pc.locked,
          marks: [{ id: 1, name: '搜索', type: 'Edit', left: 100, top: 50, width: 200, height: 30 }, { id: 2, name: '发送(S)', type: 'Button', left: 1800, top: 900, width: 100, height: 40 }],
        });
      }
    }
  })();
  await until(async () => hubM.nodeOnline(pcNode.node.id), 5000);
  saveSettings({ model_provider: 'openai', openai_base_url: `${BIZ}/vision/v1`, openai_api_key: 'biz-token-123', openai_model: 'qwen-max', vision_model: 'qwen3-vl-plus' });
  // 看图能力自测
  const vt = await api('POST', '/api/settings/test-vision', {});
  ok('看图能力自测：能找准按钮就通过', vt.ok === true && vt.model === 'qwen3-vl-plus' && vt.message.includes('找准'), vt.message);
  visionGood = false;
  const vt2 = await api('POST', '/api/settings/test-vision', {});
  ok('看图能力自测：找不准就提醒换模型', vt2.ok === false && vt2.message.includes('建议换'), vt2.message);
  visionGood = true;
  // 电脑自检（网页上点按钮）
  const stR = await api('POST', `/api/nodes/${pcNode.node.id}/selftest`, {});
  ok('电脑自检：结果和截图显示在网页上', stR.checks?.length === 2 && stR.checks[0].image === `/api/nodes/${pcNode.node.id}/selftest/see.jpg` && !stR.checks[1].image, JSON.stringify(stR.checks?.map((c: any) => c.name)));
  const stImg = await realFetch(BASE + stR.checks[0].image, { headers: { cookie } });
  ok('电脑自检截图能打开', stImg.status === 200 && (await stImg.text()) === 'fakejpeg');
  ok('上次的自检结果能再看', (await api('GET', `/api/nodes/${pcNode.node.id}/selftest`)).checks?.length === 2);
  const stBad = await realFetch(`${BASE}/api/nodes/${pcNode.node.id}/selftest/..%2F..%2Fzq.db`, { headers: { cookie } });
  ok('自检截图地址不能读别的文件', stBad.status === 400 || stBad.status === 404);
  const task = findTool('computer_task')!;
  const confirm = findTool('computer_confirm')!;
  const prog: any[] = [];
  const pctx = { ...toolCtx(sid), progress: (text: string, image?: string) => prog.push({ text, image }) };
  const uiOf = () => pcJobs.filter((x) => x.kind === 'ui' && x.payload.steps[0].do !== 'banner').map((x) => x.payload.steps[0]);
  const bannersOf = () => pcJobs.filter((x) => x.kind === 'ui' && x.payload.steps[0].do === 'banner').map((x) => x.payload.steps[0].text);
  ok('操作电脑先确认一次（可以"本任务不再问"）', task.risk({}) === 'L2' && task.summary!({ node: '测试电脑', goal: '发消息' }).includes('收不回的动作会再单独请你确认'));
  const r1 = await task.run(pctx, { node: '测试电脑', goal: '在微信里给 K&K小能手 发消息：宝，下班了么？', done_when: '宝，下班了么？' });
  const opId = r1.match(/操作编号 (op\w+)/)?.[1] ?? '';
  ok('一路自己操作，到"发送"前停下来请用户确认', r1.includes('需要用户确认') && r1.includes('发送') && !!opId, r1.split('\n')[0]);
  const uiDone = uiOf();
  ok('动作按顺序执行：切到微信 → 点搜索 → 输入 → 回车 → 输入消息', uiDone.map((x) => x.do).join() === 'focus,click_at,type_text,keys,type_text' && uiDone[0].window === '微信' && uiDone[1].x === 200 && uiDone[1].y === 65 && uiDone[3].keys === '{ENTER}', JSON.stringify(uiDone.map((x) => x.do)));
  ok('打字和按键前要求前台还是微信（不会打到别的窗口）', uiDone[2].expect_foreground === '微信' && uiDone[3].expect_foreground === '微信' && uiDone[4].expect_foreground === '微信');
  ok('操作时电脑顶部显示提示条，停下来时收起', bannersOf()[0]?.includes('智能躯体正在操作') && bannersOf().at(-1) === '');
  ok('确认之前没有点发送', !uiDone.some((x) => x.do === 'click_at' && x.x === 1850));
  ok('每一步都把截图和说明报告出来', prog.length >= 6 && prog.every((x) => !x.image || /^screens\/op\w+\/\d+\.jpg$/.test(x.image)) && prog.some((x) => x.text.includes('点搜索')), String(prog.length));
  ok('确认卡片上带着那一步的截图', /^screens\/op\w+\/\d+\.jpg$/.test(confirm.preview!({ op_id: opId }) ?? '') && confirm.title({ op_id: opId }).includes('发送') && confirm.risk({}) === 'L3');
  const img = await realFetch(`${BASE}/api/sessions/${sid}/screens?path=${encodeURIComponent(confirm.preview!({ op_id: opId })!)}`, { headers: { cookie } });
  ok('页面上能看到操作截图', img.status === 200 && img.headers.get('content-type') === 'image/jpeg' && (await img.text()) === 'fakejpeg');
  const badImg = await realFetch(`${BASE}/api/sessions/${sid}/screens?path=${encodeURIComponent('../../data/zq.db')}`, { headers: { cookie } });
  ok('截图地址不能读别的文件', badImg.status === 400);
  const r2 = await confirm.run(pctx, { op_id: opId });
  const lastUi = uiOf().at(-1);
  ok('用户确认后才点发送；系统在屏幕上认到这句话才算完成', lastUi?.do === 'click_at' && lastUi.x === 1850 && lastUi.y === 920 && r2.startsWith('完成：') && r2.includes('系统已在屏幕上看到「宝，下班了么？」'), r2.split('\n')[0]);
  ok('操作结束后编号失效', !opM.getOp(opId));
  // 做完的标志在屏幕上看不到：不算完成
  pc.sent = false;
  const r2b = await task.run(pctx, { node: '测试电脑', goal: '发消息', done_when: '这句话不存在' });
  const opB = r2b.match(/操作编号 (op\w+)/)?.[1] ?? '';
  pc.sent = false;
  const r2c = await confirm.run(pctx, { op_id: opB });
  ok('模型说做完了，但屏幕上没有做完的标志：如实说没能确认', r2c.includes('没能确认') && r2c.includes('这句话不存在') && !r2c.startsWith('完成'), r2c.split('\n')[0]);
  // 有人在用电脑：暂停
  pc.sent = false;
  pc.fg = '智能躯体 - Edge';
  const before1 = uiOf().length;
  setTimeout(() => (pc.userActiveOnce = true), 0);
  const r6 = await task.run(pctx, { node: '测试电脑', goal: '发消息' });
  ok('发现有人在用电脑：立刻暂停，不抢电脑', r6.includes('暂停') && r6.includes('正在用这台电脑') && uiOf().length - before1 <= 1, r6.split('\n')[0]);
  const op6 = r6.match(/操作编号 (op\w+)/)?.[1] ?? '';
  const r7 = await task.run(pctx, { node: '测试电脑', goal: '发消息', op_id: op6, note: '继续' });
  ok('用户说继续后接着做', r7.includes('需要用户确认'), r7.split('\n')[0]);
  // 电脑锁屏
  pc.locked = true;
  const r8 = await task.run(pctx, { node: '测试电脑', goal: '打开记事本' });
  ok('电脑锁屏：暂停并说明，不乱操作', r8.includes('锁屏') && r8.includes('操作编号'));
  pc.locked = false;
  // 点了画面不变
  pc.frozen = true;
  pc.sent = false;
  const r9 = await task.run(pctx, { node: '测试电脑', goal: '发消息' });
  ok('连续几次操作画面都没变化：停下来说明，不一直乱点', r9.includes('画面都没有变化'), r9.split('\n')[0]);
  pc.frozen = false;
  // 需要用户回答
  opScript.mode = 'ask';
  const r3 = await task.run(pctx, { node: '测试电脑', goal: '打开微信' });
  const opId2 = r3.match(/操作编号 (op\w+)/)?.[1] ?? '';
  ok('遇到要登录：停下来问用户，不自己乱试', r3.includes('需要用户回答') && r3.includes('扫码') && !!opId2);
  const r4 = await task.run(pctx, { node: '测试电脑', goal: '打开微信', op_id: opId2, note: '好了，已经登录' });
  ok('用户回答后接着做', r4.startsWith('完成：'));
  opScript.mode = 'send';
  // 用户不同意那一步
  pc.sent = false;
  const r5 = await task.run(pctx, { node: '测试电脑', goal: '发消息' });
  const opId3 = r5.match(/操作编号 (op\w+)/)?.[1] ?? '';
  const clicksBefore = pcJobs.filter((x) => x.kind === 'ui' && x.payload.steps[0].x === 1850).length;
  await task.run(pctx, { node: '测试电脑', goal: '发消息', op_id: opId3, note: '先别发' }).catch(() => '');
  ok('用户不同意时那一步不会执行', pcJobs.filter((x) => x.kind === 'ui' && x.payload.steps[0].x === 1850).length === clicksBefore);
  pcStop = true;
  saveSettings({ model_provider: before.model_provider, openai_base_url: before.openai_base_url, openai_api_key: before.openai_api_key, openai_model: before.openai_model, vision_model: before.vision_model ?? '' });

  // 本任务不再问
  const { grantKey } = await import('../../apps/server/src/agent/tools.ts');
  ok('不再询问的范围：同一个工具 + 同一台电脑', grantKey('desktop_ui', { node: '本机' }) === 'desktop_ui:本机' && grantKey('desktop_ui', { node: '财务电脑' }) !== grantKey('desktop_ui', { node: '本机' }));
  const gs = await api('POST', '/api/sessions', {});
  const repoM = await import('../../apps/server/src/store/repo.ts');
  const { appendEvent } = await import('../../apps/server/src/store/events.ts');
  const runId = repoM.createRun(gs.id).id;
  const aid = repoM.createApproval(runId, gs.id, 'tu_1');
  appendEvent(gs.id, runId, 'approval.requested', { approval_id: aid, tool_use_id: 'tu_1', name: 'desktop_ui', input: { node: '本机', steps: [] }, risk: 'L2', title: 't', summary: 's' });
  const dr = await api('POST', `/api/approvals/${aid}/decision`, { decision: 'approve', scope: 'session' });
  const dec = (await events(gs.id)).find((e) => e.type === 'approval.decided');
  ok('选"本任务不再问"后记下授权范围', dr.ok && dec?.payload.grant === 'desktop_ui:本机' && dec.payload.scope === 'session', JSON.stringify(dec?.payload));
  const aid2 = repoM.createApproval(runId, gs.id, 'tu_2');
  appendEvent(gs.id, runId, 'approval.requested', { approval_id: aid2, tool_use_id: 'tu_2', name: 'notify_send', input: { bot: '群' }, risk: 'L3', title: 't', summary: 's' });
  await api('POST', `/api/approvals/${aid2}/decision`, { decision: 'approve', scope: 'session' });
  const dec2 = (await events(gs.id)).filter((e) => e.type === 'approval.decided').at(-1);
  ok('对外发送（L3）不能"不再问"，每次都要确认', !dec2?.payload.grant);
}

// ===================================================================
section('看图模型回答不规范时也能读懂；绕开操作员的写法会被拦下');
{
  const { parseDecision } = await import('../../apps/server/src/agent/operator.ts');
  const read = (t: string) => { try { return parseDecision(t); } catch { return null; } };
  ok('全角空格、多余逗号、外面包说明文字', read('好的：\n```json\n{"thought":"点搜索","action":{"type":"click","mark":3}　,}\n```')?.action.mark === 3);
  ok('thought 里混了没转义的引号，照样取出动作', read('{"thought": "第一个结果"K&K小能手"可见", "action": {"type":"click","mark":7}, "irreversible": false}')?.action.mark === 7);
  ok('真的不是 JSON 时如实报错', read('我觉得应该点搜索框') === null);
  const { findTool } = await import('../../apps/server/src/agent/tools.ts');
  const cmd = findTool('desktop_command');
  let blocked = '';
  try { await cmd!.run({ sessionId: 'x' } as any, { node: '本机', command: "powershell -Command \"[System.Windows.Forms.SendKeys]::SendWait('^f')\"" }); } catch (e) { blocked = (e as Error).message; }
  ok('用命令模拟按键会被拒绝，并提示改用 computer_task', blocked.includes('computer_task'));
}

section('表格读取与挑选数据');
{
  const { readTable } = await import('../../apps/server/src/services/table.ts');
  const { sandbox } = await import('../../apps/server/src/sandbox/index.ts');
  // 用 Python 生成一个真实的 xlsx（带日期、空行、合并前的空列、多个工作表）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-xlsx-'));
  const xlsx = path.join(tmp, 't.xlsx');
  const py = spawn('python3', ['-c', `import openpyxl, datetime
wb=openpyxl.Workbook(); ws=wb.active; ws.title='订单'
ws.append(['单号','客户','金额','日期'])
ws.append(['SO-001','华东一中',1200.5,datetime.date(2026,11,3)])
ws.append([None,None,None,None])
ws.append(['SO-002','实验小学 & 分校',0.1+0.2,datetime.datetime(2026,11,4,9,30)])
wb.create_sheet('客户').append(['名称'])
wb.save(r'${xlsx}')`]);
  const pyOk = await new Promise<boolean>((r) => py.on('close', (c) => r(c === 0)));
  if (pyOk) {
    const t = readTable(fs.readFileSync(xlsx), 't.xlsx');
    ok('读取 Excel：表头、日期、去掉空行', t.columns.join(',') === '单号,客户,金额,日期' && t.rows.length === 2 && t.rows[0][3] === '2026-11-03' && t.rows[1][3] === '2026-11-04 09:30', JSON.stringify(t.rows));
    ok('读取 Excel：浮点误差、特殊字符、工作表列表', t.rows[1][2] === '0.3' && t.rows[1][1] === '实验小学 & 分校' && t.sheets.join() === '订单,客户');
    ok('读取 Excel：指定工作表', readTable(fs.readFileSync(xlsx), 't.xlsx', '客户').columns[0] === '名称');
  } else ok('（跳过 Excel 测试：没有 openpyxl）', true);
  fs.rmSync(tmp, { recursive: true, force: true });
  const gbk = Buffer.from([0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xb2, 0xbf, 0xc3, 0xc5, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0x22, 0xc8, 0xcb, 0xca, 0xc2, 0x2c, 0xd0, 0xd0, 0xd5, 0xfe, 0x22, 0x0a]);
  const g = readTable(gbk, 'a.csv');
  ok('读取 GBK 编码的 CSV（Excel 另存的）', g.columns.join() === '姓名,部门' && g.rows[0][1] === '人事,行政', JSON.stringify(g));
  ok('老版 .xls 给出转换办法', (() => { try { readTable(Buffer.from('x'), 'a.xls'); return false; } catch (e) { return String((e as Error).message).includes('xlsx'); } })());

  // 全流程：上传表格 → 读取 → 让用户勾选 → 只处理选中的行
  const s1 = await api('POST', '/api/sessions', {});
  await realFetch(`${BASE}/api/sessions/${s1.id}/uploads?name=${encodeURIComponent('订单.csv')}`, { method: 'POST', headers: { cookie }, body: '单号,客户,金额\nSO-1,一中,100\nSO-2,二中,200\nSO-3,三中,300\n' });
  await api('POST', `/api/sessions/${s1.id}/messages`, { text: '把这个表格的数据录入 ERP 的销售订单' });
  let q: any;
  ok('出现勾选数据的卡片', await until(async () => !!(q = (await events(s1.id)).find((e) => e.type === 'question.requested')), 15000));
  ok('卡片里有完整的列和行', q?.payload.columns.join() === '单号,客户,金额' && q.payload.rows.length === 3 && q.payload.total === 3 && q.payload.multiple === true);
  ok('等待时任务状态是等你处理', (await api('GET', `/api/sessions/${s1.id}`)).status === 'waiting_approval');
  const bad = await api('POST', `/api/questions/${q.payload.approval_id}/answer`, { rows: [0, 2] });
  ok('提交选择', bad.ok === true);
  const again = await api('POST', `/api/questions/${q.payload.approval_id}/answer`, { rows: [1] });
  ok('不能重复回答', again.status === 409);
  let fin: any;
  ok('选好后任务继续并完成', await until(async () => !!(fin = (await events(s1.id)).find((e) => e.type === 'tool_call.finished' && e.payload.name === 'ask_user_select')), 15000));
  ok('只返回选中的行', fin?.payload.output.includes('选中了 2 行') && fin.payload.output.includes('SO-1') && fin.payload.output.includes('SO-3') && !fin.payload.output.includes('SO-2'), fin?.payload.output.slice(0, 120));
  const savedName = fin?.payload.output.match(/(selected\/\S+\.csv)/)?.[1];
  ok('选中的数据另存成文件', !!savedName && (await sandbox.readFile(s1.id, savedName))?.toString().includes('SO-3'), savedName);
  ok('最后给出总结', await until(async () => (await events(s1.id)).some((e) => e.type === 'message.assistant' && JSON.stringify(e.payload).includes('你选了 2 行')), 15000));

  // 取消
  const s2 = await api('POST', '/api/sessions', {});
  await realFetch(`${BASE}/api/sessions/${s2.id}/uploads?name=${encodeURIComponent('订单.csv')}`, { method: 'POST', headers: { cookie }, body: '单号\nA\n' });
  await api('POST', `/api/sessions/${s2.id}/messages`, { text: '挑一下要导入的' });
  let q2: any;
  await until(async () => !!(q2 = (await events(s2.id)).find((e) => e.type === 'question.requested')), 15000);
  await api('POST', `/api/questions/${q2.payload.approval_id}/answer`, { cancelled: true });
  ok('取消后不处理任何数据', await until(async () => (await events(s2.id)).some((e) => e.type === 'tool_call.finished' && e.payload.name === 'ask_user_select' && !e.payload.ok && e.payload.output.includes('取消')), 15000));

  // 在 IM 里回复行号
  const { parsePick } = await import('../../apps/server/src/integrations/im/gateway.ts');
  ok('IM 回复：行号和范围', JSON.stringify(parsePick('1,3,5-7', 10)) === '[0,2,4,5,6]' && JSON.stringify(parsePick('选 2、4 行', 10)) === '[1,3]');
  ok('IM 回复：全部 / 取消 / 普通消息', (parsePick('全部', 3) as number[]).length === 3 && parsePick('取消', 3) === 'cancel' && parsePick('金额要保留两位小数', 3) === null && parsePick('2026年', 3) === null);
  ok('IM 回复：超出范围的行号忽略', JSON.stringify(parsePick('2-99', 3)) === '[1,2]');
}

// ===================================================================
section('定时任务与催办');
{
  const base = new Date(2026, 10, 23, 8, 30); // 周一 08:30
  ok('cron：工作日 9 点', nextRun('0 9 * * 1-5', base).getHours() === 9 && nextRun('0 9 * * 1-5', base).getDate() === 23);
  ok('cron：周五 9 点之后跳到下周一', nextRun('0 9 * * 1-5', new Date(2026, 10, 27, 10)).getDate() === 30);
  ok('cron：每 15 分钟', nextRun('*/15 * * * *', new Date(2026, 10, 23, 8, 31)).getMinutes() === 45);
  ok('cron：每月 1 号', nextRun('0 10 1 * *', base).getMonth() === 11 && nextRun('0 10 1 * *', base).getDate() === 1);
  ok('cron 中文描述', describeCron('0 9 * * 1-5') === '工作日 09:00' && describeCron('*/30 * * * *') === '每 30 分钟');
  const bad = await api('POST', '/api/schedules', { name: 'x', prompt: 'y', cron: '61 * * * *' });
  ok('错误的 cron 被拒绝', bad.status === 400, bad.error);
  const s = await api('POST', '/api/schedules', { name: '晨报', prompt: '整理昨天的工单', cron: '0 9 * * *' });
  ok('创建定时任务', s.status === 200 && s.when === '每天 09:00', s.when);
  const before = ((await realFetch(BASE + '/api/sessions', { headers: { cookie } }).then((r) => r.json())) as any[]).length;
  tick(new Date(Date.parse(s.next_at) + 1000));
  const list = await realFetch(BASE + '/api/sessions', { headers: { cookie } }).then((r) => r.json()) as any[];
  ok('到点自动新建会话执行', list.length === before + 1 && list[0].title.startsWith('晨报'), list[0]?.title);
  const after = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.id === s.id);
  ok('执行后计算下一次时间', after.run_count === 1 && Date.parse(after.next_at) > Date.parse(s.next_at));
  // Agent 创建催办
  const fsid = (await api('POST', '/api/sessions', {})).id;
  const created = await findTool('schedule_create')!.run(toolCtx(fsid), { name: '催交报销单', kind: 'followup', every_minutes: 60, prompt: '提醒张磊提交报销单', max_runs: 2 });
  ok('Agent 可以创建催办', created.includes('已创建') && created.includes('最多 2 次'), created.slice(0, 40));
  const fu = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.name === '催交报销单');
  tick(new Date(Date.parse(fu.next_at) + 1000));
  const fev = await events(fsid);
  ok('催办在原会话里执行，并提示先检查是否已完成', fev.some((e) => e.type === 'message.user' && e.payload.text.includes('自动催办 · 第 1 次') && e.payload.text.includes('schedule_cancel')));
  await until(async () => !(await realFetch(`${BASE}/api/sessions/${fsid}`, { headers: { cookie } }).then((r) => r.json())).status?.match(/queued|running/), 10000);
  // 上一次还在等确认时会跳过（避免重复催），这里先停掉上一次
  const skipped = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.name === '催交报销单');
  tick(new Date(Date.parse(skipped.next_at) + 1000));
  const sk = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.name === '催交报销单');
  ok('上一次还没处理完时跳过这一次', sk.run_count === 1 && /跳过/.test(sk.last_error ?? ''), sk.last_error);
  await api('POST', `/api/sessions/${fsid}/cancel`);
  const fu2 = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.name === '催交报销单');
  tick(new Date(Date.parse(fu2.next_at) + 1000));
  const fu3 = ((await realFetch(BASE + '/api/schedules', { headers: { cookie } }).then((r) => r.json())) as any[]).find((x) => x.name === '催交报销单');
  ok('达到最多次数后自动停止', fu3.run_count === 2 && !fu3.enabled, `已执行 ${fu3.run_count} 次`);
  const cancel = await findTool('schedule_cancel')!.run(toolCtx(fsid), { id: fu3.id, reason: '已提交' });
  ok('Agent 可以结束催办', cancel.includes('已结束'));
  const once = await api('POST', '/api/schedules', { name: '一次性', prompt: '提醒开会', at: new Date(Date.now() + 3600_000).toISOString() });
  ok('一次性定时任务', once.max_runs === 1, once.when);
}

// ===================================================================
section('账号、权限与签名链接');
{
  const files = await realFetch(`${BASE}/api/sessions/${fsSession}/files`, { headers: { cookie } }).then((r) => r.json()) as any[];
  const adminSessions = (await realFetch(BASE + '/api/sessions', { headers: { cookie } }).then((r) => r.json())) as any[];
  const st = await api('GET', '/api/auth/status');
  ok('登录状态里有当前用户', st.user?.username === 'admin' && st.user.role === 'admin');
  const dup = await api('POST', '/api/auth/setup', { username: 'x', password: 'abcdefgh1' });
  ok('已有管理员后不能再走初始化', dup.status === 409);
  const weak = await api('POST', '/api/users', { username: 'lisi', password: '12345678' });
  ok('弱密码被拒绝', weak.status === 400, weak.error);
  const mem = await api('POST', '/api/users', { username: 'lisi', display_name: '李四', password: 'lisi-pass-1' });
  ok('管理员创建成员', mem.status === 200 && mem.role === 'member');
  const login = async (username: string, password: string) => {
    const r = await realFetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    return { status: r.status, cookie: String(r.headers.get('set-cookie') ?? '').split(';')[0], body: await r.json() };
  };
  const bad = await login('lisi', 'wrong-pass-1');
  ok('密码错误', bad.status === 401 && bad.body.error === '用户名或密码不对');
  const lm = await login('LISI', 'lisi-pass-1');
  ok('成员登录（用户名不区分大小写）', lm.status === 200 && !!lm.cookie);
  const asMember = (method: string, url: string, body?: unknown) => realFetch(BASE + url, { method, headers: { 'content-type': 'application/json', cookie: lm.cookie }, body: body ? JSON.stringify(body) : undefined });
  const ms = (await (await asMember('GET', '/api/sessions')).json()) as any[];
  ok('成员看不到别人的任务', Array.isArray(ms) && ms.length === 0, `管理员有 ${adminSessions.length} 个任务`);
  ok('成员打不开别人的任务', (await asMember('GET', `/api/sessions/${adminSessions[0].id}`)).status === 404);
  ok('成员不能发消息到别人的任务', (await asMember('POST', `/api/sessions/${adminSessions[0].id}/messages`, { text: 'hi' })).status === 404);
  ok('成员不能下载别人任务的文件', (await asMember('GET', `/api/files/${files[0].id}/download`)).status === 404);
  ok('成员不能改连接配置', (await asMember('POST', '/api/integrations', { type: 'bot.wecom', name: 'x' })).status === 403);
  ok('成员不能管理账号', (await asMember('GET', '/api/users')).status === 403);
  ok('成员不能改模型设置', (await asMember('PUT', '/api/settings', { model_provider: 'demo' })).status === 403);
  const msettings = await (await asMember('GET', '/api/settings')).json();
  ok('成员看不到模型密钥', !('anthropic_api_key' in msettings) && msettings.model_provider === 'demo');
  const own = await (await asMember('POST', '/api/sessions', {})).json();
  ok('成员可以建自己的任务', !!own.id);
  await asMember('PUT', '/api/memory', { path: '/preferences.md', content: '- 李四的偏好', version: 0 });
  const adminMem = (await api('GET', '/api/memory')) as any;
  const memberMem = (await (await asMember('GET', '/api/memory')).json()) as any[];
  ok('记忆按人隔离', memberMem.length === 1 && !JSON.stringify(adminMem).includes('李四的偏好'));
  const up = await realFetch(`${BASE}/api/sessions/${own.id}/uploads?name=${encodeURIComponent('名单.csv')}`, { method: 'POST', headers: { cookie: lm.cookie }, body: '姓名,手机\n张三,138' });
  const upj = await up.json();
  const evs = (await (await asMember('GET', `/api/sessions/${own.id}/events`)).json()) as any[];
  ok('上传附件到自己的任务', up.status === 200 && upj.path === 'uploads/名单.csv' && evs.some((e) => e.type === 'file.uploaded'));
  const up2 = await (await realFetch(`${BASE}/api/sessions/${own.id}/uploads?name=${encodeURIComponent('名单.csv')}`, { method: 'POST', headers: { cookie: lm.cookie }, body: 'x' })).json();
  ok('同名文件自动改名，不覆盖', up2.path === 'uploads/名单(2).csv', up2.path);
  ok('不能往别人的任务上传', (await realFetch(`${BASE}/api/sessions/${adminSessions[0].id}/uploads?name=a.txt`, { method: 'POST', headers: { cookie: lm.cookie }, body: 'x' })).status === 404);
  const all = (await api('GET', '/api/sessions?all=1')) as any;
  const allList = (await realFetch(BASE + '/api/sessions?all=1', { headers: { cookie } }).then((r) => r.json())) as any[];
  ok('管理员可以查看所有人的任务', allList.some((x) => x.id === own.id && x.owner_name === '李四'));
  const audit = (await realFetch(BASE + '/api/audit?limit=5', { headers: { cookie } }).then((r) => r.json())) as any[];
  ok('操作记录（管理员）', audit.length > 0 && 'session_title' in audit[0]);
  // 改密码后旧登录失效
  const ch = await realFetch(BASE + '/api/account', { method: 'PUT', headers: { 'content-type': 'application/json', cookie: lm.cookie }, body: JSON.stringify({ current_password: 'lisi-pass-1', new_password: 'lisi-pass-2' }) });
  const newCookie = String(ch.headers.get('set-cookie')).split(';')[0];
  ok('修改密码', ch.status === 200);
  ok('改密码后旧的登录立即失效', (await asMember('GET', '/api/sessions')).status === 401);
  ok('当前浏览器自动换成新的登录', (await realFetch(BASE + '/api/sessions', { headers: { cookie: newCookie } })).status === 200);
  // 停用账号
  await api('PUT', `/api/users/${mem.id}`, { disabled: true });
  ok('停用后不能再访问', (await realFetch(BASE + '/api/sessions', { headers: { cookie: newCookie } })).status === 401);
  const dl = await login('lisi', 'lisi-pass-2');
  ok('停用后不能登录', dl.status === 403 && dl.body.error.includes('停用'));
  const self = await api('PUT', `/api/users/${st.user.id}`, { disabled: true });
  ok('不能停用自己', self.status === 400);
  const ts = String(Date.now());
  const dt = await realFetch(`${BASE}/api/im/${dtApp.id}/callback`, { method: 'POST', headers: { 'content-type': 'application/json', timestamp: ts, sign: dingtalkCallbackSign('dt-secret', ts) }, body: JSON.stringify({ msgtype: 'text', text: { content: '帮助' }, msgId: 'd9', senderStaffId: 's', conversationType: '1' }) });
  ok('IM 回调不需要登录', dt.status === 200);
  const { signedPath } = await import('../../apps/server/src/auth.ts');
  const f = files[0];
  const okDl = await realFetch(BASE + signedPath(`/api/files/${f.id}/download`));
  const noDl = await realFetch(`${BASE}/api/files/${f.id}/download`);
  ok('带签名的文件链接可以直接下载，不带签名需要登录', okDl.status === 200 && noDl.status === 401);
  const tampered = await realFetch(BASE + signedPath(`/api/files/${f.id}/download`).replace(/sig=(.)/, (_m, c) => `sig=${c === 'X' ? 'Y' : 'X'}`));
  ok('签名被篡改时拒绝', tampered.status === 401);
  let limited = false;
  for (let i = 0; i < 12; i++) if ((await login('admin', 'nope-nope-1')).status === 429) limited = true;
  ok('连续输错密码会被限制', limited);
}

console.log(fail ? `\n${fail} 项未通过` : '\n全部通过');
fs.rmSync(DATA, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
