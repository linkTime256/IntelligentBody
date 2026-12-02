// 会话、Run、审批、文件、记忆、设置、审计的数据访问
import type { DeliveredFile, MemoryFile, RunStatus, SessionSummary, Settings } from '../../../../packages/contracts/src/index.ts';
import { config } from '../config.ts';
import { db, newId, now, tx } from './db.ts';
import { appendEvent } from './events.ts';
import { open as openSecret, seal as sealSecret } from './vault.ts';
import './users.ts'; // 先完成用户表与记忆表的结构迁移

// ---------- 会话 ----------
export function createSession(title = '新任务', userId = 'me'): SessionSummary {
  const id = newId('ses');
  const t = now();
  db.prepare('INSERT INTO sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, userId, title, t, t);
  return { id, title, status: 'idle', created_at: t, updated_at: t, user_id: userId };
}

const SESSION_COLS = `s.id, s.title, s.created_at, s.updated_at, s.user_id, s.archived,
  (SELECT status FROM runs r WHERE r.session_id = s.id ORDER BY r.created_at DESC LIMIT 1) AS status,
  (SELECT display_name FROM users u WHERE u.id = s.user_id) AS owner_name`;

// userId 为 null 时列出所有人的（管理员查看全部）
export function listSessions(userId: string | null = null, q = ''): SessionSummary[] {
  const where = ['s.archived = 0'];
  const args: string[] = [];
  if (userId) {
    where.push('s.user_id = ?');
    args.push(userId);
  }
  if (q.trim()) {
    where.push('s.title LIKE ?');
    args.push(`%${q.trim()}%`);
  }
  const rows = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE ${where.join(' AND ')} ORDER BY s.updated_at DESC LIMIT 300`).all(...args) as any[];
  return rows.map((r) => ({ ...r, status: r.status ?? 'idle', archived: undefined }));
}

export function getSession(id: string): (SessionSummary & { archived: boolean }) | undefined {
  const r = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE s.id = ?`).get(id) as any;
  return r ? { ...r, status: r.status ?? 'idle', archived: !!r.archived } : undefined;
}

export const sessionOwner = (id: string) => (db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(id) as { user_id: string } | undefined)?.user_id ?? 'me';

export function renameSession(id: string, title: string) {
  db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?').run(title.slice(0, 80), now(), id);
}

export function archiveSession(id: string) {
  db.prepare('UPDATE sessions SET archived = 1 WHERE id = ?').run(id);
}

// ---------- Run ----------
export type RunRow = { id: string; session_id: string; status: RunStatus; steps: number; error: string | null };

export function activeRun(sessionId: string): RunRow | undefined {
  return db
    .prepare(`SELECT id, session_id, status, steps, error FROM runs WHERE session_id = ? AND status IN ('queued','running','waiting_approval') ORDER BY created_at DESC LIMIT 1`)
    .get(sessionId) as RunRow | undefined;
}

export function createRun(sessionId: string): RunRow {
  const id = newId('run');
  const t = now();
  db.prepare(`INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)`).run(id, sessionId, t, t);
  appendEvent(sessionId, id, 'run.status_changed', { status: 'queued' });
  return { id, session_id: sessionId, status: 'queued', steps: 0, error: null };
}

export function setRunStatus(runId: string, status: RunStatus, reason?: string) {
  const run = db.prepare('SELECT session_id, status FROM runs WHERE id = ?').get(runId) as { session_id: string; status: string } | undefined;
  if (!run || run.status === status) return;
  const release = status !== 'running';
  db.prepare(`UPDATE runs SET status = ?, error = ?, updated_at = ?${release ? ', lease_owner = NULL, lease_until = NULL' : ''} WHERE id = ?`).run(
    status,
    status === 'failed' ? (reason ?? null) : null,
    now(),
    runId,
  );
  appendEvent(run.session_id, runId, 'run.status_changed', { status, reason });
}

export function getRun(runId: string): RunRow | undefined {
  return db.prepare('SELECT id, session_id, status, steps, error FROM runs WHERE id = ?').get(runId) as RunRow | undefined;
}

export function bumpSteps(runId: string): number {
  db.prepare('UPDATE runs SET steps = steps + 1, updated_at = ? WHERE id = ?').run(now(), runId);
  return (db.prepare('SELECT steps FROM runs WHERE id = ?').get(runId) as { steps: number }).steps;
}

