// 网页系统连接器：没有接口、只能在网页上操作的系统（老 OA、报销、教务、政务平台……），用浏览器自动操作。
// - 账号密码加密保存。用 {"do":"login"} 自动登录，或在 value 里写 {{username}} / {{password}}，服务端执行时才替换，模型看不到密码
// - 打开页面发现需要登录时会自动先登录；登录状态（Cookie）按连接器保存，下次不用重新登录
// - 只允许打开配置的网站；点"提交 / 保存 / 删除 / 审批"之类的按钮、上传文件会先请你确认
// - 兼容模型常见的不规范写法（例如 "fill 账号 admin"、"fill{账号, admin}"、input / type / open 等别名）
// 需要安装 Playwright：npm i playwright && npx playwright install chromium（Windows 上也可以直接用本机 Edge / Chrome）
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { getSecrets, listIntegrations, type Integration } from '../store/integrations.ts';
import { redact } from '../store/vault.ts';
import { runWebOnNode } from './browser-node.ts';
import type { RiskLevel } from '../../../../packages/contracts/src/index.ts';

export type WebCfg = { start_url: string; description?: string; allowed_hosts?: string[]; headless?: boolean; submit_words?: string; via_node?: string; access?: 'all' | 'admin' | string[] };

export const STEP_KINDS = ['login', 'goto', 'fill', 'click', 'select', 'check', 'upload', 'press', 'wait', 'read', 'table', 'screenshot', 'download'] as const;
export type StepKind = (typeof STEP_KINDS)[number];
// 统一后的步骤：target 是"人看得见的名字"（输入框的标签 / 占位文字、按钮文字），selector 是 CSS 选择器
export type WebStep = {
  do: StepKind;
  target?: string;
  selector?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  role?: string;
  value?: string;
  url?: string;
  option?: string;
  file?: string;
  key?: string;
  ms?: number;
  name?: string;
  save_as?: string;
  click_text?: string;
};

// 给模型看的参数结构：每个字段都写清楚，避免把所有内容塞进 do 里
export const STEP_SCHEMA = {
  type: 'object',
  properties: {
    do: { type: 'string', enum: [...STEP_KINDS], description: '这一步做什么' },
    selector: { type: 'string', description: 'CSS 选择器，例如 #login-username、button[type=submit]。知道时优先用它' },
    label: { type: 'string', description: '输入框旁边的文字或占位提示，例如"账号""用户名""搜索"' },
    text: { type: 'string', description: 'click 时：按钮、链接、菜单上的文字，例如"登录""系统管理""新建用户"' },
    value: { type: 'string', description: 'fill 时要填写的内容。密码请写 {{password}}，账号写 {{username}}' },
    url: { type: 'string', description: 'goto 时要打开的网址（只能是这个系统的网址）' },
    option: { type: 'string', description: 'select 时要选的选项文字' },
    file: { type: 'string', description: 'upload 时工作区里的文件路径' },
    key: { type: 'string', description: 'press 时的按键，例如 Enter、Tab' },
    ms: { type: 'number', description: 'wait 时等待的毫秒数' },
    name: { type: 'string', description: 'screenshot 时保存的文件名' },
    save_as: { type: 'string', description: 'download 时保存到工作区的路径' },
  },
  required: ['do'],
};

export const STEP_GUIDE = `steps 是对象数组，每个对象用 do 指定动作，其他参数放在单独的字段里（不要把参数写进 do）。例如：
[{"do":"login"},
 {"do":"click","text":"系统管理"},
 {"do":"click","text":"用户管理"},
 {"do":"click","text":"新建用户"},
 {"do":"fill","label":"用户名","value":"test01"},
 {"do":"fill","selector":"#password","value":"Abc12345"},
 {"do":"click","text":"保存"},
 {"do":"read"}]
动作：login（用保存的账号密码自动登录）、goto{url}、fill{label 或 selector, value}、click{text 或 selector}、select{label 或 selector, option}、check{label 或 selector}、upload{label 或 selector, file}、press{key}、wait{ms 或 text}、read{selector 可选}、table{selector 可选}、screenshot{name 可选}、download{text 或 selector, save_as}。`;

export const webConnectors = () => (listIntegrations('conn.web') as Integration<WebCfg>[]).filter((c) => c.enabled);

