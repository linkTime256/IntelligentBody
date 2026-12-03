// 客户电脑本机浏览器 DOM 通道（CDP）：把 conn.web 的步骤翻译成节点 browser 作业，
// 在客户电脑的专用 Edge / Chrome 里按 DOM 精准填写和点击，复用客户已登录会话。
import path from 'node:path';
import type { Integration } from '../store/integrations.ts';
import { getSecrets } from '../store/integrations.ts';
import { redact } from '../store/vault.ts';
import { runJob } from '../nodes/hub.ts';
import type { WebCfg, WebRunCtx, WebStep } from './browser.ts';

export type NodeBrowserStep =
  | { op: 'navigate'; url: string }
  | { op: 'eval'; expr: string; settle?: boolean; stepIndex?: number; label?: string }
  | { op: 'key'; key: string; settle?: boolean; stepIndex?: number; label?: string }
  | { op: 'screenshot'; name: string; stepIndex?: number }
  | { op: 'upload'; selector: string; filename: string; data: string; stepIndex?: number; label?: string };

// 注入到目标网页的纯 JS 工具库（无外部依赖，兼容 React / Vue / Element / AntD）
export const PAGE_LIB = String.raw`(function () {
  if (window.__zq && window.__zq.v === 1) return;
  var DIALOG_SEL = '[role=dialog],[role=alertdialog],dialog[open],.modal.show,.modal.in,.el-dialog,.el-drawer,.el-message-box,.ant-modal,.ant-drawer-content,.arco-modal,.layui-layer,.van-dialog';

  function vis(e) {
    if (!e || !e.getBoundingClientRect) return false;
    var b = e.getBoundingClientRect();
    var st = getComputedStyle(e);
    return b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  }
  function openDialog() {
    var ds = Array.prototype.filter.call(document.querySelectorAll(DIALOG_SEL), vis);
    return ds.length ? ds[ds.length - 1] : null;
  }
  function norm(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }
  function getLabel(e) {
    var l = (e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.innerText || e.value || e.getAttribute('name') || '';
    if (!l && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')) {
      var p = e.parentElement;
      for (var k = 0; k < 3 && p && !l; k++, p = p.parentElement) {
        var t = norm(p.innerText);
        if (t && t.length < 30) l = t;
      }
    }
    return norm(l).slice(0, 50);
  }
  function setNativeValue(el, val) {
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function locate(st, kind) {
    var dlg = openDialog();
    var roots = dlg ? [dlg, document] : [document];
    var name = norm(st.label || st.placeholder || st.text || st.target || '');
    for (var ri = 0; ri < roots.length; ri++) {
      var root = roots[ri];
      if (st.selector) {
        var list = root.querySelectorAll(st.selector);
        for (var i = 0; i < list.length; i++) if (vis(list[i])) return list[i];
        if (list.length) return list[0];
        continue;
      }
      if (!name) continue;
      var sel = kind === 'input'
        ? 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]),textarea,select,[role=combobox],[contenteditable=true]'
        : kind === 'clickable'
          ? 'button,a,[role=button],[role=menuitem],[role=tab],[role=link],input[type=submit],input[type=button],label,span,div'
          : 'input,textarea,select,button,a,[role=button],[role=combobox],[contenteditable=true]';
      var pool = Array.prototype.filter.call(root.querySelectorAll(sel), vis);
      // 1. 精确匹配标签 / placeholder / aria-label / text / name / id
      for (var a = 0; a < pool.length; a++) {
        var el = pool[a];
        var cand = [getLabel(el), norm(el.getAttribute('placeholder')), norm(el.getAttribute('aria-label')), norm(el.getAttribute('name')), norm(el.id), norm(el.innerText)];
        if (cand.indexOf(name) >= 0) return el;
      }
      // 2. 包含匹配（优先较短的文本，避免命中外层大 div）
      var hits = [];
      for (var b = 0; b < pool.length; b++) {
        var el2 = pool[b];
        var lb = getLabel(el2);
        var txt = norm(el2.innerText);
        if ((lb && lb.indexOf(name) >= 0) || (txt && txt.length <= 60 && txt.indexOf(name) >= 0)) {
          hits.push({ el: el2, len: (txt || lb).length });
        }
      }
      if (hits.length) {
        hits.sort(function (x, y) { return x.len - y.len; });
        return hits[0].el;
      }
      // 3. 表单标签相邻的输入框（如 <td>客户名称：</td><td><input></td>）
      if (kind === 'input') {
        var all = root.querySelectorAll('label,th,td,span,div,p');
        for (var c = 0; c < all.length; c++) {
          var t = norm(all[c].innerText).replace(/[：:*\s]+$/g, '').replace(/^\*/, '');
          if (t === name) {
            var next = all[c].nextElementSibling;
            var inp = (next && next.querySelector && next.querySelector('input:not([type=hidden]),textarea,select')) || (all[c].parentElement && all[c].parentElement.querySelector('input:not([type=hidden]),textarea,select'));
            if (inp && vis(inp)) return inp;
          }
        }
      }
    }
    throw new Error('页面上没有找到「' + (st.selector || name) + '」');
  }

  function snapshot(textLimit) {
    textLimit = textLimit || 2500;
    var dialog = openDialog();
    function isNav(e) {
      return !!(e.closest && e.closest('nav,aside,header,[role=navigation],[class*=sidebar],[class*=side-bar],[class*=sider],[class*=nav-menu],[class*=el-menu],[class*=ant-menu]'));
    }
    function hint(e) {
      if (e.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(e.id) : e.id);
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
      var lb = getLabel(e);
      var isInput = (tag === 'input' && ['button', 'submit', 'reset', 'checkbox', 'radio'].indexOf(type) < 0) || tag === 'textarea' || tag === 'select' || e.getAttribute('role') === 'combobox' || e.getAttribute('contenteditable') === 'true';
      if (isInput) {
        var extra = tag === 'select' ? ' 选项：' + Array.prototype.slice.call(e.options, 0, 8).map(function (o) { return norm(o.text); }).join(' / ') : '';
        var val = e.value && type !== 'password' && tag !== 'select' ? ' 当前值：' + String(e.value).slice(0, 30) : '';
        var t = (tag + (type && tag === 'input' ? '[' + type + ']' : '') + ' ' + hint(e) + ' 「' + (lb || '（无标签）') + '」' + val + extra).replace(/\s+/g, ' ');
        if (!seen[t]) { inputs.push(t); seen[t] = 1; }
      } else if (lb) {
        if (!dialog && isNav(e)) { if (nav.indexOf(lb) < 0) nav.push(lb); }
        else { var t2 = '「' + lb + '」' + (hint(e) ? ' ' + hint(e) : ''); if (!seen[t2]) { buttons.push(t2); seen[t2] = 1; } }
      }
    }
    var text = (root && root.innerText) || '';
    if (!dialog) {
      var navSet = {}; nav.forEach(function (n) { navSet[n] = 1; });
      text = text.split('\n').filter(function (l) { return l.trim() && !navSet[l.trim()]; }).join('\n');
    }
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    return {
      title: document.title,
      url: location.href,
      dialog: dialog ? norm(dialog.innerText).slice(0, 1500) : null,
      text: text.slice(0, textLimit) + (text.length > textLimit ? '\n…（还有 ' + (text.length - textLimit) + ' 个字，需要时用 read 读取）' : ''),
      inputs: inputs.slice(0, 40),
      buttons: buttons.slice(0, 60),
      nav: nav.slice(0, 40)
    };
  }

  window.__zq = {
    v: 1,
    fill: function (st) {
      var el = locate(st, 'input');
      el.focus();
      if (el.getAttribute('contenteditable') === 'true') {
        el.innerText = String(st.value || '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        setNativeValue(el, String(st.value || ''));
      }
      return '已填写';
    },
    click: function (st) {
      var el = locate(st, 'clickable');
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      el.click();
      return '已点击';
    },
    select: function (st) {
      var el = locate(st, 'input');
      var opt = norm(st.option || '');
      if (el.tagName === 'SELECT') {
        for (var i = 0; i < el.options.length; i++) {
          if (norm(el.options[i].text) === opt || el.options[i].value === opt || norm(el.options[i].text).indexOf(opt) >= 0) {
            setNativeValue(el, el.options[i].value);
            return '已选择 ' + norm(el.options[i].text);
          }
        }
        throw new Error('下拉框里没有选项「' + opt + '」');
      }
      el.click();
      return '已展开下拉框，请再点击选项「' + opt + '」';
    },
    check: function (st) {
      var el = locate(st, 'any');
      if (!el.checked) el.click();
      return '已勾选';
    },
    read: function (st) {
      if (st.selector || st.target) return norm(locate(st, 'any').innerText).slice(0, 8000);
      var sn = snapshot(8000);
      return (sn.dialog ? '弹窗内容：\n' + sn.dialog + '\n\n' : '') + sn.text;
    },
    table: function (st) {
      var trs = document.querySelectorAll((st.selector || 'table') + ' tr');
      var rows = [];
      for (var i = 0; i < trs.length && rows.length < 200; i++) {
        if (trs[i].offsetParent === null) continue;
        var cells = Array.prototype.map.call(trs[i].querySelectorAll('th,td'), function (td) { return norm(td.innerText); });
        if (cells.length) rows.push(cells.join(' | '));
      }
      return rows.length ? '共 ' + rows.length + ' 行：\n' + rows.join('\n').slice(0, 10000) : '（页面上没有找到表格，可以改用 read）';
    },
    login: function (u, p) {
      var pws = Array.prototype.filter.call(document.querySelectorAll('input[type=password]'), vis);
      if (!pws.length) return '页面上没有密码框，已经是登录状态';
      if (!u || !p) throw new Error('这个系统还没有保存登录账号和密码（在「连接 → 业务系统」里修改，或先在弹出的浏览器窗口里手动登录）');
      var users = Array.prototype.filter.call(document.querySelectorAll('input:not([type=password]):not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])'), vis);
      if (users.length) setNativeValue(users[0], u);
      setNativeValue(pws[0], p);
      var btn = document.querySelector('button[type=submit],input[type=submit]');
      if (btn && vis(btn)) btn.click();
      return '已提交登录';
    },
    waitText: function (txt, ms) {
      return new Promise(function (res, rej) {
        var end = Date.now() + (ms || 15000);
        (function poll() {
          if ((document.body && document.body.innerText || '').indexOf(txt) >= 0) return res('已出现');
          if (Date.now() > end) return rej(new Error('等待「' + txt + '」超时'));
          setTimeout(poll, 250);
        })();
      });
    },
    domQuiet: function (maxMs) {
      return new Promise(function (res) {
        var start = Date.now(), last = start, changed = false;
        var ob = new MutationObserver(function () { last = Date.now(); changed = true; });
        ob.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        var t = setInterval(function () {
          var now = Date.now();
          if ((changed && now - last > 500) || (!changed && now - start > 2000) || now - start > (maxMs || 6000)) {
            clearInterval(t); ob.disconnect(); res(changed);
          }
        }, 100);
      });
    },
    snapshot: snapshot
  };
})();`;

