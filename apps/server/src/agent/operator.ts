// 电脑操作员：像人一样用电脑。看一眼屏幕 → 做一个动作 → 再看一眼，直到目标完成。
// 不针对任何具体软件；能识别的控件在截图上标编号，自己画界面的软件按坐标点。
// 做了收不回的动作（发送、提交、删除、付款）之前会停下来，等用户确认后再继续。
import crypto from 'node:crypto';
import { config } from '../config.ts';
import { sandbox } from '../sandbox/index.ts';
import * as repo from '../store/repo.ts';
import { runJob } from '../nodes/hub.ts';
import { askText, lookAtImage, visionModelName } from './models.ts';
import { recordUsage } from '../store/usage.ts';

export type Mark = { id: number; name: string; type: string; left: number; top: number; width: number; height: number };
export type TextBox = { text: string; left: number; top: number; width: number; height: number };
export type Observation = {
  data: string;
  texts?: TextBox[];
  sig?: string;
  idle_ms?: number;
  user_active?: boolean;
  locked?: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  blank?: boolean;
  marks?: Mark[];
  windows?: string[];
  foreground?: string;
};
export type Action =
  | { type: 'click'; mark?: number; x?: number; y?: number; double?: boolean; button?: 'left' | 'right' }
  | { type: 'type'; text: string }
  | { type: 'key'; keys: string }
  | { type: 'scroll'; direction: 'up' | 'down'; amount?: number; mark?: number; x?: number; y?: number }
  | { type: 'focus_window'; title: string }
  | { type: 'launch'; app: string }
  | { type: 'wait'; ms?: number }
  | { type: 'done'; summary: string }
  | { type: 'fail'; reason: string }
  | { type: 'ask_user'; question: string };
export type Decision = { thought: string; action: Action; actions?: Action[]; irreversible?: boolean; expect?: string; need_image?: boolean };

export type TraceEntry = {
  act: 'focus' | 'click' | 'type' | 'key' | 'wait' | 'launch';
  window?: string;
  text?: string;
  keys?: string;
  ms?: number;
  loc?: { uia?: { name: string; type?: string }; ocr?: string; rel?: [number, number] };
  irreversible?: boolean;
  desc: string;
};
export type OpTrace = { id: string; sessionId: string; nodeId: string; goal: string; targetWindow?: string; doneWhen?: string; steps: TraceEntry[]; createdAt: number };

type Step = { n: number; thought: string; action: string; result: string };
type Op = {
  id: string;
  sessionId: string;
  nodeId: string;
  goal: string;
  targetWindow?: string;
  doneWhen?: string;
  lastActEnd: number; // 我们最后一次动手结束的时间（判断"人在用电脑"用）
  lastSig?: string;
  lastActType?: string;
  noChange: number;
  doneRejected: number;
  recentKeys: string[];
  trace: TraceEntry[];
  history: Step[];
  shots: number;
  pending?: { decision: Decision; obs: Observation; image: string; desc: string; app?: string };
  updated: number;
};

export type OpCtx = { sessionId: string; runId?: string; signal?: AbortSignal; progress?: (text: string, image?: string) => void };

const ops = new Map<string, Op>();
const runVisionSteps = new Map<string, number>();
const MAX_STEPS_PER_CALL = 15;
const MAX_BATCH_ACTIONS = 4;
const MAX_HISTORY_IN_PROMPT = 14;

function persistOp(op: Op) {
  const safe: Op = {
    ...op,
    pending: op.pending
      ? {
          ...op.pending,
          obs: { ...op.pending.obs, data: '' }, // 不把 base64 截图大字符串塞进 SQLite
        }
      : undefined,
  };
  repo.saveOperatorOp(op.id, 'operator', op.sessionId, safe, op.updated);
}

export function getOp(id: string): Op | undefined {
  let op = ops.get(id);
  if (!op) {
    op = repo.loadOperatorOp<Op>(id, 'operator');
    if (op) {
      if (!Array.isArray(op.recentKeys)) op.recentKeys = [];
      if (!Array.isArray(op.trace)) op.trace = [];
      ops.set(id, op);
    }
  }
  return op;
}

export function actionKey(a: Action): string {
  switch (a.type) {
    case 'click':
      return a.mark ? `click:m:${a.mark}` : `click:xy:${Math.round((a.x ?? 0) / 10) * 10},${Math.round((a.y ?? 0) / 10) * 10}`;
    case 'focus_window':
      return `focus:${a.title}`;
    case 'launch':
      return `launch:${a.app}`;
    case 'key':
      return `key:${a.keys.toLowerCase()}`;
    case 'type':
      return `type:${a.text.slice(0, 30)}`;
    case 'scroll':
      return `scroll:${a.direction}:${a.mark ?? ''}`;
    default:
      return a.type;
  }
}

export function resetRunVisionSteps(runId: string) {
  runVisionSteps.delete(runId);
}

