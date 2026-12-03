// 用量计量、估算费用与按人月度配额
import { db, now } from './db.ts';
import * as repo from './repo.ts';

export type UsageKind = 'chat' | 'vision' | 'text';

// 粗略单价（元 / 百万 Token，仅用于费用趋势参考）
const PRICE_PER_M: [RegExp, number, number][] = [
  [/claude.*opus/i, 108, 540],
  [/claude.*sonnet/i, 22, 108],
  [/claude.*haiku/i, 6, 30],
  [/deepseek/i, 2, 8],
  [/qwen.*vl/i, 3, 9],
  [/qwen/i, 2.4, 9.6],
  [/gpt-4o-mini/i, 1.1, 4.4],
  [/gpt-4/i, 18, 72],
];

export function estimateCostCny(model: string, input: number, output: number): number {
  const hit = PRICE_PER_M.find(([re]) => re.test(model));
  const [pin, pout] = hit ? [hit[1], hit[2]] : [4, 16];
  return Number(((input * pin + output * pout) / 1_000_000).toFixed(4));
}

export function recordUsage(e: { userId: string; sessionId?: string; runId?: string; model: string; kind: UsageKind; input: number; output: number }) {
  const inp = Math.max(0, Math.round(e.input));
  const out = Math.max(0, Math.round(e.output));
  if (inp === 0 && out === 0) return;
  db.prepare('INSERT INTO usage_records (user_id, session_id, run_id, model, kind, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    e.userId || 'me',
    e.sessionId ?? null,
    e.runId ?? null,
    e.model || 'unknown',
    e.kind,
    inp,
    out,
    now(),
  );
  if (e.runId) repo.addRunTokens(e.runId, inp + out);
}

export function getMonthlyQuota(): number {
  const s = repo.getSettings() as any;
  return Number(s.monthly_token_quota ?? 0);
}

export function setMonthlyQuota(tokens: number) {
  repo.saveSettings({ monthly_token_quota: Math.max(0, Math.round(tokens)) } as any);
}

export function userMonthlyTokens(userId: string): number {
  const ym = new Date().toISOString().slice(0, 7); // YYYY-MM
  const r = db
    .prepare('SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM usage_records WHERE user_id = ? AND substr(created_at, 1, 7) = ?')
    .get(userId, ym) as { t: number } | undefined;
  return Number(r?.t ?? 0);
}

export function checkMonthlyQuota(userId: string): string | null {
  const limit = getMonthlyQuota();
  if (!limit || limit <= 0) return null;
  const used = userMonthlyTokens(userId);
  if (used >= limit) {
    return `本月已消耗 ${used.toLocaleString('zh-CN')} Token，已达到管理员设置的月度配额上限（${limit.toLocaleString('zh-CN')}）。请联系管理员调整配额后再继续。`;
  }
  return null;
}

export function usageSummary(opts: { days?: number; userId?: string } = {}) {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const where = opts.userId ? 'WHERE u.created_at >= ? AND u.user_id = ?' : 'WHERE u.created_at >= ?';
  const args = opts.userId ? [since, opts.userId] : [since];

  const rows = db
    .prepare(
      `SELECT u.user_id, COALESCE(usr.display_name, u.user_id) AS user_name, u.model, u.kind, u.input_tokens, u.output_tokens, substr(u.created_at, 1, 10) AS day
       FROM usage_records u LEFT JOIN users usr ON usr.id = u.user_id ${where}`,
    )
    .all(...args) as { user_id: string; user_name: string; model: string; kind: string; input_tokens: number; output_tokens: number; day: string }[];

  let totalInput = 0;
  let totalOutput = 0;
  let totalCost = 0;
  const byUser = new Map<string, { user_id: string; user_name: string; calls: number; input: number; output: number; cost: number }>();
  const byModel = new Map<string, { model: string; kind: string; calls: number; input: number; output: number; cost: number }>();
  const byDay = new Map<string, { day: string; calls: number; tokens: number; cost: number }>();

  for (const r of rows) {
    const cost = estimateCostCny(r.model, r.input_tokens, r.output_tokens);
    totalInput += r.input_tokens;
    totalOutput += r.output_tokens;
    totalCost += cost;

    const u = byUser.get(r.user_id) ?? { user_id: r.user_id, user_name: r.user_name, calls: 0, input: 0, output: 0, cost: 0 };
    u.calls++;
    u.input += r.input_tokens;
    u.output += r.output_tokens;
    u.cost = Number((u.cost + cost).toFixed(4));
    byUser.set(r.user_id, u);

    const mk = `${r.model}|${r.kind}`;
    const m = byModel.get(mk) ?? { model: r.model, kind: r.kind, calls: 0, input: 0, output: 0, cost: 0 };
    m.calls++;
    m.input += r.input_tokens;
    m.output += r.output_tokens;
    m.cost = Number((m.cost + cost).toFixed(4));
    byModel.set(mk, m);

    const d = byDay.get(r.day) ?? { day: r.day, calls: 0, tokens: 0, cost: 0 };
    d.calls++;
    d.tokens += r.input_tokens + r.output_tokens;
    d.cost = Number((d.cost + cost).toFixed(4));
    byDay.set(r.day, d);
  }

  return {
    days,
    quota: getMonthlyQuota(),
    totals: { calls: rows.length, input: totalInput, output: totalOutput, tokens: totalInput + totalOutput, cost_cny: Number(totalCost.toFixed(2)) },
    by_user: [...byUser.values()].sort((a, b) => b.input + b.output - (a.input + a.output)),
    by_model: [...byModel.values()].sort((a, b) => b.input + b.output - (a.input + a.output)),
    by_day: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)),
  };
}