export async function translateSteps(
  steps: WebStep[],
  secrets: Record<string, string>,
  checkUrl: (u: string) => string,
  readFile: (p: string) => Promise<Buffer | null>,
  connectorName: string,
): Promise<NodeBrowserStep[]> {
  const fillVars = (x: string) => x.replace(/\{\{(\w+)\}\}/g, (_, k) => secrets[k] ?? '');
  const out: NodeBrowserStep[] = [];
  for (const [i, st] of steps.entries()) {
    switch (st.do) {
      case 'login':
        out.push({ op: 'eval', expr: `__zq.login(${JSON.stringify(secrets.username ?? '')}, ${JSON.stringify(secrets.password ?? '')})`, settle: true, stepIndex: i, label: '登录' });
        break;
      case 'goto':
        out.push({ op: 'navigate', url: checkUrl(st.url!) });
        break;
      case 'fill':
        out.push({ op: 'eval', expr: `__zq.fill(${JSON.stringify({ ...st, value: fillVars(st.value ?? '') })})`, stepIndex: i, label: '填写' });
        break;
      case 'click':
        out.push({ op: 'eval', expr: `__zq.click(${JSON.stringify(st)})`, settle: true, stepIndex: i, label: '点击' });
        break;
      case 'select':
        out.push({ op: 'eval', expr: `__zq.select(${JSON.stringify(st)})`, settle: true, stepIndex: i, label: '选择' });
        break;
      case 'check':
        out.push({ op: 'eval', expr: `__zq.check(${JSON.stringify(st)})`, stepIndex: i, label: '勾选' });
        break;
      case 'press':
        out.push({ op: 'key', key: st.key ?? 'Enter', settle: true, stepIndex: i, label: '按键' });
        break;
      case 'wait':
        if (st.text || st.target) {
          out.push({ op: 'eval', expr: `__zq.waitText(${JSON.stringify(st.text ?? st.target)}, ${Math.min(st.ms ?? 15_000, 30_000)})`, stepIndex: i, label: '等待' });
        } else {
          out.push({ op: 'eval', expr: `new Promise(r => setTimeout(() => r('已等待'), ${Math.min(st.ms ?? 1000, 15_000)}))`, stepIndex: i, label: '等待' });
        }
        break;
      case 'read':
        out.push({ op: 'eval', expr: `__zq.read(${JSON.stringify(st)})`, stepIndex: i, label: '读取' });
        break;
      case 'table':
        out.push({ op: 'eval', expr: `__zq.table(${JSON.stringify(st)})`, stepIndex: i, label: '表格' });
        break;
      case 'screenshot': {
        let name = st.name ?? `screenshots/${connectorName}-${Date.now()}.png`;
        if (!/\.(png|jpe?g)$/i.test(name)) name += '.png';
        out.push({ op: 'screenshot', name, stepIndex: i });
        break;
      }
      case 'upload': {
        const buf = await readFile(st.file!);
        if (!buf) throw new Error(`工作区里没有文件 ${st.file}`);
        out.push({ op: 'upload', selector: st.selector || 'input[type=file]', filename: path.basename(st.file!), data: buf.toString('base64'), stepIndex: i, label: '上传' });
        break;
      }
      case 'download':
        throw new Error('客户电脑浏览器通道暂不支持 download（下载文件），请把该网页系统改为在平台服务器运行，或手动导出后再用 desktop_fetch_file 取回');
    }
  }
  return out;
}