export function addRunTokens(runId: string, tokens: number): number {
  const n = Math.max(0, Math.round(tokens));
  if (n > 0) db.prepare('UPDATE runs SET tokens_used = COALESCE(tokens_used, 0) + ?, updated_at = ? WHERE id = ?').run(n, now(), runId);
  return (db.prepare('SELECT COALESCE(tokens_used, 0) AS t FROM runs WHERE id = ?').get(runId) as { t: number } | undefined)?.t ?? 0;
}

export function getRunTokens(runId: string): number {
  return (db.prepare('SELECT COALESCE(tokens_used, 0) AS t FROM runs WHERE id = ?').get(runId) as { t: number } | undefined)?.t ?? 0;
}

// 领取一个可执行的 Run：排队中的，或租约已过期的（原 worker 崩溃）
export function claimRun(workerId: string): RunRow | undefined {
  return tx(() => {
    const t = Date.now();
    const row = db
      .prepare(`SELECT id FROM runs WHERE status = 'queued' OR (status = 'running' AND lease_until < ?) ORDER BY created_at ASC LIMIT 1`)
      .get(t) as { id: string } | undefined;
    if (!row) return undefined;
    db.prepare(`UPDATE runs SET status = 'running', lease_owner = ?, lease_until = ?, updated_at = ? WHERE id = ?`).run(workerId, t + config.run.leaseMs, now(), row.id);
    return db.prepare('SELECT id, session_id, status, steps, error FROM runs WHERE id = ?').get(row.id) as RunRow;
  });
}

export function renewLease(runId: string, workerId: string) {
  db.prepare('UPDATE runs SET lease_until = ? WHERE id = ? AND lease_owner = ?').run(Date.now() + config.run.leaseMs, runId, workerId);
}

// ---------- 审批 ----------
export function createApproval(runId: string, sessionId: string, toolUseId: string): string {
  const id = newId('apr');
  db.prepare(`INSERT INTO approvals (id, run_id, session_id, tool_use_id, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`).run(id, runId, sessionId, toolUseId, now());
  return id;
}

export function getApproval(id: string) {
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
    | { id: string; run_id: string; session_id: string; tool_use_id: string; status: 'pending' | 'approved' | 'rejected'; answer: string | null }
    | undefined;
}

export function answerApproval(id: string, answer: unknown) {
  db.prepare("UPDATE approvals SET status = 'approved', answer = ?, decided_at = ? WHERE id = ?").run(JSON.stringify(answer), now(), id);
}

export function decideApproval(id: string, decision: 'approve' | 'reject') {
  db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?').run(decision === 'approve' ? 'approved' : 'rejected', now(), id);
}

export function approvalForTool(runId: string, toolUseId: string) {
  return db.prepare('SELECT * FROM approvals WHERE run_id = ? AND tool_use_id = ? ORDER BY created_at DESC LIMIT 1').get(runId, toolUseId) as
    | { id: string; status: 'pending' | 'approved' | 'rejected'; answer: string | null }
    | undefined;
}

// ---------- 交付文件 ----------
export function addFile(sessionId: string, name: string, filePath: string, size: number): DeliveredFile {
  const id = newId('file');
  const t = now();
  db.prepare('INSERT INTO files (id, session_id, name, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, sessionId, name, filePath, size, t);
  return { id, name, path: filePath, size, created_at: t };
}

export function getFile(id: string) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id) as (DeliveredFile & { session_id: string }) | undefined;
}

export function listFiles(sessionId: string): DeliveredFile[] {
  return db.prepare('SELECT id, name, path, size, created_at FROM files WHERE session_id = ? ORDER BY created_at DESC').all(sessionId) as any[];
}

// ---------- 记忆 ----------
export function listMemory(userId: string): MemoryFile[] {
  return db.prepare('SELECT path, content, version, updated_at FROM memory_files WHERE user_id = ? ORDER BY path').all(userId) as any[];
}

export function readMemory(userId: string, p: string): MemoryFile | undefined {
  return db.prepare('SELECT path, content, version, updated_at FROM memory_files WHERE user_id = ? AND path = ?').get(userId, p) as any;
}

export class VersionConflict extends Error {
  constructor(public current?: MemoryFile) {
    super('version conflict');
  }
}