// ---------- 兼容不规范的写法 ----------
const ALIAS: Record<string, StepKind> = {
  login: 'login', signin: 'login', sign_in: 'login', 登录: 'login',
  goto: 'goto', open: 'goto', navigate: 'goto', visit: 'goto', go: 'goto', url: 'goto',
  fill: 'fill', input: 'fill', type: 'fill', enter: 'fill', set: 'fill', write: 'fill', 填写: 'fill',
  click: 'click', tap: 'click', press_button: 'click', 点击: 'click',
  select: 'select', choose: 'select',
  check: 'check', tick: 'check',
  upload: 'upload', attach: 'upload',
  press: 'press', key: 'press', keypress: 'press',
  wait: 'wait', sleep: 'wait',
  read: 'read', get_text: 'read', text: 'read', extract: 'read', 读取: 'read',
  table: 'table',
  screenshot: 'screenshot', capture: 'screenshot',
  download: 'download',
};

const looksLikeSelector = (s: string) => /^[#.\[]|^[a-z]+\[|^[a-z]+[#.][\w-]|[>~]|^(input|button|select|textarea|a)$/i.test(s.trim());
const unquote = (s: string) => s.trim().replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '').trim();

function parseArgs(rest: string): { kv: Record<string, string>; pos: string[] } {
  let r = rest.trim();
  if (/^[{(]/.test(r) && /[})]$/.test(r)) r = r.slice(1, -1).trim();
  if (!r) return { kv: {}, pos: [] };
  // JSON 片段：{"selector": "#a", "value": "b"} 或 "selector": "#a", ...
  try {
    const j = JSON.parse(r.startsWith('{') ? r : `{${r}}`);
    if (j && typeof j === 'object') return { kv: Object.fromEntries(Object.entries(j).map(([k, v]) => [k, String(v)])), pos: [] };
  } catch {}
  const parts = r.split(/\s*[,，]\s*/).filter(Boolean);
  const kv: Record<string, string> = {};
  const pos: string[] = [];
  for (const p of parts.length > 1 ? parts : r.split(/\s+/)) {
    const m = p.match(/^(selector|label|placeholder|text|value|url|option|file|key|ms|name|save_as|target)\s*[:=]\s*(.+)$/i);
    if (m) kv[m[1].toLowerCase()] = unquote(m[2]);
    else pos.push(unquote(p));
  }
  // "fill label 账号 admin" / "fill selector #a admin"
  if (pos.length >= 2 && /^(selector|label|placeholder|text)$/i.test(pos[0])) {
    kv[pos[0].toLowerCase()] = pos[1];
    pos.splice(0, 2);
  }
  return { kv, pos };
}

export function normalizeStep(raw: unknown): WebStep | { error: string } {
  let o: Record<string, any>;
  if (typeof raw === 'string') o = { do: raw };
  else if (raw && typeof raw === 'object') o = { ...(raw as object) };
  else return { error: `无法识别的步骤：${JSON.stringify(raw)}` };
  let doStr = String(o.do ?? o.action ?? o.type ?? o.op ?? '').trim();
  const m = doStr.match(/^([A-Za-z_]+|[一-龥]{2})\s*([\s\S]*)$/);
  if (!m) return { error: `步骤缺少 do：${JSON.stringify(raw)}` };
  const kind = ALIAS[m[1].toLowerCase()] ?? ALIAS[m[1]];
  if (!kind) return { error: `不支持的动作「${m[1]}」` };
  const st: WebStep = { do: kind };
  for (const k of ['selector', 'label', 'placeholder', 'text', 'role', 'value', 'url', 'option', 'file', 'key', 'name', 'save_as', 'click_text', 'target'] as const) if (o[k] !== undefined && o[k] !== null && k !== 'role') (st as any)[k] = String(o[k]);
  if (o.ms !== undefined) st.ms = Number(o.ms);
  // do 里塞了参数时拆出来
  const { kv, pos } = parseArgs(m[2] ?? '');
  for (const [k, v] of Object.entries(kv)) if ((st as any)[k] === undefined) (st as any)[k] = k === 'ms' ? Number(v) : v;
  const take = () => pos.shift();
  switch (kind) {
    case 'goto':
      st.url ??= take() ?? st.target;
      break;
    case 'fill':
      if (!st.selector && !st.label && !st.placeholder && !st.target) st.target = take();
      if (st.value === undefined) st.value = pos.length ? pos.join(' ') : undefined;
      break;
    case 'click':
    case 'check':
      if (!st.selector && !st.text && !st.label && !st.target) st.target = pos.join(' ') || undefined;
      break;
    case 'select':
      if (!st.selector && !st.label && !st.target) st.target = take();
      st.option ??= pos.join(' ') || st.value;
      break;
    case 'upload':
      if (pos.length >= 2 && !st.selector && !st.label) st.target = take();
      st.file ??= take() ?? st.value;
      break;
    case 'press':
      st.key ??= take() ?? st.value ?? 'Enter';
      break;
    case 'wait':
      if (st.ms === undefined && !st.text && !st.selector) {
        const p = take();
        if (p && /^\d+$/.test(p)) st.ms = Number(p);
        else if (p) st.text = p;
      }
      break;
    case 'read':
    case 'table':
      if (!st.selector && pos.length) st.target = pos.join(' ');
      break;
    case 'screenshot':
      st.name ??= take();
      break;
    case 'download':
      st.save_as ??= pos.pop();
      if (!st.selector && !st.text && !st.click_text) st.target = pos.join(' ') || undefined;
      break;
  }
  // target 是 CSS 选择器时放到 selector
  if (st.target && looksLikeSelector(st.target) && !st.selector) {
    st.selector = st.target;
    delete st.target;
  }
  if (st.click_text && !st.text) st.text = st.click_text;
  if (kind === 'fill' && st.value === undefined) return { error: 'fill 需要 value（要填写的内容）' };
  if (kind === 'goto' && !st.url) return { error: 'goto 需要 url' };
  if (kind === 'upload' && !st.file) return { error: 'upload 需要 file（工作区里的文件路径）' };
  if (kind === 'download' && !st.save_as) return { error: 'download 需要 save_as（保存路径）' };
  return st;
}

