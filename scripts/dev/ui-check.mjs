// 界面自查：用全新的数据目录启动服务，造一些数据，逐页截图（桌面 + 手机），收集浏览器报错。
// 用法：node scripts/dev/ui-check.mjs [输出目录]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const OUT = process.argv[2] || '/tmp/ui';
fs.mkdirSync(OUT, { recursive: true });
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-ui-'));
const PORT = 8811;
const BASE = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SANDBOX_PROXY_PORT: '38911', MODEL_PROVIDER: 'demo' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 60 && !log.includes('已启动'); i++) await new Promise((r) => setTimeout(r, 200));
if (!log.includes('已启动')) {
  console.error('服务没有启动：\n' + log);
  process.exit(1);
}
const cleanup = () => {
  try {
    srv.kill();
  } catch {}
};
process.on('exit', cleanup);
process.on('uncaughtException', (e) => {
  console.error(e);
  cleanup();
  process.exit(1);
});

const errors = [];
const b = await chromium.launch();
const shot = async (page, name) => {
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
};
const watch = (page, tag) => {
  page.on('pageerror', (e) => errors.push(`[${tag}] ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/401|403|404/.test(m.text()) && errors.push(`[${tag}] ${m.text()}`));
};

const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const p = await ctx.newPage();
watch(p, 'desktop');
await p.goto(BASE);
await shot(p, '01-setup');
await p.locator('#setup-name').fill('王经理');
await p.locator('#setup-pw').fill('admin-pass-1');
await p.getByLabel('再输一次密码').fill('admin-pass-1');
await p.getByRole('button', { name: '创建并进入' }).click();
await p.waitForTimeout(800);
await shot(p, '02-welcome-empty');

// 造数据
const api = async (method, url, body) => {
  const r = await p.request.fetch(BASE + url, { method, data: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json' } });
  return r.json().catch(() => ({}));
};
await api('POST', '/api/integrations', { type: 'bot.wecom', name: '项目群', config: { auto_send: true }, secrets: { webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd1234' } });
await api('POST', '/api/integrations', { type: 'bot.dingtalk', name: '管理层群', config: { keyword: '提醒' }, secrets: { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=x9y8', secret: 'SEC123' } });
await api('POST', '/api/integrations', { type: 'app.feishu', name: '飞书', config: { app_id: 'cli_a1b2' }, secrets: { app_secret: 's1' } });
await api('POST', '/api/integrations', { type: 'conn.http', name: '采购系统', config: { base_url: 'https://erp.example.com/api', auth: 'bearer', description: '查订单、建采购单、传发票', operations: [{ id: 'a' }, { id: 'b' }] }, secrets: { token: 't' } });
await api('POST', '/api/integrations', { type: 'conn.web', name: '报销系统', config: { start_url: 'https://bx.example.com/login', description: '查报销单、提交报销' }, secrets: { username: 'zhangsan', password: 'p' } });
await api('POST', '/api/nodes', { name: '财务室电脑', description: '装有用友 U8 客户端', allow: ['ui', 'file_put', 'file_get', 'screenshot'] });
await api('POST', '/api/contacts', { name: '张磊', mobile: '13800000001', note: '采购' });
await api('POST', '/api/contacts', { name: '李娜', mobile: '13800000002', feishu_open_id: 'ou_x' });
await api('POST', '/api/schedules', { name: '每日晨报', prompt: '汇总昨天新增的工单和未处理事项，整理成晨报发到项目群。', cron: '0 9 * * 1-5' });
await api('POST', '/api/schedules', { name: '周报提醒', prompt: '在项目群里提醒大家下班前交周报，@所有人。', cron: '0 15 * * 5' });
await api('POST', '/api/users', { username: 'zhanglei', display_name: '张磊', password: 'zhang-pass-1' });
await api('PUT', '/api/memory', { path: '/preferences.md', content: '- 报表都用 Excel，金额保留两位小数\n- 周报发到项目群，抄送管理层群', version: 0 });
// 三个任务：一个完成、一个等确认、一个有附件
const s1 = await api('POST', '/api/sessions', {});
await api('POST', `/api/sessions/${s1.id}/messages`, { text: '整理一份本周销售周报' });
await p.request.fetch(`${BASE}/api/sessions/${s1.id}/uploads?name=${encodeURIComponent('销售明细.xlsx')}`, { method: 'POST', data: Buffer.from('fake') });
const s2 = await api('POST', '/api/sessions', {});
await api('PUT', `/api/integrations`, {});
await api('POST', `/api/sessions/${s2.id}/messages`, { text: '整理日报并通知管理层群里的同事' });
await new Promise((r) => setTimeout(r, 6000));

await p.goto(BASE + '/#/');
await shot(p, '03-welcome');
await p.goto(`${BASE}/#/s/${s2.id}`);
await shot(p, '04-session-approval');
await p.goto(`${BASE}/#/s/${s1.id}`);
await shot(p, '05-session-done');
// 展开一步
await p.locator('.step-head').first().click();
await shot(p, '05b-step-open');
// 挑选数据卡片
const s3 = await api('POST', '/api/sessions', {});
const csv = '单号,客户,金额,下单日期,业务员\n' + Array.from({ length: 24 }, (_, i) => `SO-2026${String(1100 + i)},${['华东一中', '实验小学', '第三中学', '育才学校'][i % 4]},${(1200 + i * 137.5).toFixed(2)},2026-11-${String((i % 20) + 1).padStart(2, '0')},${['张磊', '李娜', '王强'][i % 3]}`).join('\n');
await p.request.fetch(`${BASE}/api/sessions/${s3.id}/uploads?name=${encodeURIComponent('11月销售订单.csv')}`, { method: 'POST', data: csv });
await api('POST', `/api/sessions/${s3.id}/messages`, { text: '把这个表格里的订单录入 ERP 的销售订单菜单' });
for (let i = 0; i < 40; i++) {
  const ev = await api('GET', `/api/sessions/${s3.id}/events?since=0`);
  if (Array.isArray(ev) && ev.some((e) => e.type === 'question.requested')) break;
  await p.waitForTimeout(250);
}
await p.goto(`${BASE}/#/s/${s3.id}`);
await p.waitForTimeout(600);
await p.locator('.pick tbody tr').nth(1).click();
await p.locator('.pick-search').fill('一中');
await shot(p, '05c-pick');
await p.locator('.pick-search').fill('');
for (const [hash, name, tab] of [
  ['connect', '06-connect', null],
  ['connect', '07-connect-apps', '在聊天软件里用'],
  ['connect', '08-connect-systems', '业务系统'],
  ['connect', '09-connect-nodes', '电脑'],
  ['connect', '10-connect-contacts', '通讯录'],
  ['schedules', '11-schedules', null],
  ['memory', '12-memory', null],
  ['settings', '13-settings', null],
  ['users', '14-users', null],
  ['audit', '15-audit', null],
  ['account', '16-account', null],
]) {
  await p.goto(`${BASE}/#/${hash}`);
  await p.waitForTimeout(400);
  if (tab) await p.getByRole('tab', { name: new RegExp(tab) }).click();
  await shot(p, name);
}
// 开始使用
await p.goto(`${BASE}/#/setup`);
await p.waitForTimeout(700);
await shot(p, '00-setup');
await p.locator('.preset').nth(0).click();
await p.locator('.setup-step').nth(2).locator('.setup-head').click();
await p.waitForTimeout(300);
await shot(p, '00b-setup-check');

// 电脑操作员：边做边报告 + 带截图的确认卡片（直接往数据库里写一段操作记录）
{
  const s5 = await api('POST', '/api/sessions', {});
  const shotsDir = path.join(DATA, 'workspaces', s5.id, 'screens', 'opdemo');
  fs.mkdirSync(shotsDir, { recursive: true });
  await p.goto(`${BASE}/#/connect`);
  await p.waitForTimeout(300);
  fs.writeFileSync(path.join(shotsDir, '001.jpg'), await p.screenshot({ type: 'jpeg', quality: 70 }));
  await p.goto(`${BASE}/#/settings`);
  await p.waitForTimeout(300);
  fs.writeFileSync(path.join(shotsDir, '002.jpg'), await p.screenshot({ type: 'jpeg', quality: 70 }));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'zq.db'));
  const t = (k) => new Date(Date.now() - (20 - k) * 4000).toISOString();
  const evs = [
    ['message.user', { text: '帮我在微信里给 K&K小能手 发：宝，下班了么？' }],
    ['message.assistant', { content: [{ type: 'text', text: '好的，我让操作员在你电脑上的微信里发。' }, { type: 'tool_use', id: 'tu_op', name: 'computer_task', input: { node: '本机', goal: '在微信里给 K&K小能手 发消息：宝，下班了么？' } }] }],
    ['tool_call.started', { tool_use_id: 'tu_op', name: 'computer_task', input: { node: '本机', goal: '在微信里给 K&K小能手 发消息：宝，下班了么？' }, risk: 'L2', title: '操作电脑：在微信里给 K&K小能手 发消息' }],
    ['tool_call.progress', { tool_use_id: 'tu_op', text: '微信在打开的窗口列表里，切过去 → 切换到窗口「微信」', image: 'screens/opdemo/001.jpg' }],
    ['tool_call.progress', { tool_use_id: 'tu_op', text: '左上角是搜索框 → 点「搜索」', image: 'screens/opdemo/001.jpg' }],
    ['tool_call.progress', { tool_use_id: 'tu_op', text: '搜索框已经选中 → 输入「K&K小能手」', image: 'screens/opdemo/002.jpg' }],
    ['tool_call.progress', { tool_use_id: 'tu_op', text: '第一个结果就是 K&K小能手 → 按键 enter', image: 'screens/opdemo/002.jpg' }],
    ['tool_call.progress', { tool_use_id: 'tu_op', text: '聊天窗口标题是 K&K小能手，光标在输入框 → 输入「宝，下班了么？」', image: 'screens/opdemo/002.jpg' }],
    ['tool_call.finished', { tool_use_id: 'tu_op', name: 'computer_task', ok: true, output: '需要用户确认（操作编号 opdemo）：下一步要「点「发送(S)」」', ms: 21000 }],
    ['message.assistant', { content: [{ type: 'tool_use', id: 'tu_cf', name: 'computer_confirm', input: { op_id: 'opdemo' } }] }],
    ['approval.requested', { approval_id: 'apr_demo', tool_use_id: 'tu_cf', name: 'computer_confirm', input: { op_id: 'opdemo' }, risk: 'L3', title: '在「微信」里点「发送(S)」，做了就收不回', summary: '要完成的事：在微信里给 K&K小能手 发消息：宝，下班了么？\n下一步：点「发送(S)」（截图上框出来的就是要点的地方）\n这一步做了就收不回。看清楚对不对，再点同意。', image: 'screens/opdemo/002.jpg' }],
  ];
  const ins = db.prepare('INSERT INTO events (session_id, seq, run_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  evs.forEach(([type, payload], k) => ins.run(s5.id, 100 + k, null, type, JSON.stringify(payload), t(k)));
  db.close();
  await p.goto(`${BASE}/#/s/${s5.id}`);
  await p.waitForTimeout(800);
  await shot(p, '05d-operator');
}

// 执行节点：打开启动文件面板
await p.goto(`${BASE}/#/connect`);
await p.getByRole('tab', { name: /^电脑/ }).click();
await p.getByRole('button', { name: '启动文件', exact: true }).first().click();
await p.locator('.node-cmd').scrollIntoViewIfNeeded();
await shot(p, '09b-node-setup');
await p.goto(`${BASE}/#/connect`);
await p.getByRole('tab', { name: /发通知的群/ }).click();
await p.getByText('添加企业微信群').click();
await shot(p, '17-connect-form');
await p.goto(`${BASE}/#/`);
await p.locator('.account-btn').click();
await shot(p, '18-account-menu');
await p.keyboard.press('Escape');
await p.goto(`${BASE}/#/`);
await p.locator('.task-item').first().hover();
await p.locator('.task-more').first().click();
await shot(p, '19-task-menu');

// 登录页（新浏览器）
const c2 = await b.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
const p2 = await c2.newPage();
watch(p2, 'login');
await p2.goto(BASE);
await p2.waitForTimeout(3600);
await shot(p2, '20-login');
await p2.getByLabel('用户名').fill('zhanglei');
await p2.getByLabel('密码', { exact: true }).fill('wrong-pass-1');
await p2.getByRole('button', { name: '登录' }).click();
await shot(p2, '21-login-error');
await p2.getByLabel('密码', { exact: true }).fill('zhang-pass-1');
await p2.getByRole('button', { name: '登录' }).click();
await p2.waitForTimeout(800);
await shot(p2, '22-member-welcome');

// 手机
const m = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' });
const mp = await m.newPage();
watch(mp, 'mobile');
await mp.goto(BASE);
await shot(mp, '30-m-login');
await mp.getByLabel('用户名').fill('admin');
await mp.getByLabel('密码', { exact: true }).fill('admin-pass-1');
await mp.getByRole('button', { name: '登录' }).click();
await mp.waitForTimeout(800);
await shot(mp, '31-m-welcome');
await mp.goto(`${BASE}/#/s/${s2.id}`);
await shot(mp, '32-m-session');
await mp.goto(`${BASE}/#/s/${s3.id}`);
await shot(mp, '32b-m-pick');
await mp.locator('.nav-toggle').click();
await shot(mp, '33-m-nav');
await mp.goto(`${BASE}/#/connect`);
await shot(mp, '34-m-connect');
await mp.goto(`${BASE}/#/schedules`);
await shot(mp, '35-m-schedules');

await b.close();
srv.kill();
fs.rmSync(DATA, { recursive: true, force: true });
console.log('截图目录：', OUT);
console.log(errors.length ? `浏览器报错 ${errors.length} 条：\n${[...new Set(errors)].join('\n')}` : '浏览器没有报错');