// 乐观锁写入：ifVersion = 0 表示新建
export function writeMemory(userId: string, p: string, content: string, ifVersion: number | undefined, actor: string): MemoryFile {
  return tx(() => {
    const cur = readMemory(userId, p);
    if (ifVersion !== undefined && (cur?.version ?? 0) !== ifVersion) throw new VersionConflict(cur);
    const version = (cur?.version ?? 0) + 1;
    const t = now();
    db.prepare(
      'INSERT INTO memory_files (user_id, path, content, version, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, path) DO UPDATE SET content = excluded.content, version = excluded.version, updated_at = excluded.updated_at',
    ).run(userId, p, content, version, t);
    db.prepare('INSERT INTO memory_versions (user_id, path, version, content, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, p, version, content, actor, t);
    return { path: p, content, version, updated_at: t };
  });
}

export function deleteMemory(userId: string, p: string) {
  db.prepare('DELETE FROM memory_files WHERE user_id = ? AND path = ?').run(userId, p);
}

// ---------- 设置 ----------
const SECRET_SETTING_KEYS = new Set(['anthropic_api_key', 'openai_api_key']);

function decodeSetting(key: string, raw: string): unknown {
  const parsed = JSON.parse(raw);
  if (SECRET_SETTING_KEYS.has(key) && typeof parsed === 'string' && parsed.startsWith('v1:')) {
    try {
      const unwrapped = openSecret<{ v?: string }>(parsed);
      return typeof unwrapped?.v === 'string' ? unwrapped.v : '';
    } catch {
      return '';
    }
  }
  return parsed;
}

export function getSettings(): Settings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const saved = Object.fromEntries(rows.map((r) => [r.key, decodeSetting(r.key, r.value)]));
  return { ...config.modelDefaults, memory_enabled: true, ...saved } as Settings;
}

export function saveSettings(patch: Partial<Settings>) {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const stored = SECRET_SETTING_KEYS.has(k) && typeof v === 'string' && v ? sealSecret({ v }) : v;
    stmt.run(k, JSON.stringify(stored));
  }
}

// ---------- 桌面操作员 / 微信准备态持久化 ----------
export function saveOperatorOp(id: string, kind: string, sessionId: string, data: unknown, updatedAt = Date.now()) {
  db.prepare(
    'INSERT INTO operator_ops (id, kind, session_id, data_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at',
  ).run(id, kind, sessionId, JSON.stringify(data), updatedAt);
}

export function loadOperatorOp<T>(id: string, kind?: string): T | undefined {
  const r = (kind
    ? db.prepare('SELECT data_json FROM operator_ops WHERE id = ? AND kind = ?').get(id, kind)
    : db.prepare('SELECT data_json FROM operator_ops WHERE id = ?').get(id)) as { data_json: string } | undefined;
  if (!r) return undefined;
  try {
    return JSON.parse(r.data_json) as T;
  } catch {
    return undefined;
  }
}

export function deleteOperatorOp(id: string) {
  db.prepare('DELETE FROM operator_ops WHERE id = ?').run(id);
}

export function pruneOperatorOps(cutoffMs: number) {
  db.prepare('DELETE FROM operator_ops WHERE updated_at < ?').run(cutoffMs);
}

// ---------- 审计（只追加） ----------
export function audit(e: { session_id: string; run_id: string; tool: string; input: unknown; decision: string; ok?: boolean; ms?: number; actor?: string }) {
  db.prepare('INSERT INTO audit_logs (session_id, run_id, tool, input, decision, ok, ms, created_at, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    e.session_id,
    e.run_id,
    e.tool,
    JSON.stringify(e.input).slice(0, 4000),
    e.decision,
    e.ok === undefined ? null : e.ok ? 1 : 0,
    e.ms ?? null,
    now(),
    e.actor ?? null,
  );
}

export function listAudit(opts: { limit?: number; before?: number; q?: string; decision?: string } = {}) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.before) {
    where.push('a.id < ?');
    args.push(opts.before);
  }
  if (opts.decision) {
    where.push('a.decision = ?');
    args.push(opts.decision);
  }
  if (opts.q) {
    where.push('(a.tool LIKE ? OR a.input LIKE ? OR s.title LIKE ?)');
    args.push(`%${opts.q}%`, `%${opts.q}%`, `%${opts.q}%`);
  }
  args.push(Math.min(opts.limit ?? 100, 500));
  return db
    .prepare(
      `SELECT a.*, s.title AS session_title, u.display_name AS owner_name FROM audit_logs a
       LEFT JOIN sessions s ON s.id = a.session_id LEFT JOIN users u ON u.id = s.user_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.id DESC LIMIT ?`,
    )
    .all(...args);
}

// 记忆开关：每个人可以单独开关，没设置过时跟随全局设置
export function memoryEnabled(userId: string) {
  const s = getSettings() as any;
  const own = s[`memory_enabled:${userId}`];
  return own === undefined ? s.memory_enabled !== false : !!own;
}
