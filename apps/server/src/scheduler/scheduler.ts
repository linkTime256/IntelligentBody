// 定时任务与自动催办。
// - 定时任务（task）：到点让 Agent 做一件事，例如"每个工作日 9 点汇总昨天的工单发到群里"
// - 催办（followup）：在原会话里定期检查某件事是否完成，没完成就发消息催，完成了自动结束
// 每 20 秒检查一次到期的任务；服务重启后按 next_at 继续。
import { db, newId, now } from '../store/db.ts';
import * as repo from '../store/repo.ts';
import * as svc from '../services/sessions.ts';
import { describeCron, nextRun } from './cron.ts';
import { tickFollowups } from './followup.ts';

export type Schedule = {
  id: string;
  name: string;
  kind: 'task' | 'followup';
  cron: string | null;
  every_minutes: number | null;
  prompt: string;
  session_mode: 'new' | 'same';
  session_id: string | null;
  max_runs: number | null;
  run_count: number;
  until_at: string | null;
  enabled: boolean;
  next_at: string | null;
  last_at: string | null;
  last_session_id: string | null;
  last_error: string | null;
  created_by: string;
  owner_id: string;
  created_at: string;
};

const row = (r: any): Schedule => ({ ...r, enabled: !!r.enabled });
export const listSchedules = (ownerId: string | null = null) =>
  (ownerId ? db.prepare('SELECT * FROM schedules WHERE owner_id = ? ORDER BY enabled DESC, next_at').all(ownerId) : db.prepare('SELECT * FROM schedules ORDER BY enabled DESC, next_at').all()).map(row);
export const getSchedule = (id: string) => {
  const r = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  return r ? row(r) : undefined;
};

export function describeSchedule(s: Pick<Schedule, 'cron' | 'every_minutes' | 'max_runs' | 'next_at'>) {
  if (s.cron) return describeCron(s.cron);
  if (s.every_minutes) return s.every_minutes % 60 === 0 ? `每 ${s.every_minutes / 60} 小时` : `每 ${s.every_minutes} 分钟`;
  return s.next_at ? `${new Date(s.next_at).toLocaleString('zh-CN')} 执行一次` : '一次性';
}

function computeNext(s: Pick<Schedule, 'cron' | 'every_minutes'>, from = new Date()): string | null {
  if (s.cron) return nextRun(s.cron, from).toISOString();
  if (s.every_minutes) return new Date(from.getTime() + s.every_minutes * 60_000).toISOString();
  return null;
}

export type ScheduleInput = {
  name: string;
  kind?: 'task' | 'followup';
  cron?: string | null;
  every_minutes?: number | null;
  at?: string | null; // 一次性执行时间
  prompt: string;
  session_mode?: 'new' | 'same';
  session_id?: string | null;
  max_runs?: number | null;
  until_at?: string | null;
  enabled?: boolean;
  created_by?: string;
  owner_id?: string;
};

