// 沙箱管理：选择驱动、记录活跃时间、空闲自动休眠、配额检查、快照
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.ts';
import { DockerDriver } from './docker.ts';
import { LocalDriver } from './local.ts';
import { RemoteDriver } from './remote.ts';
import type { SandboxDriver } from './types.ts';

export type { SandboxDriver } from './types.ts';

export const sandbox: SandboxDriver = config.sandbox.driver === 'docker' ? new DockerDriver() : config.sandbox.driver === 'remote' ? new RemoteDriver() : new LocalDriver();

// ---------- 活跃时间与空闲休眠 ----------
const lastActive = new Map<string, number>();
export function touch(sid: string) {
  lastActive.set(sid, Date.now());
}

export function startReaper() {
  const idleMs = config.sandbox.idleMinutes * 60_000;
  setInterval(async () => {
    for (const [sid, t] of lastActive) {
      if (Date.now() - t < idleMs) continue;
      lastActive.delete(sid);
      await sandbox.hibernate(sid).catch(() => {});
      console.log(`[sandbox] 会话 ${sid} 空闲超过 ${config.sandbox.idleMinutes} 分钟，已休眠`);
    }
  }, 60_000).unref();
}

// ---------- 配额 ----------
const usageCache = new Map<string, { at: number; bytes: number }>();
export async function usage(sid: string, fresh = false) {
  const c = usageCache.get(sid);
  if (!fresh && c && Date.now() - c.at < 10_000) return c.bytes;
  const bytes = await sandbox.usageBytes(sid);
  usageCache.set(sid, { at: Date.now(), bytes });
  return bytes;
}
export const quotaBytes = () => config.sandbox.quotaMb * 1024 * 1024;

export async function quotaCheck(sid: string, adding = 0): Promise<string | null> {
  const used = await usage(sid);
  if (used + adding <= quotaBytes()) return null;
  return `工作区已用 ${(used / 1024 / 1024).toFixed(0)} MB，超过了 ${config.sandbox.quotaMb} MB 的配额。请先删除不需要的文件（例如 node_modules、下载的大文件），再继续。`;
}

// ---------- 快照（工作区打包；本机与 Docker 驱动支持） ----------
const run = promisify(execFile);
const snapDir = path.join(config.dataDir, 'snapshots');

export function snapshotsSupported() {
  return !!sandbox.hostWorkspace;
}

export function listSnapshots(sid: string) {
  const dir = path.join(snapDir, sid);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.tgz'))
    .map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size, created_at: fs.statSync(path.join(dir, f)).mtime.toISOString() }))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function createSnapshot(sid: string) {
  if (!sandbox.hostWorkspace) throw new Error('当前沙箱驱动不支持快照');
  const ws = sandbox.hostWorkspace(sid);
  const dir = path.join(snapDir, sid);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.tgz`;
  // 系统自带 tar（Windows 10 及以上也有）；跳过依赖缓存目录
  await run('tar', ['-czf', path.join(dir, name), '--exclude=./.home', '--exclude=./.tmp', '--exclude=./node_modules', '-C', ws, '.'], { windowsHide: true });
  return { name, size: fs.statSync(path.join(dir, name)).size };
}

export async function restoreSnapshot(sid: string, name: string) {
  if (!sandbox.hostWorkspace) throw new Error('当前沙箱驱动不支持快照');
  if (!/^[\w.-]+\.tgz$/.test(name)) throw new Error('快照名称不合法');
  const file = path.join(snapDir, sid, name);
  if (!fs.existsSync(file)) throw new Error('快照不存在');
  const ws = sandbox.hostWorkspace(sid);
  // 恢复前先自动保存一份当前状态，避免误操作
  await createSnapshot(sid);
  for (const e of fs.readdirSync(ws)) if (!['.home', '.tmp'].includes(e)) fs.rmSync(path.join(ws, e), { recursive: true, force: true });
  await run('tar', ['-xzf', file, '-C', ws], { windowsHide: true });
  usageCache.delete(sid);
}

export function securityWarnings(): string[] {
  const w: string[] = [];
  if (sandbox.isolation() === 'none') w.push('当前是本机模式：命令直接在服务器上以服务账号运行，没有隔离，只适合自己试用。');
  if (config.sandbox.network === 'open') w.push('沙箱网络未加限制，可以访问任何网站。');
  if (sandbox.isolation() === 'none' && config.sandbox.network === 'proxy') w.push('本机模式下出口代理只是建议性的，程序可以绕过它直接联网。');
  if (config.sandbox.driver === 'docker' && !config.sandbox.runtime) w.push('Docker 默认运行时与宿主机共享内核；对外提供服务时建议设置 SANDBOX_RUNTIME=runsc（gVisor）或 kata-runtime。');
  return w;
}