export function normalizeSteps(raw: unknown): { steps: WebStep[]; errors: string[] } {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string') {
    try {
      const j = JSON.parse(raw);
      arr = Array.isArray(j) ? j : [j];
    } catch {
      arr = raw.split(/\n|；|;/).filter((x) => x.trim());
    }
  } else if (raw && typeof raw === 'object') arr = [raw];
  const steps: WebStep[] = [];
  const errors: string[] = [];
  arr.forEach((r, i) => {
    const s = normalizeStep(r);
    if ('error' in s) errors.push(`第 ${i + 1} 步：${s.error}`);
    else steps.push(s);
  });
  return { steps, errors };
}

const DEFAULT_SUBMIT = '提交|保存|确定|确认|发送|删除|审批|通过|驳回|发布|报名|申请|付款|支付|下单|submit|save|delete|confirm|send|approve';

export function webRisk(c: Integration<WebCfg>, raw: unknown): RiskLevel {
  const { steps } = normalizeSteps(raw);
  const words = new RegExp(c.config.submit_words || DEFAULT_SUBMIT, 'i');
  for (const s of steps) {
    if (s.do === 'upload') return 'L2';
    if (s.do === 'click' && words.test(`${s.text ?? ''} ${s.target ?? ''} ${s.selector ?? ''}`)) return 'L2';
    if (s.do === 'press' && /enter/i.test(s.key ?? '') && steps.some((x) => x.do === 'fill' && !/\{\{(username|password)\}\}/.test(x.value ?? ''))) return 'L2';
  }
  return 'L1';
}

const where = (s: WebStep) => s.label ?? s.placeholder ?? s.target ?? s.text ?? s.selector ?? '';
export function describeSteps(raw: unknown) {
  const { steps, errors } = normalizeSteps(raw);
  const v = (x?: string) => (x && /\{\{password\}\}/.test(x) ? '（密码）' : x && /\{\{username\}\}/.test(x) ? '（保存的账号）' : x);
  return [
    ...steps.map((s, i) => {
      switch (s.do) {
        case 'login': return `${i + 1}. 用保存的账号登录`;
        case 'goto': return `${i + 1}. 打开 ${s.url}`;
        case 'fill': return `${i + 1}. 在「${where(s)}」填写 ${v(s.value)}`;
        case 'click': return `${i + 1}. 点击「${where(s)}」`;
        case 'select': return `${i + 1}. 在「${where(s)}」选择 ${s.option}`;
        case 'check': return `${i + 1}. 勾选「${where(s)}」`;
        case 'upload': return `${i + 1}. 上传文件 ${s.file}`;
        case 'press': return `${i + 1}. 按 ${s.key}`;
        case 'download': return `${i + 1}. 下载并保存为 ${s.save_as}`;
        case 'wait': return `${i + 1}. 等待${s.ms ? ` ${s.ms} 毫秒` : `「${s.text ?? s.selector}」出现`}`;
        case 'read': return `${i + 1}. 读取页面内容`;
        case 'table': return `${i + 1}. 读取表格`;
        case 'screenshot': return `${i + 1}. 截图`;
      }
    }),
    ...errors,
  ].join('\n');
}

let pw: any = null;
async function playwright() {
  if (pw) return pw;
  try {
    // @ts-ignore 可选依赖
    pw = await import('playwright');
    return pw;
  } catch {
    throw new Error('服务器上还没有安装浏览器组件。请在项目目录运行：npm i playwright && npx playwright install chromium');
  }
}

