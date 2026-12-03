// 执行节点调度：节点程序装在内网电脑或装有桌面软件的 Windows 电脑上，主动连到平台（只需要能访问平台，不需要开放端口）。
// 平台把作业放进队列，节点长轮询领取、执行、回传结果。
import crypto from 'node:crypto';
import { db, newId, now } from '../store/db.ts';
import { getIntegration, getSecrets, listIntegrations, saveIntegration, type Integration } from '../store/integrations.ts';
import { safeEqual } from '../integrations/im/crypto.ts';

export type NodeCfg = { allow: NodeJobKind[]; hostname?: string; platform?: string; version?: string; last_seen?: string; agent_allow?: string[]; description?: string; access?: 'all' | 'admin' | string[] };
export type NodeJobKind = 'http' | 'shell' | 'ui' | 'file_put' | 'file_get' | 'screenshot' | 'browser';
export const JOB_LABEL: Record<NodeJobKind, string> = { http: '代发内网请求', shell: '执行命令', ui: '操作桌面软件界面', file_put: '把文件放到这台电脑', file_get: '从这台电脑取文件', screenshot: '截屏', browser: '操作浏览器' };

const waiters = new Map<string, (r: { ok: boolean; result: any }) => void>();
const pollers = new Map<string, () => void>(); // 节点正在等待作业时，有新作业立即唤醒
const lastSeen = new Map<string, number>();

export const listNodes = () => listIntegrations('node') as Integration<NodeCfg>[];

export function nodeOnline(id: string) {
  return Date.now() - (lastSeen.get(id) ?? 0) < 60_000;
}

export function createNode(name: string, allow: NodeJobKind[], description?: string) {
  const token = `zqn_${crypto.randomBytes(24).toString('base64url')}`;
  const n = saveIntegration({ type: 'node', name, config: { allow, description }, secrets: { token } });
  return { node: n, token };
}

export function rotateToken(id: string) {
  const n = getIntegration(id);
  if (!n) throw new Error('节点不存在');
  const token = `zqn_${crypto.randomBytes(24).toString('base64url')}`;
  saveIntegration({ id, type: 'node', name: n.name, secrets: { token } });
  return token;
}

export function authNode(header: string | undefined): Integration<NodeCfg> | null {
  const token = String(header ?? '').replace(/^Bearer\s+/i, '');
  if (!token.startsWith('zqn_')) return null;
  for (const n of listNodes()) if (n.enabled && safeEqual(getSecrets(n.id).token ?? '', token)) return n;
  return null;
}

export function findNode(nameOrId: string): Integration<NodeCfg> | undefined {
  const all = listNodes().filter((n) => n.enabled);
  return all.find((n) => n.id === nameOrId || n.name === nameOrId) ?? all.find((n) => n.name.includes(nameOrId));
}

// ---------- 平台侧：下发作业并等待结果 ----------
export async function runJob(nodeId: string, kind: NodeJobKind, payload: unknown, timeoutMs = 120_000): Promise<any> {
  const node = getIntegration(nodeId) as Integration<NodeCfg> | undefined;
  if (!node || !node.enabled) throw new Error('执行节点不存在或已停用');
  if (!node.config.allow?.includes(kind)) throw new Error(`节点「${node.name}」没有开启「${JOB_LABEL[kind]}」权限（在「连接 → 执行节点」里设置）`);
  if (node.config.agent_allow && !node.config.agent_allow.includes(kind)) throw new Error(`节点「${node.name}」所在电脑没有允许「${JOB_LABEL[kind]}」（启动节点时的 --allow 参数）`);
  if (!nodeOnline(nodeId)) throw new Error(`节点「${node.name}」不在线。请确认那台电脑开着，并且节点程序在运行`);
  const id = newId('job');
  db.prepare("INSERT INTO node_jobs (id, node_id, kind, payload, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)").run(id, nodeId, kind, JSON.stringify(payload), now(), now());
  pollers.get(nodeId)?.();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      db.prepare("UPDATE node_jobs SET status = 'expired', updated_at = ? WHERE id = ? AND status IN ('queued','sent')").run(now(), id);
      reject(new Error(`节点「${node.name}」在 ${Math.round(timeoutMs / 1000)} 秒内没有完成`));
    }, timeoutMs);
    waiters.set(id, (r) => {
      clearTimeout(timer);
      waiters.delete(id);
      if (r.ok) resolve(r.result);
      else reject(new Error(String(r.result?.error ?? r.result ?? '节点执行失败')));
    });
  });
}

export const nodeHttp = (nodeId: string, req: { method: string; url: string; headers: Record<string, string>; body?: string }, timeoutMs: number) =>
  runJob(nodeId, 'http', req, timeoutMs) as Promise<{ status: number; headers: Record<string, string>; body: string }>;

// ---------- 节点侧接口 ----------
export async function poll(node: Integration<NodeCfg>, info: Partial<NodeCfg>, waitMs = 25_000) {
  lastSeen.set(node.id, Date.now());
  if (info.hostname || info.version) {
    const changed = info.hostname !== node.config.hostname || info.version !== node.config.version || JSON.stringify(info.agent_allow) !== JSON.stringify(node.config.agent_allow);
    if (changed) saveIntegration({ id: node.id, type: 'node', name: node.name, config: { ...node.config, hostname: info.hostname, platform: info.platform, version: info.version, agent_allow: info.agent_allow } });
  }
  const take = () => {
    const job = db.prepare("SELECT id, kind, payload FROM node_jobs WHERE node_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1").get(node.id) as any;
    if (!job) return null;
    db.prepare("UPDATE node_jobs SET status = 'sent', updated_at = ? WHERE id = ?").run(now(), job.id);
    return { id: job.id, kind: job.kind, payload: JSON.parse(job.payload) };
  };
  const job = take();
  if (job) return job;
  await new Promise<void>((r) => {
    const t = setTimeout(r, waitMs);
    pollers.set(node.id, () => {
      clearTimeout(t);
      r();
    });
  });
  pollers.delete(node.id);
  lastSeen.set(node.id, Date.now());
  return take();
}

export function complete(node: Integration<NodeCfg>, jobId: string, ok: boolean, result: unknown) {
  const job = db.prepare('SELECT node_id, status FROM node_jobs WHERE id = ?').get(jobId) as any;
  if (!job || job.node_id !== node.id) throw new Error('作业不存在');
  db.prepare('UPDATE node_jobs SET status = ?, result = ?, updated_at = ? WHERE id = ?').run(ok ? 'done' : 'failed', JSON.stringify(result).slice(0, 200_000), now(), jobId);
  waiters.get(jobId)?.({ ok, result });
}

export function recentJobs(nodeId: string) {
  return db.prepare('SELECT id, kind, status, created_at, updated_at FROM node_jobs WHERE node_id = ? ORDER BY created_at DESC LIMIT 20').all(nodeId);
}