export function saveSchedule(input: ScheduleInput & { id?: string }): Schedule {
  if (!input.name?.trim()) throw new Error('请填写名称');
  if (!input.prompt?.trim()) throw new Error('请填写要做的事');
  const cron = input.cron?.trim() || null;
  const every = input.every_minutes ? Math.max(5, Math.round(Number(input.every_minutes))) : null;
  if (!cron && !every && !input.at) throw new Error('请设置执行时间：cron、间隔分钟或一次性时间三选一');
  if (cron) nextRun(cron); // 校验
  let nextAt = input.at ? new Date(input.at).toISOString() : computeNext({ cron, every_minutes: every });
  if (input.at && Number.isNaN(Date.parse(input.at))) throw new Error('一次性时间格式不对');
  if (input.at && Date.parse(input.at) < Date.now() - 60_000) throw new Error('一次性时间已经过去了');
  const maxRuns = input.at && !cron && !every ? 1 : (input.max_runs ?? null);
  const mode = input.session_mode ?? (input.kind === 'followup' ? 'same' : 'new');
  if (mode === 'same' && input.session_id && !repo.getSession(input.session_id)) throw new Error('会话不存在');
  if (input.id) {
    const old = getSchedule(input.id);
    if (!old) throw new Error('定时任务不存在');
    db.prepare(
      'UPDATE schedules SET name=?, kind=?, cron=?, every_minutes=?, prompt=?, session_mode=?, session_id=?, max_runs=?, until_at=?, enabled=?, next_at=? WHERE id=?',
    ).run(input.name, input.kind ?? old.kind, cron, every, input.prompt, mode, input.session_id ?? old.session_id, maxRuns, input.until_at ?? null, (input.enabled ?? old.enabled) ? 1 : 0, nextAt, input.id);
    return getSchedule(input.id)!;
  }
  const id = newId('sch');
  db.prepare(
    `INSERT INTO schedules (id, name, kind, cron, every_minutes, prompt, session_mode, session_id, max_runs, until_at, enabled, next_at, created_by, owner_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, input.name, input.kind ?? 'task', cron, every, input.prompt, mode, input.session_id ?? null, maxRuns, input.until_at ?? null, input.enabled === false ? 0 : 1, nextAt, input.created_by ?? 'user', input.owner_id ?? 'me', now());
  return getSchedule(id)!;
}

export function setEnabled(id: string, enabled: boolean) {
  const s = getSchedule(id);
  if (!s) throw new Error('定时任务不存在');
  const next = enabled ? (computeNext(s) ?? s.next_at) : s.next_at;
  db.prepare('UPDATE schedules SET enabled = ?, next_at = ? WHERE id = ?').run(enabled ? 1 : 0, next, id);
}
export const deleteSchedule = (id: string) => db.prepare('DELETE FROM schedules WHERE id = ?').run(id);

function promptFor(s: Schedule, n: number) {
  if (s.kind === 'followup')
    return `【自动催办 · 第 ${n} 次 · ${s.name}】\n${s.prompt}\n\n请先确认这件事是否已经完成（能查就查，比如查系统里的状态、看回复）。已经完成：调用 schedule_cancel（id: ${s.id}）结束催办，并简单说明。还没完成：按上面的要求发消息催一下${s.max_runs ? `（最多催 ${s.max_runs} 次，这是第 ${n} 次）` : ''}。`;
  return `【定时任务 · ${s.name}】\n${s.prompt}`;
}

export function fire(s: Schedule, manual = false, at = new Date()) {
  const n = s.run_count + 1;
  let sid: string | null = null;
  let error: string | null = null;
  try {
    if (s.session_mode === 'same' && s.session_id && repo.getSession(s.session_id)) {
      if (repo.activeRun(s.session_id) && !manual) throw new Error('上一次还没做完，这次跳过');
      svc.postMessage(s.session_id, promptFor(s, n), '定时任务');
      sid = s.session_id;
    } else {
      sid = svc.startSession(promptFor(s, n), '定时任务', `${s.name}（${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}）`, s.owner_id).session_id;
    }
  } catch (e) {
    error = (e as Error).message;
  }
  // 从计划时间和当前时间中较晚的一个往后算，避免补跑时连续触发
  const base = new Date(Math.max(at.getTime(), s.next_at && !manual ? Date.parse(s.next_at) : 0));
  const next = computeNext(s, base);
  const done = (s.max_runs && n >= s.max_runs) || (s.until_at && next && next > s.until_at) || !next;
  db.prepare('UPDATE schedules SET run_count = ?, last_at = ?, last_session_id = COALESCE(?, last_session_id), last_error = ?, next_at = ?, enabled = ? WHERE id = ?').run(
    error ? s.run_count : n,
    now(),
    sid,
    error,
    next,
    done && !error ? 0 : s.enabled ? 1 : 0,
    s.id,
  );
  return { session_id: sid, error };
}

export function tick(at = new Date()) {
  const due = db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ?').all(at.toISOString()).map(row);
  for (const s of due) {
    if (s.until_at && at.toISOString() > s.until_at) {
      db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(s.id);
      continue;
    }
    const r = fire(s, false, at);
    console.log(`[schedule] ${s.name}：${r.error ?? '已触发'}`);
  }
  tickFollowups(at);
  return due.length;
}

export function startScheduler() {
  setInterval(() => {
    try {
      tick();
    } catch (e) {
      console.error('[schedule]', e);
    }
  }, 20_000).unref();
  setTimeout(() => tick(), 3000).unref();
}