let browser: any = null;
async function getBrowser(headless: boolean) {
  if (browser?.isConnected()) return browser;
  const { chromium } = await playwright();
  const tries = [{}, { channel: 'msedge' }, { channel: 'chrome' }];
  let last: unknown;
  for (const t of tries) {
    try {
      browser = await chromium.launch({ headless, ...t });
      return browser;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`无法启动浏览器：${(last as Error)?.message?.split('\n')[0]}。请运行 npx playwright install chromium`);
}

const stateDir = path.join(config.dataDir, 'browser');

export type WebRunCtx = { sessionId?: string; readFile: (p: string) => Promise<Buffer | null>; writeFile: (p: string, b: Buffer) => Promise<void> };

const NAV_TIMEOUT = 45_000; // 打开页面最多等多久（很多校内系统首页很重）
const FIND_TIMEOUT = 10_000; // 找元素最多等多久（单页应用的内容会晚一点渲染出来）
const IDLE_CLOSE = 10 * 60_000; // 同一任务的浏览器页面空闲多久后关闭

// ---------- 同一个任务里浏览器页面保持打开：下一次操作接着当前页面继续 ----------
type Live = { context: any; page: any; timer?: NodeJS.Timeout; stateFile: string };
const live = new Map<string, Live>();

async function saveState(l: Live) {
  await l.context.storageState({ path: l.stateFile }).catch(() => {});
}
export async function closeWebSession(key?: string) {
  for (const [k, l] of live) {
    if (key && k !== key && !k.startsWith(`${key}:`)) continue;
    clearTimeout(l.timer);
    await saveState(l);
    await l.context.close().catch(() => {});
    live.delete(k);
  }
}

async function getPage(c: Integration<WebCfg>, key: string): Promise<{ page: any; fresh: boolean; l: Live }> {
  const old = live.get(key);
  if (old && !old.page.isClosed()) {
    clearTimeout(old.timer);
    return { page: old.page, fresh: false, l: old };
  }
  if (old) live.delete(key);
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, `${c.id}.json`);
  const b = await getBrowser(c.config.headless !== false);
  const context = await b.newContext({
    storageState: fs.existsSync(stateFile) ? stateFile : undefined,
    locale: 'zh-CN',
    acceptDownloads: true,
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT);
  // 网页弹出的确认框（confirm / alert）自动点"确定"，否则后面的操作会卡住
  page.on('dialog', (d: any) => d.accept().catch(() => {}));
  const l: Live = { context, page, stateFile };
  live.set(key, l);
  return { page, fresh: true, l };
}

function scheduleClose(key: string, l: Live) {
  clearTimeout(l.timer);
  l.timer = setTimeout(() => closeWebSession(key).catch(() => {}), IDLE_CLOSE);
  l.timer.unref?.();
}

// 打开网址：先等服务器响应，再尽量等页面加载完；超时自动重试一次
async function openUrl(page: any, url: string) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: NAV_TIMEOUT });
      await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
      await settle(page, 6000);
      return;
    } catch (e) {
      if (attempt === 2) throw new Error(`打开 ${url} 超过 ${NAV_TIMEOUT / 1000} 秒没有响应（重试过一次）。系统可能很慢或暂时连不上，可以稍后再试`);
    }
  }
}

// 等页面"安静"下来：网络请求结束（最多等 maxMs），再留一点渲染时间
async function settle(page: any, maxMs = 3000) {
  await page.waitForLoadState('networkidle', { timeout: maxMs }).catch(() => {});
  await page.waitForTimeout(250);
}

// 点击之后：很多系统先播放动画或定时渲染，网络空闲不代表页面画完了。
// 等页面开始变化、并且安静 0.5 秒；2.5 秒内一直没变化就认为不会再变。
const DOM_QUIET_JS = (maxMs: number) => `new Promise(function (res) {
  var start = Date.now(), last = start, changed = false;
  var ob = new MutationObserver(function () { last = Date.now(); changed = true; });
  ob.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  var t = setInterval(function () {
    var now = Date.now();
    if ((changed && now - last > 500) || (!changed && now - start > 2500) || now - start > ${maxMs}) {
      clearInterval(t); ob.disconnect(); res(changed);
    }
  }, 100);
})`;

async function settleAfterAction(page: any, maxMs = 6000) {
  await Promise.all([
    page.waitForLoadState('networkidle', { timeout: maxMs }).catch(() => {}),
    page.evaluate(DOM_QUIET_JS(maxMs)).catch(() => {}),
  ]);
  await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {});
}

const DIALOG_SEL = '[role=dialog],[role=alertdialog],dialog[open],.modal.show,.modal.in,.el-dialog,.el-drawer,.el-message-box,.ant-modal,.ant-drawer-content,.arco-modal,.layui-layer,.van-dialog';

