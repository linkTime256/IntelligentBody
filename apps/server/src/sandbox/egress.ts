// 出口管理：白名单（设置页可改）、白名单文件（供出口代理容器读取）、出网日志、本机模式的进程内代理
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import * as repo from '../store/repo.ts';
// @ts-ignore 纯 JS 模块
import { createEgressProxy } from '../../../../agents/egress-proxy/proxy.mjs';

export const egressDir = path.join(config.dataDir, 'egress');
fs.mkdirSync(egressDir, { recursive: true });
const allowFile = path.join(egressDir, 'allowlist.txt');
const logFile = path.join(egressDir, 'egress.log');

export function getAllowlist(): string[] {
  const saved = repo.getSettings().sandbox_allowlist;
  return Array.isArray(saved) ? saved : config.sandbox.allowlist;
}

export function setAllowlist(list: string[]) {
  const clean = [...new Set(list.map((s) => s.trim().toLowerCase()).filter((s) => /^(\*\.)?[a-z0-9.-]+$|^\*$/.test(s)))];
  repo.saveSettings({ sandbox_allowlist: clean });
  syncAllowlistFile();
  return clean;
}

export function syncAllowlistFile() {
  fs.writeFileSync(allowFile, `# 智能躯体出口白名单（由服务端自动生成，请在网页「设置」里修改）\n${getAllowlist().join('\n')}\n`, 'utf8');
}

export function appendLog(e: Record<string, unknown>) {
  fs.appendFile(logFile, JSON.stringify(e) + '\n', () => {});
}

export function readLogs(limit = 100): Record<string, unknown>[] {
  if (!fs.existsSync(logFile)) return [];
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  return lines
    .slice(-limit)
    .reverse()
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
}

let localProxyStarted = false;
// 本机模式：起一个只监听 127.0.0.1 的代理，并通过 HTTP(S)_PROXY 告诉命令使用它。
// 注意：本机模式无法阻止程序绕过代理直接联网，所以这只是"建议"，真正的强制要用 Docker 模式。
export function startLocalProxy(): string | null {
  if (config.sandbox.network !== 'proxy') return null;
  const url = `http://127.0.0.1:${config.sandbox.proxyPort}`;
  if (!localProxyStarted) {
    localProxyStarted = true;
    createEgressProxy({ getAllowlist, onLog: (e: Record<string, unknown>) => appendLog({ ...e, via: 'local' }) })
      .on('error', (e: Error) => console.error('[egress] 本机出口代理启动失败：', e.message))
      .listen(config.sandbox.proxyPort, '127.0.0.1');
  }
  return url;
}

syncAllowlistFile();
