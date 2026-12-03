// 结构化跟进计划（高级催办）：
// 支持多人对象列表、逐级话术模板、超时升级主管、免打扰时段、同人每日防骚扰上限与自动结案汇报。
import { db, newId, now, tx } from '../store/db.ts';
import * as repo from '../store/repo.ts';
import * as svc from '../services/sessions.ts';

export type FollowupDef = {
  channel?: string; // 群名称（为空时提醒原会话/私信）
  every_minutes: number;
  max_rounds: number;
  templates: string[]; // 逐级话术，如 ["提醒 {{target}} 提交周报", "二次提醒 {{target}} 请尽快提交"]
  escalate_to?: string; // 达到上限仍未完成时的升级对象（如主管）
  quiet_hours?: [number, number]; // 免打扰时段（小时 0-23），如 [21, 9]
  daily_limit_per_target?: number; // 同一接收人每天最多提醒次数，默认 2
};

export type FollowupTarget = {
  id: number;
  plan_id: string;
  target: string;
  level: number;
  sent_today: number;
  sent_day: string | null;
  last_sent_at: string | null;
  done_at: string | null;
  done_reason: string | null;
};

export type FollowupPlan = {
  id: string;
  session_id: string;
  owner_id: string;
  name: string;
  definition: FollowupDef;
  status: 'active' | 'completed' | 'cancelled';
  next_check_at: string | null;
  created_at: string;
  updated_at: string;
  targets: FollowupTarget[];
};

