// 会话操作的公共入口：网页、企业微信 / 钉钉 / 飞书、定时任务都通过这里发消息和审批，行为保持一致。
import { appendEvent, listEvents } from '../store/events.ts';
import * as repo from '../store/repo.ts';
import { grantKey } from '../agent/tools.ts';

export class ServiceError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// 给会话发一条用户消息：任务在跑就作为插话，否则新建一次运行
export function postMessage(sessionId: string, text: string, source = 'web') {
  const session = repo.getSession(sessionId);
  if (!session) throw new ServiceError(404, '会话不存在');
  const t = text.trim();
  if (!t) throw new ServiceError(400, '消息不能为空');
  const isFirst = !listEvents(sessionId).some((e) => e.type === 'message.user');
  const active = repo.activeRun(sessionId);
  const ev = appendEvent(sessionId, active?.id ?? null, 'message.user', { text: t, ...(source !== 'web' ? { source } : {}) });
  if (isFirst && session.title === '新任务') repo.renameSession(sessionId, t.replace(/\s+/g, ' ').slice(0, 24));
  const run = active ?? repo.createRun(sessionId);
  return { seq: ev.seq, run_id: run.id };
}

export function startSession(text: string, source = 'web', title?: string, userId = 'me') {
  const s = repo.createSession(title ?? '新任务', userId);
  const r = postMessage(s.id, text, source);
  return { session_id: s.id, ...r };
}

export function decide(approvalId: string, decision: 'approve' | 'reject', actor = '网页', scope: 'once' | 'session' = 'once') {
  const apr = repo.getApproval(approvalId);
  if (!apr) throw new ServiceError(404, '审批单不存在');
  if (apr.status !== 'pending') throw new ServiceError(409, '这个审批已经处理过了');
  repo.decideApproval(apr.id, decision);
  let grant: string | undefined;
  if (decision === 'approve' && scope === 'session') {
    const req = listEvents(apr.session_id).find((e) => e.type === 'approval.requested' && (e.payload as any).approval_id === apr.id)?.payload as any;
    if (req && req.risk !== 'L3') grant = grantKey(req.name, req.input);
  }
  appendEvent(apr.session_id, apr.run_id, 'approval.decided', { approval_id: apr.id, tool_use_id: apr.tool_use_id, decision, actor, ...(grant ? { scope: 'session' as const, grant } : {}) });
  const run = repo.getRun(apr.run_id);
  if (run?.status === 'waiting_approval') repo.setRunStatus(run.id, 'queued');
  return apr;
}

// 用户回答"挑选数据"的问题；rows 是数据行的下标（从 0 开始），cancelled 表示放弃
export function answerQuestion(approvalId: string, ans: { rows?: number[]; cancelled?: boolean; note?: string }, actor = '网页') {
  const apr = repo.getApproval(approvalId);
  if (!apr) throw new ServiceError(404, '这个问题不存在');
  if (apr.status !== 'pending') throw new ServiceError(409, '这个问题已经回答过了');
  const rows = ans.cancelled ? [] : [...new Set((ans.rows ?? []).map(Number).filter((n) => Number.isInteger(n) && n >= 0))];
  const note = ans.note ? String(ans.note).slice(0, 2000) : undefined;
  if (ans.cancelled) repo.decideApproval(apr.id, 'reject');
  else repo.answerApproval(apr.id, { rows, note });
  appendEvent(apr.session_id, apr.run_id, 'question.answered', { approval_id: apr.id, tool_use_id: apr.tool_use_id, rows, cancelled: !!ans.cancelled, note, actor });
  const run = repo.getRun(apr.run_id);
  if (run?.status === 'waiting_approval') repo.setRunStatus(run.id, 'queued');
  return apr;
}

export function pendingQuestions(sessionId: string) {
  const events = listEvents(sessionId);
  const done = new Set(events.filter((e) => e.type === 'question.answered').map((e) => (e.payload as any).approval_id));
  return events
    .filter((e) => e.type === 'question.requested' && !done.has((e.payload as any).approval_id))
    .map((e) => e.payload as any)
    .filter((p) => repo.getApproval(p.approval_id)?.status === 'pending');
}

// 会话里还在等待处理的审批
export function pendingApprovals(sessionId: string) {
  const events = listEvents(sessionId);
  const decided = new Set(events.filter((e) => e.type === 'approval.decided').map((e) => (e.payload as any).approval_id));
  return events
    .filter((e) => e.type === 'approval.requested' && !decided.has((e.payload as any).approval_id))
    .map((e) => e.payload as any)
    .filter((p) => repo.getApproval(p.approval_id)?.status === 'pending');
}