function formatSnap(sn: any, withText = true) {
  if (!sn) return '';
  return [
    `当前页面：${sn.title || '（无标题）'}（${sn.url || ''}）`,
    sn.dialog ? `【页面上开着一个弹窗，接下来的填写和点击会优先在弹窗里找】\n${sn.dialog}` : withText && sn.text ? `页面内容：\n${sn.text}` : '',
    sn.inputs?.length ? `可填写：\n${sn.inputs.map((x: string) => `- ${x}`).join('\n')}` : '',
    sn.buttons?.length ? `可点击：${sn.buttons.join('  ')}` : '',
    sn.nav?.length ? `导航菜单：${sn.nav.join('、')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function runWebOnNode(c: Integration<WebCfg>, steps: WebStep[], ctx: WebRunCtx): Promise<string> {
  const nodeId = c.config.via_node!;
  const s = getSecrets(c.id);
  const secretOnly = { password: s.password ?? '' };
  const start = new URL(c.config.start_url);
  const allowed = [start.hostname, ...(c.config.allowed_hosts ?? [])];
  const checkUrl = (u: string) => {
    const url = new URL(u, start);
    if (!['http:', 'https:'].includes(url.protocol) || !allowed.some((h) => url.hostname === h || url.hostname.endsWith('.' + h))) {
      throw new Error(`只能打开这个系统的网址（${allowed.join('、')}）`);
    }
    return url.toString();
  };

  const nodeSteps = await translateSteps(steps, s, checkUrl, ctx.readFile, c.name);
  const r: any = await runJob(
    nodeId,
    'browser',
    { start_url: c.config.start_url, allowed_hosts: allowed, lib: PAGE_LIB, steps: nodeSteps },
    120_000,
  );

  const out: string[] = [];
  for (const item of r.results ?? []) {
    if (item.screenshot && item.name) {
      await ctx.writeFile(item.name, Buffer.from(item.screenshot, 'base64'));
      out.push(`【第 ${(item.stepIndex ?? 0) + 1} 步】截图已保存到 ${item.name}`);
    } else if (item.error) {
      out.push(`第 ${(item.stepIndex ?? 0) + 1} 步（${item.label || '操作'}）失败：${item.error}`);
    } else if (item.label === '读取' || item.label === '表格') {
      out.push(`【第 ${(item.stepIndex ?? 0) + 1} 步${item.label}】\n${item.value ?? ''}`);
    } else if (item.label === '登录' && item.value) {
      out.push(`【第 ${(item.stepIndex ?? 0) + 1} 步】${item.value}`);
    }
  }
  if (!r.failed) out.push(`已完成 ${steps.length} 步（经电脑浏览器 DOM 通道）。`);
  const read = steps.some((x) => x.do === 'read' || x.do === 'table');
  if (r.snapshot) out.push(formatSnap(r.snapshot, !read));
  return redact(out.join('\n\n'), secretOnly);
}