export function inQuietHours(hour: number, quiet?: [number, number]): boolean {
  if (!quiet || quiet.length !== 2) return false;
  const [start, end] = quiet;
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function pickTemplate(def: FollowupDef, level: number, target: string): string {
  const list = def.templates.length ? def.templates : ['提醒 {{target}}：请尽快处理待办事项。'];
  const tpl = list[Math.min(level, list.length - 1)];
  return tpl.replace(/\{\{target\}\}/g, target);
}

function hydrate(row: any): FollowupPlan {
  const targets = db.prepare('SELECT * FROM followup_targets WHERE plan_id = ? ORDER BY id').all(row.id) as FollowupTarget[];
  return { ...row, definition: JSON.parse(row.definition), targets };
}

export function getFollowupPlan(id: string): FollowupPlan | undefined {
  const r = db.prepare('SELECT * FROM followup_plans WHERE id = ?').get(id);
  return r ? hydrate(r) : undefined;
}

export function listFollowupPlans(ownerId?: string): FollowupPlan[] {
  const rows = (ownerId
    ? db.prepare('SELECT * FROM followup_plans WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50').all(ownerId)
    : db.prepare('SELECT * FROM followup_plans ORDER BY created_at DESC LIMIT 50').all()) as any[];
  return rows.map(hydrate);
}

export function createFollowupPlan(input: {
  sessionId: string;
  ownerId: string;
  name: string;
  targets: string[];
  definition: Partial<FollowupDef>;
}): FollowupPlan {
  const targets = [...new Set(input.targets.map((s) => s.trim()).filter(Boolean))];
  if (!targets.length) throw new Error('跟进对象列表不能为空');
  const every = Math.max(15, Math.round(Number(input.definition.every_minutes ?? 120)));
  const maxRounds = Math.min(Math.max(Math.round(Number(input.definition.max_rounds ?? 3)), 1), 10);
  const templates = Array.isArray(input.definition.templates) && input.definition.templates.length
    ? input.definition.templates.map((s) => String(s).trim()).filter(Boolean)
    : [`提醒 {{target}}：关于「${input.name}」，请抽空处理并回复。`];
  const def: FollowupDef = {
    channel: input.definition.channel?.trim() || undefined,
    every_minutes: every,
    max_rounds: maxRounds,
    templates,
    escalate_to: input.definition.escalate_to?.trim() || undefined,
    quiet_hours: input.definition.quiet_hours ?? [21, 9],
    daily_limit_per_target: Math.max(1, Math.round(Number(input.definition.daily_limit_per_target ?? 2))),
  };
  const id = newId('fup');
  const t = now();
  const nextAt = new Date(Date.now() + every * 60_000).toISOString();
  tx(() => {
    db.prepare('INSERT INTO followup_plans (id, session_id, owner_id, name, definition, status, next_check_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      input.sessionId,
      input.ownerId,
      input.name.trim().slice(0, 80),
      JSON.stringify(def),
      'active',
      nextAt,
      t,
      t,
    );
    const ins = db.prepare('INSERT INTO followup_targets (plan_id, target) VALUES (?, ?)');
    for (const who of targets) ins.run(id, who);
  });
  return getFollowupPlan(id)!;
}

export function markFollowupDone(planId: string, target: string, reason = '已完成'): FollowupPlan {
  const plan = getFollowupPlan(planId);
  if (!plan) throw new Error('跟进计划不存在');
  const t = now();
  db.prepare('UPDATE followup_targets SET done_at = ?, done_reason = ? WHERE plan_id = ? AND target = ? AND done_at IS NULL').run(t, reason.slice(0, 200), planId, target.trim());
  const updated = getFollowupPlan(planId)!;
  if (updated.targets.every((x) => x.done_at)) {
    db.prepare("UPDATE followup_plans SET status = 'completed', next_check_at = NULL, updated_at = ? WHERE id = ?").run(t, planId);
  }
  return getFollowupPlan(planId)!;
}

export function evaluatePlanStep(plan: FollowupPlan, at = new Date()): { reminders: { target: string; level: number; message: string }[]; escalated: string[]; completed: boolean; skippedQuiet: boolean } {
  const def = plan.definition;
  if (inQuietHours(at.getHours(), def.quiet_hours)) {
    return { reminders: [], escalated: [], completed: false, skippedQuiet: true };
  }
  const today = at.toISOString().slice(0, 10);
  const dailyMax = def.daily_limit_per_target ?? 2;
  const pending = plan.targets.filter((x) => !x.done_at);
  if (!pending.length) return { reminders: [], escalated: [], completed: true, skippedQuiet: false };

  const reminders: { target: string; level: number; message: string }[] = [];
  const escalated: string[] = [];

  for (const tgt of pending) {
    if (tgt.level >= def.max_rounds) {
      escalated.push(tgt.target);
      continue;
    }
    const sentToday = tgt.sent_day === today ? tgt.sent_today : 0;
    if (sentToday >= dailyMax) continue;
    reminders.push({ target: tgt.target, level: tgt.level + 1, message: pickTemplate(def, tgt.level, tgt.target) });
  }

  const allExhausted = pending.every((tgt) => tgt.level >= def.max_rounds);
  return { reminders, escalated, completed: allExhausted, skippedQuiet: false };
}

export function tickFollowups(at = new Date()): number {
  const due = db
    .prepare("SELECT * FROM followup_plans WHERE status = 'active' AND next_check_at IS NOT NULL AND next_check_at <= ?")
    .all(at.toISOString()) as any[];
  const today = at.toISOString().slice(0, 10);
  let fired = 0;

  for (const row of due) {
    const plan = hydrate(row);
    const step = evaluatePlanStep(plan, at);
    const nextAt = new Date(at.getTime() + plan.definition.every_minutes * 60_000).toISOString();

    if (step.skippedQuiet) {
      db.prepare('UPDATE followup_plans SET next_check_at = ?, updated_at = ? WHERE id = ?').run(nextAt, now(), plan.id);
      continue;
    }

    if (step.reminders.length > 0) {
      for (const r of step.reminders) {
        const cur = plan.targets.find((x) => x.target === r.target)!;
        const sentToday = (cur.sent_day === today ? cur.sent_today : 0) + 1;
        db.prepare('UPDATE followup_targets SET level = ?, sent_today = ?, sent_day = ?, last_sent_at = ? WHERE id = ?').run(r.level, sentToday, today, now(), cur.id);
      }
      const lines = step.reminders.map((r) => `- 第 ${r.level} 级提醒「${r.target}」：${r.message}`).join('\n');
      const prompt = `【自动催办 · 跟进计划「${plan.name}」（编号 ${plan.id}）】\n请先确认以下未完成对象是否已回复/处理；已完成的调用 followup_mark_done，未完成的按下列已授权话术通过 notify_send${plan.definition.channel ? `（发到群「${plan.definition.channel}」并 @ 对应人）` : ''} 发送提醒：\n${lines}`;
      if (repo.getSession(plan.session_id) && !repo.activeRun(plan.session_id)) {
        try {
          svc.postMessage(plan.session_id, prompt, '跟进计划');
          fired++;
        } catch {}
      }
    }

    if (step.completed) {
      db.prepare("UPDATE followup_plans SET status = 'completed', next_check_at = NULL, updated_at = ? WHERE id = ?").run(now(), plan.id);
      const escNote =
        step.escalated.length && plan.definition.escalate_to
          ? `以下人员已达最大催办次数仍未完成：${step.escalated.join('、')}，请按授权升级通知主管「${plan.definition.escalate_to}」。`
          : step.escalated.length
            ? `以下人员已达最大催办次数仍未完成：${step.escalated.join('、')}。`
            : '所有跟进对象均已完成。';
      if (repo.getSession(plan.session_id) && !repo.activeRun(plan.session_id)) {
        try {
          svc.postMessage(plan.session_id, `【跟进计划结束 · ${plan.name}】\n${escNote}\n请向发起人做简短结案汇报。`, '跟进计划');
        } catch {}
      }
    } else {
      db.prepare('UPDATE followup_plans SET next_check_at = ?, updated_at = ? WHERE id = ?').run(nextAt, now(), plan.id);
    }
  }
  return fired;
}