// 当前是否有打开的弹窗（新建、编辑等表单常在弹窗里）
async function openDialog(page: any) {
  const d = page.locator(DIALOG_SEL).filter({ visible: true });
  const n = await d.count().catch(() => 0);
  return n > 0 ? d.nth(n - 1) : null;
}

// 按"人看得见的名字"找元素：有弹窗时先在弹窗里找；元素还没渲染出来时会等一会儿
async function smartLocate(page: any, st: WebStep, kind: 'input' | 'clickable' | 'any') {
  const deadline = Date.now() + FIND_TIMEOUT;
  const name = st.label ?? st.placeholder ?? st.text ?? st.target;
  if (!st.selector && !name) throw new Error('需要提供 selector、label 或 text 之一');
  const esc = (name ?? '').replace(/"/g, '\\"');
  const build = (root: any) => {
    if (st.selector) return [root.locator(st.selector)];
    if (kind === 'input')
      return [
        root.getByLabel(name, { exact: true }),
        root.getByPlaceholder(name, { exact: true }),
        root.getByLabel(name),
        root.getByPlaceholder(name),
        root.getByRole('textbox', { name }),
        root.getByRole('combobox', { name }),
        root.getByRole('spinbutton', { name }),
        root.locator(`[name="${esc}"], [id="${esc}"], [aria-label*="${esc}"], [title*="${esc}"]`),
        // 标签和输入框不在一起的表单：找写着这个字的格子后面的第一个输入框
        root.locator(`xpath=.//*[normalize-space(text())="${esc}" or normalize-space(text())="${esc}：" or normalize-space(text())="${esc}:" or normalize-space(text())="*${esc}"]/following::*[self::input[not(@type="hidden")] or self::textarea or self::select][1]`),
      ];
    if (kind === 'clickable')
      return [
        root.getByRole('button', { name, exact: true }),
        root.getByRole('link', { name, exact: true }),
        root.getByRole('menuitem', { name }),
        root.getByRole('tab', { name }),
        root.getByRole('button', { name }),
        root.getByRole('link', { name }),
        root.getByText(name, { exact: true }),
        root.getByText(name),
        root.locator(`[title*="${esc}"], [aria-label*="${esc}"], [value="${esc}"]`),
      ];
    return [root.getByLabel(name), root.getByText(name), root.locator(`[name="${esc}"], [aria-label*="${esc}"]`)];
  };
  for (;;) {
    const dlg = await openDialog(page);
    const roots = dlg ? [dlg, page] : [page];
    for (const root of roots)
      for (const c of build(root)) {
        const v = c.filter({ visible: true });
        if ((await v.count().catch(() => 0)) > 0) return v.first();
      }
    if (Date.now() > deadline) break;
    await page.waitForTimeout(300);
  }
  // 最后再看看有没有不可见但存在的（例如被折叠的菜单）
  for (const c of build(page)) if ((await c.count().catch(() => 0)) > 0) return c.first();
  throw new Error(`等了 ${FIND_TIMEOUT / 1000} 秒，页面上还是没有「${st.selector ?? name}」`);
}

// 自动登录：找密码框和它前面的账号框，填入保存的账号密码，再点登录按钮（找不到就按回车）
async function autoLogin(page: any, s: Record<string, string>): Promise<string> {
  if (!s.username || !s.password) throw new Error('这个系统还没有保存登录账号和密码（在「连接 → 业务系统」里修改）');
  const pwBox = page.locator('input[type=password]').filter({ visible: true });
  if ((await pwBox.count()) === 0) return '页面上没有密码框，已经是登录状态';
  const userBox = page
    .locator('input:not([type=password]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])')
    .filter({ visible: true });
  if ((await userBox.count()) > 0) {
    const pwTop = (await pwBox.first().boundingBox())?.y ?? 0;
    let target = userBox.first();
    for (let i = 0; i < (await userBox.count()); i++) {
      const b = await userBox.nth(i).boundingBox();
      if (b && b.y <= pwTop) target = userBox.nth(i);
    }
    await target.fill(s.username);
  }
  await pwBox.first().fill(s.password);
  const before = page.url();
  const btn = page.locator('button[type=submit], input[type=submit]').filter({ visible: true });
  const named = page.getByRole('button', { name: /^\s*(登\s*录|登入|login|log in|sign in|确定)\s*$/i }).filter({ visible: true });
  if ((await named.count()) > 0) await named.first().click();
  else if ((await btn.count()) > 0) await btn.first().click();
  else await pwBox.first().press('Enter');
  // 等密码框消失（单页应用登录后通常不跳转网址）
  await page
    .locator('input[type=password]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: 'hidden', timeout: 15_000 })
    .catch(() => {});
  await settleAfterAction(page, 8000);
  const still = (await page.locator('input[type=password]').filter({ visible: true }).count()) > 0;
  const body = `${await page.title().catch(() => '')}\n${await page.locator('body').innerText().catch(() => '')}`;
  const tip = body.match(/[^\n]*(密码错误|密码不正确|用户名或密码|账号或密码|登录失败|验证码|账号不存在|incorrect|invalid (user|pass))[^\n]*/i)?.[0];
  if ((still && page.url() === before) || tip) {
    throw new Error(`登录没有成功${tip ? `，页面提示：${tip.trim().slice(0, 80)}` : ''}。请检查保存的账号密码；如果需要验证码，暂时无法自动登录`);
  }
  return '已用保存的账号登录';
}

// ---------- 当前页面概况：弹窗优先，然后是主区域；导航菜单压缩成一行 ----------
type Snap = { title: string; url: string; dialog: string | null; text: string; inputs: string[]; buttons: string[]; nav: string[] };

// 在浏览器里执行的脚本用纯 JavaScript 字符串传进去（转译工具给函数加的辅助代码在浏览器里不存在）
const SNAP_JS = String.raw`(function (DIALOG_SEL, textLimit) {
  function vis(e) {
    var b = e.getBoundingClientRect();
    var st = getComputedStyle(e);
    return b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  }
  var dialogs = Array.prototype.filter.call(document.querySelectorAll(DIALOG_SEL), vis);
  var dialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
  function isNav(e) {
    return !!e.closest('nav,aside,header,[role=navigation],[class*=sidebar],[class*=side-bar],[class*=sider],[class*=nav-menu],[class*=el-menu],[class*=ant-menu]');
  }
  function label(e) {
    var l = (e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.innerText || e.value || e.getAttribute('name') || '';
    if (!l && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')) {
      var p = e.parentElement;
      for (var k = 0; k < 3 && p && !l; k++, p = p.parentElement) {
        var t = (p.innerText || '').trim();
        if (t && t.length < 30) l = t;
      }
    }
    return String(l).trim().replace(/\s+/g, ' ').slice(0, 40);
  }
  function hint(e) {
    if (e.id) return '#' + CSS.escape(e.id);
    if (e.getAttribute('name')) return e.tagName.toLowerCase() + '[name="' + e.getAttribute('name') + '"]';
    return '';
  }
  var root = dialog || document.querySelector('main,[role=main]') || document.body;
  var inputs = [], buttons = [], nav = [], seen = {};
  var SEL = 'input:not([type=hidden]),textarea,select,button,a[href],[role=button],[role=menuitem],[role=tab],[role=link],[role=combobox],[contenteditable=true]';
  var pool = (dialog || document).querySelectorAll(SEL);
  for (var i = 0; i < pool.length; i++) {
    var e = pool[i];
    if (!vis(e)) continue;
    var tag = e.tagName.toLowerCase();
    var type = e.type || '';
    var lb = label(e);
    var isInput = (tag === 'input' && ['button', 'submit', 'reset', 'checkbox', 'radio'].indexOf(type) < 0) || tag === 'textarea' || tag === 'select' || e.getAttribute('role') === 'combobox' || e.getAttribute('contenteditable') === 'true';
    if (isInput) {
      var extra = tag === 'select' ? ' 选项：' + Array.prototype.slice.call(e.options, 0, 8).map(function (o) { return o.text.trim(); }).join(' / ') : '';
      var val = e.value && type !== 'password' && tag !== 'select' ? ' 当前值：' + String(e.value).slice(0, 30) : '';
      var t = (tag + (type && tag === 'input' ? '[' + type + ']' : '') + ' ' + hint(e) + ' 「' + (lb || '（无标签）') + '」' + val + extra).replace(/\s+/g, ' ');
      if (!seen[t]) { inputs.push(t); seen[t] = 1; }
    } else if (lb) {
      if (!dialog && isNav(e)) {
        if (nav.indexOf(lb) < 0) nav.push(lb);
      } else {
        var t2 = '「' + lb + '」' + (hint(e) ? ' ' + hint(e) : '');
        if (!seen[t2]) { buttons.push(t2); seen[t2] = 1; }
      }
    }
  }
  var text = root.innerText || '';
  if (!dialog) {
    var navSet = {};
    nav.forEach(function (n) { navSet[n] = 1; });
    text = text.split('\n').filter(function (l) { return l.trim() && !navSet[l.trim()]; }).join('\n');
  }
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return {
    title: document.title,
    url: location.href,
    dialog: dialog ? dialog.innerText.trim().slice(0, 1500) : null,
    text: text.slice(0, textLimit) + (text.length > textLimit ? '\n…（还有 ' + (text.length - textLimit) + ' 个字，需要时用 read 读取）' : ''),
    inputs: inputs.slice(0, 40),
    buttons: buttons.slice(0, 60),
    nav: nav.slice(0, 40)
  };
})`;

async function snapshot(page: any, textLimit = 2500): Promise<Snap> {
  const r = await page.evaluate(`${SNAP_JS}(${JSON.stringify(DIALOG_SEL)}, ${textLimit})`).catch((e: Error) => {
    console.error('[web] 读取页面概况失败：', e.message.split('\n')[0]);
    return null;
  });
  return r ?? { title: await page.title().catch(() => ''), url: page.url(), dialog: null, text: '', inputs: [], buttons: [], nav: [] };
}

function formatSnap(sn: Snap, withText = true) {
  return [
    `当前页面：${sn.title}（${sn.url}）`,
    sn.dialog ? `【页面上开着一个弹窗，接下来的填写和点击会优先在弹窗里找】\n${sn.dialog}` : withText && sn.text ? `页面内容：\n${sn.text}` : '',
    sn.inputs.length ? `可填写：\n${sn.inputs.map((x) => `- ${x}`).join('\n')}` : '',
    sn.buttons.length ? `可点击：${sn.buttons.join('  ')}` : '',
    sn.nav.length ? `导航菜单：${sn.nav.join('、')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function runWeb(c: Integration<WebCfg>, rawSteps: unknown, ctx: WebRunCtx): Promise<string> {
  const { steps, errors } = normalizeSteps(rawSteps);
  if (errors.length) return `步骤格式有问题，没有执行：\n${errors.join('\n')}\n\n${STEP_GUIDE}`;
  if (c.config.via_node) return runWebOnNode(c, steps, ctx);
  const s = getSecrets(c.id);
  const secretOnly = { password: s.password ?? '' }; // 只隐藏密码，账号不算机密
  const fillVars = (x: string) => x.replace(/\{\{(\w+)\}\}/g, (_, k) => s[k] ?? '');
  const start = new URL(c.config.start_url);
  const allowed = new Set([start.hostname, ...(c.config.allowed_hosts ?? [])]);
  const checkUrl = (u: string) => {
    const url = new URL(u, start);
    if (!['http:', 'https:'].includes(url.protocol) || ![...allowed].some((h) => url.hostname === h || url.hostname.endsWith('.' + h))) throw new Error(`只能打开这个系统的网址（${[...allowed].join('、')}）`);
    return url.toString();
  };
  const key = `${ctx.sessionId ?? `once-${Date.now()}`}:${c.id}`;
  const { page, fresh, l } = await getPage(c, key);
  const out: string[] = [];
  try {
    // 第一次打开这个系统：进首页；之后接着上一次的页面继续
    if (fresh && steps[0]?.do !== 'goto') await openUrl(page, c.config.start_url);
    else if (!fresh) out.push('（接着上一次的页面继续）');
    const loginNeeded = async () => (await page.locator('input[type=password]').filter({ visible: true }).count()) > 0;
    const selfLogin = steps.some((x) => x.do === 'login' || /\{\{password\}\}/.test(x.value ?? ''));
    if (!selfLogin && s.username && s.password && (await loginNeeded())) out.push(`【自动登录】${await autoLogin(page, s)}`);

    for (const [i, st] of steps.entries()) {
      try {
        switch (st.do) {
          case 'login':
            out.push(`【第 ${i + 1} 步】${await autoLogin(page, s)}`);
            break;
          case 'goto':
            await openUrl(page, checkUrl(st.url!));
            if (!selfLogin && s.username && s.password && (await loginNeeded())) out.push(`【自动登录】${await autoLogin(page, s)}`);
            break;
          case 'fill': {
            const el = await smartLocate(page, st, 'input');
            await el.fill(fillVars(st.value ?? '')).catch(async () => {
              // 有些自定义输入框不支持 fill：点一下再逐字输入
              await el.click();
              await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
              await page.keyboard.type(fillVars(st.value ?? ''), { delay: 10 });
            });
            break;
          }
          case 'click': {
            const el = await smartLocate(page, st, 'clickable');
            await el.scrollIntoViewIfNeeded().catch(() => {});
            await el.click({ timeout: 15_000 }).catch(() => el.click({ force: true }));
            await settleAfterAction(page, 8000);
            break;
          }
          case 'select': {
            const el = await smartLocate(page, st, 'input');
            const tag = String(await el.evaluate('e => e.tagName.toLowerCase()').catch(() => ''));
            if (tag === 'select') await el.selectOption({ label: st.option }).catch(() => el.selectOption(st.option));
            else {
              // 组件库的下拉框：点开，再点选项
              await el.click();
              await page.waitForTimeout(300);
              await (await smartLocate(page, { do: 'click', text: st.option }, 'clickable')).click();
            }
            await settle(page, 2000);
            break;
          }
          case 'check':
            await (await smartLocate(page, st, 'any')).check({ force: true });
            break;
          case 'upload': {
            const buf = await ctx.readFile(st.file!);
            if (!buf) throw new Error(`工作区里没有文件 ${st.file}`);
            const el = st.selector || st.label || st.target ? await smartLocate(page, st, 'input') : page.locator('input[type=file]').first();
            await el.setInputFiles({ name: path.basename(st.file!), mimeType: 'application/octet-stream', buffer: buf });
            await settle(page, 3000);
            break;
          }
          case 'press':
            if (st.selector || st.label || st.target) await (await smartLocate(page, st, 'input')).press(st.key ?? 'Enter');
            else await page.keyboard.press(st.key ?? 'Enter');
            await settleAfterAction(page, 8000);
            break;
          case 'wait':
            if (st.selector) await page.locator(st.selector).first().waitFor({ timeout: Math.min(st.ms ?? 30_000, 60_000) });
            else if (st.text || st.target) await page.getByText(st.text ?? st.target!).first().waitFor({ timeout: Math.min(st.ms ?? 30_000, 60_000) });
            else await page.waitForTimeout(Math.min(st.ms ?? 1000, 30_000));
            break;
          case 'read': {
            if (st.selector || st.target) out.push(`【第 ${i + 1} 步读取】\n${(await (await smartLocate(page, st, 'any')).innerText()).slice(0, 8000)}`);
            else {
              const sn = await snapshot(page, 8000);
              out.push(`【第 ${i + 1} 步读取】\n${sn.dialog ? `弹窗内容：\n${sn.dialog}\n\n` : ''}${sn.text}`);
            }
            break;
          }
          case 'table': {
            const rows: string[][] = await page.$$eval(`${st.selector ?? 'table'} tr`, (trs: any[]) =>
              trs
                .filter((tr) => tr.offsetParent !== null)
                .slice(0, 200)
                .map((tr) => [...tr.querySelectorAll('th,td')].map((td: any) => td.innerText.trim().replace(/\s+/g, ' '))),
            );
            out.push(`【第 ${i + 1} 步表格，共 ${rows.length} 行】\n${rows.map((r) => r.join(' | ')).join('\n').slice(0, 10000) || '（页面上没有找到表格，可以改用 read）'}`);
            break;
          }
          case 'screenshot': {
            let name = st.name ?? `screenshots/${c.name}-${Date.now()}.png`;
            if (!/\.(png|jpe?g)$/i.test(name)) name += '.png';
            await ctx.writeFile(name, await page.screenshot({ fullPage: true }));
            out.push(`【第 ${i + 1} 步】截图已保存到 ${name}`);
            break;
          }
          case 'download': {
            const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), (await smartLocate(page, st, 'clickable')).click()]);
            await ctx.writeFile(st.save_as!, fs.readFileSync(await dl.path()));
            out.push(`【第 ${i + 1} 步】已下载 ${dl.suggestedFilename()}，保存为 ${st.save_as}`);
            break;
          }
        }
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0].replace(/\x1b\[[0-9;]*m/g, '');
        out.push(`第 ${i + 1} 步（${describeSteps([st]).replace(/^1\. /, '')}）失败：${msg}`);
        if (i > 0) out.push(`前 ${i} 步已经完成。页面保持打开，修正后从第 ${i + 1} 步继续即可，不需要重新登录或从头导航。`);
        out.push(formatSnap(await snapshot(page)));
        throw Object.assign(new Error('step'), { report: out.join('\n\n') });
      }
    }
    await saveState(l);
    out.push(`已完成 ${steps.length} 步。`);
    const read = steps.some((x) => x.do === 'read' || x.do === 'table');
    out.push(formatSnap(await snapshot(page), !read));
    out.push('页面保持打开：同一个任务里下一次调用会接着这个页面继续。');
    return redact(out.join('\n\n'), secretOnly);
  } catch (e: any) {
    await saveState(l);
    if (e.report) return redact(e.report, secretOnly);
    // 浏览器本身出问题时丢掉这个页面，下次重新打开
    if (page.isClosed() || /Target closed|crashed|has been closed/i.test(String(e.message))) await closeWebSession(key);
    throw new Error(String(e.message).split('\n')[0].replace(/\x1b\[[0-9;]*m/g, ''));
  } finally {
    if (key.startsWith('once-')) await closeWebSession(key);
    else scheduleClose(key, l);
  }
}