function gc() {
  const cutoff = Date.now() - 2 * 3600_000;
  for (const [k, v] of ops) if (v.updated < cutoff) ops.delete(k);
  repo.pruneOperatorOps(cutoff);
}

// 模型的想法里常带"3 号""[12]"这类内部编号，给人看之前去掉
export function plain(t: string): string {
  return t
    .replace(/第?\s*\d+\s*号(元素)?/g, '')
    .replace(/[\[［]\d+[\]］]/g, '')
    .replace(/\(?\s*mark\s*[:=]?\s*\d+\s*\)?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ---------- 描述动作（给用户和模型看） ----------
export function describe(a: Action, obs?: Observation): string {
  const mark = (id?: number) => {
    const m = id ? obs?.marks?.find((x) => x.id === id) : undefined;
    // 给人看的说法：用按钮上的字，不说"几号"
    return m ? (m.name ? `「${m.name}」` : `一个${m.type === 'Edit' ? '输入框' : m.type === 'Button' ? '按钮' : '位置'}`) : id ? '截图上标出的位置' : '';
  };
  switch (a.type) {
    case 'click':
      return `${a.double ? '双击' : a.button === 'right' ? '右键点' : '点'}${a.mark ? mark(a.mark) : '截图上的一个位置'}`;
    case 'type':
      return `输入「${a.text}」`;
    case 'key':
      return `按键 ${a.keys}`;
    case 'scroll':
      return `向${a.direction === 'up' ? '上' : '下'}滚动${a.mark ? ` ${mark(a.mark)}` : ''}`;
    case 'focus_window':
      return `切换到窗口「${a.title}」`;
    case 'launch':
      return `打开程序「${a.app}」`;
    case 'wait':
      return `等待 ${a.ms ?? 1000} 毫秒`;
    case 'done':
      return `完成：${a.summary}`;
    case 'fail':
      return `放弃：${a.reason}`;
    case 'ask_user':
      return `问用户：${a.question}`;
  }
}

// ---------- 按键写法转换："ctrl+f" → "^f"，"enter" → "{ENTER}" ----------
const KEYNAMES: Record<string, string> = {
  enter: '{ENTER}', return: '{ENTER}', esc: '{ESC}', escape: '{ESC}', tab: '{TAB}', backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}', end: '{END}', pageup: '{PGUP}', pgup: '{PGUP}', pagedown: '{PGDN}', pgdn: '{PGDN}',
  space: ' ', insert: '{INSERT}',
};
export function toSendKeys(keys: string): string {
  return keys
    .split(/\s+/)
    .filter(Boolean)
    .map((combo) => {
      const parts = combo.toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
      let mods = '';
      let key = '';
      for (const p of parts) {
        if (p === 'ctrl' || p === 'control') mods += '^';
        else if (p === 'alt') mods += '%';
        else if (p === 'shift') mods += '+';
        else if (/^f([1-9]|1[0-2])$/.test(p)) key = `{${p.toUpperCase()}}`;
        else if (KEYNAMES[p]) key = KEYNAMES[p];
        else if (p.length === 1) key = /[+^%~(){}[\]]/.test(p) ? `{${p}}` : p;
        else throw new Error(`不认识的按键「${p}」`);
      }
      if (!key) throw new Error(`按键「${combo}」里没有具体的键`);
      return mods + key;
    })
    .join('');
}

// ---------- 把动作翻译成节点上的界面操作 ----------
export function toUiSteps(a: Action, obs: Observation): any[] {
  const point = (mark?: number, x?: number, y?: number) => {
    if (mark) {
      const m = obs.marks?.find((k) => k.id === mark);
      if (!m) throw new Error(`截图上没有 ${mark} 号元素`);
      return { x: Math.round(m.left + m.width / 2), y: Math.round(m.top + m.height / 2) };
    }
    if (x === undefined || y === undefined) throw new Error('需要编号（mark）或坐标（x、y）');
    // 0~1000 的相对坐标 → 屏幕上的绝对像素
    return { x: Math.round(obs.left + (Number(x) / 1000) * obs.width), y: Math.round(obs.top + (Number(y) / 1000) * obs.height) };
  };
  switch (a.type) {
    case 'click': {
      const p = point(a.mark, a.x, a.y);
      return [{ do: 'click_at', x: p.x, y: p.y, double: !!a.double, button: a.button === 'right' ? 'right' : 'left' }];
    }
    case 'type':
      return [{ do: 'type_text', text: String(a.text ?? '') }];
    case 'key':
      return [{ do: 'keys', keys: toSendKeys(String(a.keys ?? '')) }];
    case 'scroll': {
      const p = a.mark || a.x !== undefined ? point(a.mark, a.x, a.y) : { x: Math.round(obs.left + obs.width / 2), y: Math.round(obs.top + obs.height / 2) };
      return [{ do: 'scroll', x: p.x, y: p.y, direction: a.direction === 'up' ? 'up' : 'down', amount: Math.min(Math.max(Number(a.amount ?? 3), 1), 15) }];
    }
    case 'focus_window':
      return [{ do: 'focus', window: String(a.title ?? '') }];
    case 'launch':
      return [{ do: 'launch', app: String(a.app ?? '') }];
    case 'wait':
      return [{ do: 'sleep', ms: Math.min(Math.max(Number(a.ms ?? 1000), 200), 10_000) }];
    default:
      return [];
  }
}

// ---------- 系统自己的核对 ----------
// 两次画面指纹（32x18 灰度）相差多少，0~1
export function sigDiff(a?: string, b?: string) {
  if (!a || !b || a.length !== b.length) return 1;
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(parseInt(a[i], 16) - parseInt(b[i], 16)) > 1) n++;
  return n / a.length;
}
const normText = (s: string) => s.replace(/[\s​，,。.！!？?：:；;、"'“”‘’()（）【】\[\]]/g, '').toLowerCase();
// 屏幕上认出来的字里有没有这段话（认字可能把一句话拆成几行，所以也拼起来找）
export function screenHasText(obs: Observation, want: string) {
  const w = normText(want);
  if (!w) return true;
  const lines = (obs.texts ?? []).map((t) => normText(t.text));
  if (lines.some((l) => l.includes(w))) return true;
  return lines.join('').includes(w);
}
// 窗口标题里代表程序的那一段（"无标题 - 记事本" → "记事本"），打字前用来确认前台没换
export function appOf(title?: string) {
  const parts = String(title ?? '').split(/\s+[-–—]\s+/).filter(Boolean);
  return (parts.at(-1) ?? '').trim().slice(0, 40);
}

// 文本模式提示词：把控件和 OCR 文字按相对坐标整理成清单，优先用便宜的纯文本模型决策，拿不准时输出 {"need_image":true}
export function buildTextPrompt(goal: string, obs: Observation, history: Step[], note?: string, doneWhen?: string) {
  const w = Math.max(1, obs.width || 1);
  const h = Math.max(1, obs.height || 1);
  const marks = (obs.marks ?? [])
    .map((m) => {
      const rx = Math.round(((m.left + m.width / 2 - obs.left) / w) * 1000);
      const ry = Math.round(((m.top + m.height / 2 - obs.top) / h) * 1000);
      return `[${m.id}] ${m.type}「${m.name || '（无名称）'}」@(${rx},${ry})`;
    })
    .join('\n');
  const hist = history.slice(-MAX_HISTORY_IN_PROMPT).map((x) => `${x.n}. ${x.thought ? `想法：${x.thought}；` : ''}动作：${x.action}；结果：${x.result}`).join('\n') || '（还没有做任何操作）';
  return `你是替用户操作 Windows 电脑的操作员。下面是通过系统控件树和文字识别提取出的当前界面元素清单（坐标为 0~1000 相对位置，未附图片以节省费用）。

目标：${goal}
${doneWhen ? `做完的标志：界面上能看到「${doneWhen}」\n` : ''}${note ? `用户补充：${note}\n` : ''}
规则：
1. 如果从下面的控件和文字清单能明确判断下一步，直接按编号（mark）或快捷键输出 JSON（禁止编造无编号的 x/y 坐标）。
2. 如果界面信息不全、需要看布局/图标才能判断，直接输出 {"need_image":true}，系统会把截图发给看图模型处理。
3. 发送、提交、保存、删除、付款等不可逆动作，irreversible 必须是 true。
4. 可以用 actions 数组一次返回最多 4 个连续确定性小动作（不可逆动作必须单独返回）。

当前前台窗口：${obs.foreground || '（未知）'}
打开的窗口：${(obs.windows ?? []).join('、') || '（未知）'}
界面元素清单（Text 是识别出的文字）：
${marks}

已经做过的步骤：
${hist}

只输出一个 JSON（不要加说明）：
单步：{"action": {...}, "irreversible": false, "expect": "预期变化", "thought": "一句话理由"}
多步：{"actions": [{...}], "irreversible": false, "expect": "预期变化", "thought": "一句话理由"}
需要看图：{"need_image": true}`;
}

// ---------- 让模型决定下一步 ----------
export function buildPrompt(goal: string, obs: Observation, history: Step[], note?: string, doneWhen?: string) {
  const marks = (obs.marks ?? []).map((m) => `[${m.id}] ${m.type}「${m.name || '（无名称）'}」`).join('\n') || '（这个窗口里系统既识别不出控件也认不出文字，需要按截图上的位置用坐标点击）';
  const hist = history.slice(-MAX_HISTORY_IN_PROMPT).map((h) => `${h.n}. ${h.thought ? `想法：${h.thought}；` : ''}动作：${h.action}；结果：${h.result}`).join('\n') || '（还没有做任何操作）';
  return `你是替用户操作 Windows 电脑的操作员，像人一样看屏幕、点鼠标、打字。下面是当前屏幕的截图（当前窗口所在的那块屏幕）。系统能识别的控件用红框标了编号，屏幕上认出来的文字用蓝框标了编号。

目标：${goal}
${doneWhen ? `做完的标志：屏幕上能看到「${doneWhen}」（系统会自己认字核对）\n` : ''}${note ? `用户补充：${note}\n` : ''}
必须遵守：
1. 先看屏幕上已经开着什么。软件已经打开、已经登录，就直接接着用。绝对不要重新启动已经在运行的软件、不要重新登录、不要关闭或结束任何程序、不要改系统设置。
2. 要用的软件不在这块屏幕上：它在"打开的窗口"列表里，就用 focus_window 切过去；列表里没有、确实没在运行，才用 launch。
3. 需要输入密码、扫码登录、出现验证码，或者你拿不准该怎么做，用 ask_user 停下来问用户。
4. 优先点编号（mark，红框或蓝框都可以）；只有要点的东西完全没有编号（比如没有字的小图标），才用 0~1000 的相对坐标（截图左上角 0,0，右下角 1000,1000）。
5. 优先用快捷键（例如搜索用 ctrl+f、全选用 ctrl+a、保存用 ctrl+s、确认用 enter）。如果有连续、确定的几个小动作（最多 4 步，例如先 focus_window 再按 ctrl+f 再输入文字再 wait），可以用 actions 数组一次性返回，减少重复截屏；但遇到需要确认的不可逆动作必须单独返回。
6. 打字之前，先确认光标已经在要输入的框里。打字用 type，按键用 key（例如 enter、ctrl+f、esc、ctrl+a）。
7. 发送消息、提交表单、保存修改、删除、付款、确认订单这类做了就收不回的动作，irreversible 必须是 true，系统会先请用户确认。
8. 对照上一步的"预期"看画面：没有按预期变化就换个办法；同一件事连续 3 次不成功，用 fail 说明卡在哪里。
9. 只有在屏幕上亲眼看到目标已经达成，才能用 done，summary 里写清看到的结果。

当前前台窗口：${obs.foreground || '（未知）'}
打开的窗口：${(obs.windows ?? []).join('、') || '（未知）'}
截图上的编号元素（Text 是认出来的文字）：
${marks}

已经做过的步骤：
${hist}

只输出一个 JSON，不要输出别的内容（不要加说明、不要加注释）。thought 用一句话，40 个字以内，里面不要用英文双引号：
单步：{"action": {...}, "irreversible": false, "expect": "做完后画面应该变成什么样", "thought": "看到了什么，为什么这么做"}
连续多步（最多4步，仅限确定性非不可逆动作）：{"actions": [{...}, {...}], "irreversible": false, "expect": "整组做完后画面应该变成什么样", "thought": "看到了什么，为什么这么做"}

action 只能是下面其中一种（每行一个例子）：
{"type":"click","mark":12}
{"type":"click","x":500,"y":300}
（坐标只在没有编号时才用。click 可以加 "double":true 表示双击，加 "button":"right" 表示右键）
{"type":"type","text":"要输入的文字"}
{"type":"key","keys":"ctrl+f"}
{"type":"scroll","direction":"down","amount":3,"mark":5}
{"type":"focus_window","title":"窗口标题里的字"}
{"type":"launch","app":"程序名"}
{"type":"wait","ms":1500}
{"type":"done","summary":"看到的结果"}
{"type":"fail","reason":"卡在哪里"}
{"type":"ask_user","question":"要问用户的问题"}`;
}

// 看图模型的回答经常"差一点"是 JSON：外面包了说明文字、用了全角空格、带注释或多余逗号、
// 字符串里混了没转义的引号。这里尽量把它救回来，救不回来再算失败。
function balancedObjects(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        out.push(text.slice(i, j + 1));
        i = j;
        break;
      }
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

function sanitize(s: string) {
  return s
    .replace(/[\u3000\u00a0]/g, ' ')
    .replace(/（[^）"]*）/g, '')
    .replace(/\/\/[^\n"]*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
}

function tryParse(s: string): any {
  for (const t of [s, sanitize(s)]) {
    try {
      return JSON.parse(t);
    } catch {
      /* 继续试 */
    }
  }
  return undefined;
}

export function parseDecision(text: string): Decision {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  let d: any;
  for (const c of [...fenced, ...balancedObjects(text)]) {
    const v = tryParse(c);
    if (v?.need_image === true) {
      return { thought: String(v.thought ?? ''), action: { type: 'wait', ms: 200 }, actions: [], need_image: true };
    }
    const list = Array.isArray(v?.actions) ? v.actions.filter((x: any) => x && typeof x === 'object' && x.type) : [];
    if (list.length) {
      d = { ...v, action: list[0], actions: list.slice(0, MAX_BATCH_ACTIONS) };
      break;
    }
    if (v?.action?.type) {
      d = { ...v, actions: [v.action] };
      break;
    }
  }
  // 整体解析不了（多半是 thought 里混了引号）：单独把 action 抠出来
  if (!d) {
    const at = text.search(/"action"\s*:\s*\{/);
    if (at >= 0) {
      const obj = balancedObjects(text.slice(text.indexOf('{', at)))[0];
      const action = obj ? tryParse(obj) : undefined;
      if (action?.type) {
        const thought = text.match(/"thought"\s*:\s*"([^\n]*?)"\s*,\s*"/)?.[1] ?? '';
        d = { thought, action, actions: [action], irreversible: /"irreversible"\s*:\s*true/.test(text), expect: text.match(/"expect"\s*:\s*"([^"\n]*)"/)?.[1] };
      }
    }
  }
  if (!d) throw new Error(`看图模型没有按格式回答：${text.slice(0, 600)}`);
  return {
    thought: String(d.thought ?? ''),
    action: d.action,
    actions: Array.isArray(d.actions) && d.actions.length ? d.actions : [d.action],
    irreversible: !!d.irreversible,
    expect: d.expect ? String(d.expect) : undefined,
  };
}

// 模型有时会把"发送 / 提交"这类动作标成可撤回，按元素名称再兜一层底
const IRREVERSIBLE_WORDS = /发送|提交|确认支付|付款|支付|删除|移除|确定删除|下单|购买|保存|发布|转账|send|submit|delete|remove|pay|purchase|publish|confirm/i;
export function looksIrreversible(d: Decision, obs: Observation) {
  if (d.irreversible) return true;
  const a = d.action;
  if (a.type === 'click' && a.mark) {
    const m = obs.marks?.find((k) => k.id === a.mark);
    if (m && IRREVERSIBLE_WORDS.test(m.name)) return true;
  }
  return false;
}

// ---------- 主循环 ----------
async function observe(op: Op, ctx: OpCtx): Promise<{ obs: Observation; image: string }> {
  let r: any;
  // 已知目标窗口时优先只截目标窗口，避免把浏览器的审批日志截进去误导看图模型，同时减小图片体积省 Token
  if (op.targetWindow) {
    try {
      const wr = await runJob(op.nodeId, 'screenshot', { window: op.targetWindow, marks: true, ocr: true, max_width: 1100, format: 'jpeg' }, 60_000);
      if (wr && !wr.blank) r = wr;
    } catch {
      // 目标窗口暂时没找到或最小化，自动回退到当前屏幕截图
    }
  }
  if (!r) r = await runJob(op.nodeId, 'screenshot', { marks: true, ocr: true, max_width: 1100, format: 'jpeg' }, 60_000);
  const obs: Observation = {
    data: r.data, left: r.left, top: r.top, width: r.width, height: r.height, blank: r.blank,
    marks: r.marks ?? [], windows: r.windows ?? [], foreground: r.foreground || r.window,
    texts: r.texts ?? [], sig: r.sig, idle_ms: typeof r.idle_ms === 'number' ? r.idle_ms : undefined, user_active: !!r.user_active, locked: !!r.locked,
  };
  const image = `screens/${op.id}/${String(++op.shots).padStart(3, '0')}.jpg`;
  await sandbox.writeFile(ctx.sessionId, image, Buffer.from(r.data, 'base64'));
  return { obs, image };
}

function toTraceEntry(op: Op, a: Action, obs: Observation, desc: string, irreversible?: boolean): TraceEntry | null {
  const win = op.targetWindow || appOf(obs.foreground) || undefined;
  switch (a.type) {
    case 'focus_window':
      return { act: 'focus', window: a.title, desc };
    case 'launch':
      return { act: 'launch', text: a.app, desc };
    case 'type':
      return { act: 'type', window: win, text: a.text, irreversible, desc };
    case 'key':
      return { act: 'key', window: win, keys: a.keys, irreversible, desc };
    case 'wait':
      return { act: 'wait', ms: a.ms ?? 1000, desc };
    case 'click': {
      const m = a.mark ? obs.marks?.find((k) => k.id === a.mark) : undefined;
      const w = Math.max(1, obs.width || 1);
      const h = Math.max(1, obs.height || 1);
      const rel: [number, number] | undefined = m
        ? [Math.round(((m.left + m.width / 2 - obs.left) / w) * 1000), Math.round(((m.top + m.height / 2 - obs.top) / h) * 1000)]
        : a.x !== undefined && a.y !== undefined
          ? [Math.round(Number(a.x)), Math.round(Number(a.y))]
          : undefined;
      const loc: TraceEntry['loc'] = {};
      if (m && m.type !== 'Text' && m.name) loc.uia = { name: m.name, type: m.type };
      if (m && m.name) loc.ocr = m.name;
      if (rel) loc.rel = rel;
      return { act: 'click', window: win, loc, irreversible, desc };
    }
    default:
      return null;
  }
}

async function act(op: Op, a: Action, obs: Observation): Promise<string> {
  const steps = toUiSteps(a, obs);
  if (!steps.length) return '';
  // 打字、按键前让节点确认前台还是这个程序，防止打到别的窗口里
  const app = appOf(obs.foreground) || op.targetWindow;
  if ((a.type === 'type' || a.type === 'key') && app) steps[0].expect_foreground = app;
  op.lastSig = obs.sig;
  op.lastActType = a.type;
  const r = await runJob(op.nodeId, 'ui', { steps }, 60_000).finally(() => (op.lastActEnd = Date.now()));
  const res = r?.steps?.[0];
  if (res && typeof res === 'object' && 'error' in res) return `失败：${String(res.error).trim()}`;
  if (a.type === 'focus_window' && a.title) op.targetWindow = a.title;
  // 每个动作之后稍等一下，让界面有时间反应
  if (a.type !== 'wait') await new Promise((s) => setTimeout(s, 500));
  return typeof res === 'string' ? res : '已完成';
}

async function setBanner(op: Op, text: string) {
  await runJob(op.nodeId, 'ui', { steps: [{ do: 'banner', text }] }, 15_000).catch(() => {});
}

async function loop(op: Op, ctx: OpCtx, note?: string): Promise<string> {
  await setBanner(op, `智能躯体正在操作：${op.goal.slice(0, 30)}　动一下鼠标即可暂停`);
  try {
    return await steps(op, ctx, note);
  } finally {
    await setBanner(op, '');
  }
}

async function steps(op: Op, ctx: OpCtx, note?: string): Promise<string> {
  let blankCount = 0;
  const maxVision = config.run.maxVisionSteps > 0 ? config.run.maxVisionSteps : 20;
  for (let i = 0; i < MAX_STEPS_PER_CALL; i++) {
    if (ctx.signal?.aborted) throw new Error('任务已停止');
    // 跨调用总视觉步数上限：防止主 Agent 反复重开新 op_id 造成乘法放大
    if (ctx.runId) {
      const usedVision = runVisionSteps.get(ctx.runId) ?? 0;
      if (usedVision >= maxVision) {
        return finish(op, `没能完成：本次任务视觉操作已达到总上限（${maxVision} 步），为避免死循环和浪费费用已停止。请告知用户卡在哪里，不要再自动重开新的操作流程。`);
      }
      if (config.run.maxTokensPerRun > 0 && repo.getRunTokens(ctx.runId) >= config.run.maxTokensPerRun) {
        return finish(op, `没能完成：本次任务已达到 Token 预算上限（${config.run.maxTokensPerRun.toLocaleString('zh-CN')}），已停止操作。`);
      }
    }
    op.updated = Date.now();
    const { obs, image } = await observe(op, ctx);
    if (obs.blank) {
      blankCount++;
      ctx.progress?.('截图是一片纯色，等一下再看', image);
      if (blankCount >= 3) return finish(op, `没能完成：连续几次截到的都是黑屏或空白，看不到屏幕内容（屏幕可能锁定、休眠或被遮挡）。请用户看一下电脑。`);
      await new Promise((s) => setTimeout(s, 1500));
      continue;
    }
    blankCount = 0;
    // 电脑锁屏了：没法操作，等用户解锁
    if (obs.locked) {
      persistOp(op);
      return `暂停（操作编号 ${op.id}）：电脑锁屏了，锁屏时没法操作。请用户解锁后告诉我继续（调用 computer_task 带上 op_id）。`;
    }
    // 有人在用电脑（节点按自己的时钟判断：最近的鼠标键盘动作发生在我们上一个动作之后）→ 立刻暂停，不和人抢
    // 这次运行里还没动过手时不算（用户刚在网页上点过同意或继续）
    if (op.lastActEnd && obs.user_active) {
      persistOp(op);
      ctx.progress?.('发现你在用电脑，已暂停', image);
      return `暂停（操作编号 ${op.id}）：发现用户正在用这台电脑（动了鼠标或键盘），为了不抢电脑已经暂停。请告诉用户：空下来后说一声"继续"，再调用 computer_task 带上 op_id 继续。`;
    }
    // 上一个动作之后画面有没有变化
    if (op.lastSig && op.lastActType && ['click', 'type', 'key', 'scroll'].includes(op.lastActType)) {
      const last = op.history.at(-1);
      if (sigDiff(op.lastSig, obs.sig) < 0.004) {
        op.noChange++;
        if (last) last.result += '（系统核对：画面没有变化）';
        if (op.noChange >= 3) return finish(op, `没能完成：连续 ${op.noChange} 次操作后画面都没有变化，可能点的地方不对或者软件没响应。最后的截图：${image}`, image);
      } else op.noChange = 0;
    }
    op.lastSig = undefined;
    op.lastActType = undefined;
    if (ctx.runId) runVisionSteps.set(ctx.runId, (runVisionSteps.get(ctx.runId) ?? 0) + 1);
    let d: Decision | undefined;
    let modeLabel: '文字' | '看图' = '看图';
    const settings = repo.getSettings();
    const canTextFirst = config.run.operatorTextFirst && op.noChange === 0 && (obs.marks?.length ?? 0) >= 6 && !obs.blank;
    const ownerId = repo.sessionOwner(op.sessionId);
    if (canTextFirst) {
      try {
        const td = parseDecision(
          await askText(settings, buildTextPrompt(op.goal, obs, op.history, note, op.doneWhen), ctx.signal, (u) => {
            recordUsage({ userId: ownerId, sessionId: op.sessionId, runId: ctx.runId, model: settings.model_provider === 'anthropic' ? settings.anthropic_model : settings.openai_model, kind: 'text', input: u.input, output: u.output });
          }),
        );
        // 文本模式下若要求看图、或企图盲点无 mark 坐标，则无缝回退给看图模型
        const wantsBlindXy = (td.actions ?? [td.action]).some((x) => x.type === 'click' && !x.mark && x.x !== undefined);
        if (!td.need_image && !wantsBlindXy) {
          d = td;
          modeLabel = '文字';
        }
      } catch {
        // 文本模式解析或调用失败，静默回退看图模型
      }
    }
    if (!d) {
      try {
        d = parseDecision(
          await lookAtImage(settings, { data: obs.data, mime: 'image/jpeg' }, buildPrompt(op.goal, obs, op.history, note, op.doneWhen), ctx.signal, (u) => {
            recordUsage({ userId: ownerId, sessionId: op.sessionId, runId: ctx.runId, model: visionModelName(settings), kind: 'vision', input: u.input, output: u.output });
          }),
        );
        modeLabel = '看图';
      } catch (e) {
        // 模型偶尔不按格式回答，记一笔再试一次
        op.history.push({ n: op.history.length + 1, thought: '', action: '（没能决定下一步）', result: (e as Error).message.slice(0, 160) });
        if (op.history.slice(-2).every((h) => h.action === '（没能决定下一步）')) return finish(op, `没能完成：看图模型连续两次没能给出下一步（${(e as Error).message.slice(0, 120)}）。可以在「设置」里换一个看图模型。`);
        continue;
      }
    }
    note = undefined;
    const batch = (d.actions && d.actions.length ? d.actions : [d.action]).slice(0, MAX_BATCH_ACTIONS);
    for (let bi = 0; bi < batch.length; bi++) {
      const a = batch[bi];
      const subDecision: Decision = { ...d, action: a, actions: [a], irreversible: d.irreversible && bi === batch.length - 1 };
      const desc = describe(a, obs);
      ctx.progress?.(`[${modeLabel}] ${bi === 0 && d.thought ? `${plain(d.thought)} → ` : ''}${desc}`, bi === 0 ? image : undefined);
      if (a.type === 'done') {
        // 做完由系统判定：有"做完的标志"就在屏幕上认字核对
        if (op.doneWhen && (obs.texts?.length ?? 0) > 0 && !screenHasText(obs, op.doneWhen)) {
          op.doneRejected++;
          if (op.doneRejected >= 2) return finish(op, `已经做了，但没能确认：系统在屏幕上没有看到「${op.doneWhen}」。操作员认为：${a.summary}。请让用户看一眼。`, image);
          op.history.push({ n: op.history.length + 1, thought: d.thought, action: '（认为已完成）', result: `系统核对：屏幕上没有看到「${op.doneWhen}」，还不能算完成。请继续，或者让它显示出来` });
          break;
        }
        const checked = op.doneWhen ? ((obs.texts?.length ?? 0) > 0 ? `，系统已在屏幕上看到「${op.doneWhen}」` : '（这台电脑认不了字，没能由系统核对）') : '';
        return finish(op, `完成：${a.summary}${checked}`, image, true);
      }
      if (a.type === 'fail') return finish(op, `没能完成：${a.reason}`, image);
      if (a.type === 'ask_user') {
        persistOp(op);
        return `需要用户回答（操作编号 ${op.id}）：${a.question}\n用户回答后，调用 computer_task 并带上 op_id 和用户的回答（note）继续。最新截图：${image}`;
      }
      // 重复动作熔断：连续 3 次做完全相同的动作（如反复 focus_window 失败或反复点同一框），直接停止
      const key = actionKey(a);
      if (a.type !== 'wait') {
        op.recentKeys.push(key);
        if (op.recentKeys.length > 6) op.recentKeys.shift();
        if (op.recentKeys.length >= 3 && op.recentKeys.slice(-3).every((k) => k === key)) {
          return finish(op, `没能完成：连续 3 次重复执行相同动作「${desc}」仍未推进，已自动停止以防死循环。最后的截图：${image}`, image);
        }
      }
      if (looksIrreversible(subDecision, obs)) {
        op.pending = { decision: subDecision, obs, image, desc, app: appOf(obs.foreground) || op.targetWindow || undefined };
        persistOp(op);
        return `需要用户确认（操作编号 ${op.id}）：下一步要「${desc}」，这一步做了就收不回。
目前为止：${op.history.map((h) => h.action).join(' → ') || '（刚开始）'}
请直接调用 computer_confirm（op_id: ${op.id}），系统会把截图拿给用户确认；用户同意后才会执行并继续。`;
      }
      let result: string;
      try {
        result = await act(op, a, obs);
      } catch (e) {
        result = `失败：${(e as Error).message}`;
      }
      if (!result.startsWith('失败：')) {
        const te = toTraceEntry(op, a, obs, desc, false);
        if (te) op.trace.push(te);
      }
      op.history.push({ n: op.history.length + 1, thought: bi === 0 ? d.thought : '', action: desc, result: `${result}${bi === batch.length - 1 && d.expect ? `（预期：${d.expect}）` : ''}` });
      if (result.startsWith('失败：')) break;
    }
    persistOp(op);
  }
  persistOp(op);
  return `已经做了 ${MAX_STEPS_PER_CALL} 步还没完成（操作编号 ${op.id}）。目前为止：${op.history.slice(-8).map((h) => h.action).join(' → ')}。
请如实告诉用户目前卡在哪里，不要盲目重开新的操作流程。`;
}

function finish(op: Op, text: string, image?: string, saveTrace = false) {
  const steps = op.history.length;
  let traceHint = '';
  if (saveTrace && op.trace.length > 0) {
    const traceId = `tr_${op.id}`;
    const tr: OpTrace = { id: traceId, sessionId: op.sessionId, nodeId: op.nodeId, goal: op.goal, targetWindow: op.targetWindow, doneWhen: op.doneWhen, steps: op.trace, createdAt: Date.now() };
    repo.saveOperatorOp(traceId, 'trace', op.sessionId, tr, tr.createdAt);
    traceHint = `\n（操作轨迹编号 ${traceId}，如果这类操作以后还会重复做，可以调用 skill_propose 提议保存为技能，下次直接回放不消耗看图费用）`;
  }
  ops.delete(op.id);
  repo.deleteOperatorOp(op.id);
  return `${text}\n（共操作 ${steps} 步${image ? `，最后的截图：${image}` : ''}）${traceHint}`;
}

export async function startTask(ctx: OpCtx, nodeId: string, goal: string, opId?: string, note?: string, doneWhen?: string, targetWindow?: string): Promise<string> {
  gc();
  let op = opId ? getOp(opId) : undefined;
  if (opId && !op) throw new Error(`操作 ${opId} 已经结束或过期，请重新开始（不带 op_id）`);
  // 用户没同意上一步（或者想改主意），记下来再接着看屏幕
  if (op?.pending) cancelPending(op.id);
  if (!op) {
    op = {
      id: `op${crypto.randomBytes(3).toString('hex')}`,
      sessionId: ctx.sessionId,
      nodeId,
      goal,
      targetWindow: targetWindow?.trim() || undefined,
      doneWhen: doneWhen?.trim() || undefined,
      history: [],
      recentKeys: [],
      trace: [],
      shots: 0,
      updated: Date.now(),
      lastActEnd: 0,
      noChange: 0,
      doneRejected: 0,
    };
    ops.set(op.id, op);
    persistOp(op);
  } else if (targetWindow?.trim()) {
    op.targetWindow = targetWindow.trim();
  }
  // 用户刚在网页上点过（继续、回答），这次的第一眼不算"有人在用电脑"
  op.lastActEnd = 0;
  op.lastSig = undefined;
  return loop(op, ctx, note);
}

export async function confirmStep(ctx: OpCtx, opId: string): Promise<string> {
  const op = getOp(opId);
  if (!op) throw new Error(`操作 ${opId} 已经结束或过期，请重新开始`);
  const p = op.pending;
  if (!p) throw new Error(`操作 ${opId} 没有等待确认的步骤，请调用 computer_task 继续`);
  op.pending = undefined;
  // 关键修复：用户在浏览器点完"同意"后前台窗口往往变成了浏览器，执行确认动作前必须先切回目标软件窗口！
  const focusTarget = p.app || op.targetWindow;
  if (focusTarget && ['click', 'type', 'key', 'scroll'].includes(p.decision.action.type)) {
    await runJob(op.nodeId, 'ui', { steps: [{ do: 'focus', window: focusTarget }, { do: 'sleep', ms: 300 }] }, 30_000).catch(() => {});
  }
  let result: string;
  try {
    result = await act(op, p.decision.action, p.obs);
  } catch (e) {
    result = `失败：${(e as Error).message}`;
  }
  if (!result.startsWith('失败：')) {
    const te = toTraceEntry(op, p.decision.action, p.obs, p.desc, true);
    if (te) op.trace.push(te);
  }
  ctx.progress?.(`用户已确认，${p.desc}：${result}`);
  op.history.push({ n: op.history.length + 1, thought: p.decision.thought, action: `${p.desc}（用户已确认）`, result: `${result}${p.decision.expect ? `（预期：${p.decision.expect}）` : ''}` });
  persistOp(op);
  return loop(op, ctx);
}

export function cancelPending(opId: string) {
  const op = getOp(opId);
  if (op?.pending) {
    op.history.push({ n: op.history.length + 1, thought: '', action: `${op.pending.desc}（用户不同意，没有执行）`, result: '没有执行' });
    op.pending = undefined;
    persistOp(op);
  }
}
