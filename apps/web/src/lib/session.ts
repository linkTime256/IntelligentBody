// 事件 → 界面状态。纯函数，便于测试和回放。
import { TOOL_TITLES, type ContentBlock, type PlanItem, type RiskLevel, type RunStatus, type SessionEvent } from '../../../../packages/contracts/src/index.ts';

export type StepStatus = 'queued' | 'running' | 'ok' | 'error' | 'waiting' | 'rejected';

export type Part =
  | { kind: 'text'; text: string }
  | { kind: 'step'; id: string; name: string; title: string; status: StepStatus; input: Record<string, unknown>; output?: string; ms?: number; at: string; progress?: { text: string; image?: string; at: string }[] }
  | { kind: 'approval'; id: string; toolUseId: string; title: string; summary: string; risk: RiskLevel; decision: 'pending' | 'approve' | 'reject'; scope?: 'once' | 'session'; image?: string }
  | { kind: 'pick'; id: string; toolUseId: string; title: string; note?: string; source?: string; columns: string[]; rows: string[][]; total: number; multiple: boolean; preselect: 'all' | 'none'; state: 'pending' | 'answered' | 'cancelled'; chosen: number[] }
  | { kind: 'file'; id: string; name: string; size: number }
  | { kind: 'memory'; summary: string; path: string };

export type Item =
  | { kind: 'user'; seq: number; text: string; at: string; source?: string; files: { name: string; path: string; size: number }[] }
  | { kind: 'agent'; seq: number; parts: Part[]; at: string }
  | { kind: 'upload'; seq: number; name: string; path: string; size: number; at: string };

export type View = {
  items: Item[];
  plan: PlanItem[];
  status: RunStatus | 'idle';
  lastSeq: number;
  streaming: string; // 正在流式输出的文字
};

export const emptyView = (): View => ({ items: [], plan: [], status: 'idle', lastSeq: 0, streaming: '' });

// 这些工具的过程不在工作日志里单独显示
const HIDDEN = new Set(['update_plan', 'memory_write']);

function agentTurn(v: View, seq: number, at = ''): Extract<Item, { kind: 'agent' }> {
  const last = v.items.at(-1);
  if (last?.kind === 'agent') return last;
  const t: Item = { kind: 'agent', seq, parts: [], at };
  v.items.push(t);
  return t;
}

function findStep(v: View, id: string) {
  for (let i = v.items.length - 1; i >= 0; i--) {
    const it = v.items[i];
    if (it.kind !== 'agent') continue;
    const p = it.parts.find((x) => x.kind === 'step' && x.id === id);
    if (p) return { turn: it, step: p as Extract<Part, { kind: 'step' }> };
  }
  return undefined;
}

export function apply(prev: View, e: SessionEvent): View {
  if (e.seq <= prev.lastSeq) return prev;
  const v: View = { ...prev, items: prev.items.map((it) => (it.kind === 'agent' ? { ...it, parts: [...it.parts] } : it)), lastSeq: e.seq };
  const p = e.payload as any;
  switch (e.type) {
    case 'message.user': {
      // 紧挨在前面的上传记录并入这条交办
      const files: { name: string; path: string; size: number }[] = [];
      while (v.items.at(-1)?.kind === 'upload') {
        const u = v.items.pop() as Extract<Item, { kind: 'upload' }>;
        files.unshift({ name: u.name, path: u.path, size: u.size });
      }
      v.items.push({ kind: 'user', seq: e.seq, text: p.text, at: e.created_at, source: p.source, files });
      break;
    }
    case 'file.uploaded':
      v.items.push({ kind: 'upload', seq: e.seq, name: p.name, path: p.path, size: p.size, at: e.created_at });
      break;
    case 'message.assistant': {
      v.streaming = '';
      const turn = agentTurn(v, e.seq, e.created_at);
      for (const b of p.content as ContentBlock[]) {
        if (b.type === 'text' && b.text.trim()) turn.parts.push({ kind: 'text', text: b.text });
        if (b.type === 'tool_use' && !HIDDEN.has(b.name))
          turn.parts.push({ kind: 'step', id: b.id, name: b.name, title: TOOL_TITLES[b.name] ?? b.name, status: 'queued', input: b.input, at: e.created_at });
      }
      break;
    }
    case 'tool_call.started': {
      const f = findStep(v, p.tool_use_id);
      if (f) Object.assign(f.step, { title: p.title, status: 'running', at: e.created_at });
      break;
    }
    case 'tool_call.progress': {
      const f = findStep(v, p.tool_use_id);
      if (f) f.step.progress = [...(f.step.progress ?? []), { text: p.text, image: p.image, at: e.created_at }];
      break;
    }
    case 'tool_call.finished': {
      const f = findStep(v, p.tool_use_id);
      if (f) Object.assign(f.step, { status: f.step.status === 'rejected' ? 'rejected' : p.ok ? 'ok' : 'error', output: p.output, ms: p.ms });
      break;
    }
    case 'approval.requested': {
      const turn = agentTurn(v, e.seq, e.created_at);
      const f = findStep(v, p.tool_use_id);
      if (f) Object.assign(f.step, { status: 'waiting', title: p.title });
      turn.parts.push({ kind: 'approval', id: p.approval_id, toolUseId: p.tool_use_id, title: p.title, summary: p.summary, risk: p.risk, decision: 'pending', image: p.image });
      break;
    }
    case 'question.requested': {
      const turn = agentTurn(v, e.seq, e.created_at);
      const f = findStep(v, p.tool_use_id);
      if (f) Object.assign(f.step, { status: 'waiting', title: p.title });
      turn.parts.push({ kind: 'pick', id: p.approval_id, toolUseId: p.tool_use_id, title: p.title, note: p.note, source: p.source, columns: p.columns, rows: p.rows, total: p.total, multiple: p.multiple, preselect: p.preselect, state: 'pending', chosen: [] });
      break;
    }
    case 'question.answered': {
      for (const it of v.items)
        if (it.kind === 'agent') it.parts = it.parts.map((x) => (x.kind === 'pick' && x.id === p.approval_id ? { ...x, state: p.cancelled ? 'cancelled' : 'answered', chosen: p.rows ?? [] } : x));
      const f = findStep(v, p.tool_use_id);
      if (f) f.step.status = p.cancelled ? 'rejected' : 'queued';
      break;
    }
    case 'approval.decided': {
      for (const it of v.items)
        if (it.kind === 'agent') it.parts = it.parts.map((x) => (x.kind === 'approval' && x.id === p.approval_id ? { ...x, decision: p.decision, scope: p.scope } : x));
      const f = findStep(v, p.tool_use_id);
      if (f) f.step.status = p.decision === 'approve' ? 'queued' : 'rejected';
      break;
    }
    case 'file.delivered':
      agentTurn(v, e.seq).parts.push({ kind: 'file', id: p.file_id, name: p.name, size: p.size });
      break;
    case 'memory.saved':
      agentTurn(v, e.seq).parts.push({ kind: 'memory', summary: p.summary, path: p.path });
      break;
    case 'plan.updated':
      v.plan = p.items;
      break;
    case 'run.status_changed':
      v.status = p.status;
      if (p.status !== 'running') v.streaming = '';
      break;
  }
  return v;
}

export const isBusy = (s: View['status']) => s === 'queued' || s === 'running';

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatMs(ms?: number) {
  if (ms === undefined) return '';
  if (ms < 1000) return `${Math.max(ms, 1) < 100 ? '<0.1' : (ms / 1000).toFixed(1)} 秒`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

export const hhmm = (iso: string) => (iso ? new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
