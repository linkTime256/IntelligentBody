// 事件存储：先写库，再广播。事件日志是唯一的事实来源。
import { EventEmitter } from 'node:events';
import type { EventPayloads, EventType, LiveDelta, SessionEvent } from '../../../../packages/contracts/src/index.ts';
import { db, now, tx } from './db.ts';

// 实时广播总线（开发版为进程内；多实例部署时替换为 Redis Pub/Sub）
export const bus = new EventEmitter();
bus.setMaxListeners(1000);

const insert = db.prepare('INSERT INTO events (session_id, seq, run_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const maxSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE session_id = ?');
const touch = db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');

export function appendEvent<T extends EventType>(sessionId: string, runId: string | null, type: T, payload: EventPayloads[T]): SessionEvent<T> {
  const ev = tx(() => {
    const seq = (maxSeq.get(sessionId) as { m: number }).m + 1;
    const created_at = now();
    insert.run(sessionId, seq, runId, type, JSON.stringify(payload), created_at);
    touch.run(created_at, sessionId);
    return { seq, session_id: sessionId, run_id: runId, type, payload, created_at } as SessionEvent<T>;
  });
  bus.emit(`session:${sessionId}`, { kind: 'event', event: ev });
  bus.emit('session-list', { session_id: sessionId });
  bus.emit('event', ev); // 全局订阅：IM 推送、定时任务等
  return ev;
}

// 流式增量只广播，不落库；断线后由完整的 message.assistant 事件覆盖
export function emitLive(sessionId: string, delta: LiveDelta) {
  bus.emit(`session:${sessionId}`, { kind: 'live', delta });
}

const listSince = db.prepare('SELECT seq, session_id, run_id, type, payload, created_at FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?');

export function listEvents(sessionId: string, sinceSeq = 0, limit = 5000): SessionEvent[] {
  return (listSince.all(sessionId, sinceSeq, limit) as any[]).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
}
