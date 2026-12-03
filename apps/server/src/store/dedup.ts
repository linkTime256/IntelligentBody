// 录入查重台账：防止界面自动化重试或二次执行时向 ERP 重复录入同一工单/发票
import { db, now } from './db.ts';

export type LedgerEntry = { dedup_key: string; system: string; summary: string; ref_no: string | null; session_id: string | null; created_at: string };

const makeKey = (system: string, bizId: string) => `${system.trim().toLowerCase()}::${bizId.trim().toLowerCase()}`;

export function checkSubmission(system: string, bizId: string): LedgerEntry | undefined {
  return db.prepare('SELECT * FROM submission_ledger WHERE dedup_key = ?').get(makeKey(system, bizId)) as LedgerEntry | undefined;
}

export function recordSubmission(input: { system: string; bizId: string; summary: string; refNo?: string; sessionId?: string }): LedgerEntry {
  const key = makeKey(input.system, input.bizId);
  const t = now();
  db.prepare(
    'INSERT INTO submission_ledger (dedup_key, system, summary, ref_no, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(dedup_key) DO UPDATE SET ref_no = COALESCE(excluded.ref_no, submission_ledger.ref_no), summary = excluded.summary',
  ).run(key, input.system.trim(), input.summary.trim().slice(0, 300), input.refNo?.trim() || null, input.sessionId ?? null, t);
  return db.prepare('SELECT * FROM submission_ledger WHERE dedup_key = ?').get(key) as LedgerEntry;
}
