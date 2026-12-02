// 5 段 cron：分 时 日 月 周（0 和 7 都是周日）。支持 * , - / 。按服务器本地时区计算。
// 例：0 9 * * 1-5 工作日早上 9 点；*/30 9-18 * * * 白天每半小时；0 18 L * * 不支持（L 等扩展语法）
type Field = Set<number>;
const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(expr: string, [min, max]: [number, number]): Field {
  const out = new Set<number>();
  for (const part of expr.split(',')) {
    const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`无法识别「${part}」`);
    let lo = m[1] === '*' ? min : Number(m[1]);
    let hi = m[2] !== undefined ? Number(m[2]) : m[1] === '*' || m[3] ? max : lo;
    const step = m[3] ? Number(m[3]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`「${part}」超出范围 ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export type Cron = { min: Field; hour: Field; dom: Field; mon: Field; dow: Field; domAny: boolean; dowAny: boolean };

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron 需要 5 段：分 时 日 月 周');
  const [min, hour, dom, mon, dow] = parts.map((p, i) => parseField(p, RANGES[i]));
  if (dow.has(7)) dow.add(0);
  return { min, hour, dom, mon, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

function matches(c: Cron, d: Date) {
  if (!c.min.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.mon.has(d.getMonth() + 1)) return false;
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  // 与标准 cron 一致：日和周都限定时，满足其一即可
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

export function nextRun(expr: string, after = new Date()): Date {
  const c = parseCron(expr);
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (matches(c, d)) return d;
    // 小时不匹配时整小时跳过，加快计算
    if (!c.hour.has(d.getHours()) || !c.mon.has(d.getMonth() + 1)) {
      d.setMinutes(0);
      d.setHours(d.getHours() + 1);
    } else d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error('一年内没有符合条件的时间');
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六', '日'];
// 把常见的 cron 翻译成中文，展示用
export function describeCron(expr: string): string {
  try {
    const [mi, h, dom, mon, dow] = expr.trim().split(/\s+/);
    const time = /^\d+$/.test(h) && /^\d+$/.test(mi) ? `${h.padStart(2, '0')}:${mi.padStart(2, '0')}` : null;
    if (mi.startsWith('*/') && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每 ${mi.slice(2)} 分钟`;
    if (mi.startsWith('*/') && /^\d+-\d+$/.test(h) && dom === '*' && dow === '*') return `每天 ${h.replace('-', ' 点到 ')} 点，每 ${mi.slice(2)} 分钟`;
    if (/^\d+$/.test(mi) && h === '*' && dom === '*' && dow === '*') return `每小时第 ${mi} 分`;
    if (time && dom === '*' && mon === '*') {
      if (dow === '*') return `每天 ${time}`;
      if (dow === '1-5') return `工作日 ${time}`;
      if (dow === '0,6' || dow === '6,0') return `周末 ${time}`;
      if (/^[\d,]+$/.test(dow)) return `每周${dow.split(',').map((x) => WEEK[Number(x)]).join('、')} ${time}`;
    }
    if (time && /^\d+$/.test(dom) && mon === '*' && dow === '*') return `每月 ${dom} 日 ${time}`;
  } catch {}
  return `cron：${expr}`;
}
