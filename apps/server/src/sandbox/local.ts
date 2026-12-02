// 本机驱动：工作区是本机目录，命令在本机子进程里执行。
// 已做的限制：环境变量白名单、工作区路径限制、超时结束整个进程树、出口代理（建议性）。
// 没有隔离：命令以服务进程的账号权限运行，可以读写整个硬盘。只适合自己开发和试用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import { startLocalProxy } from './egress.ts';
import { dirSize, hostList, resolveIn, runProcess, sandboxEnv, workspaceRoot } from './policy.ts';
import type { SandboxDriver } from './types.ts';

export class LocalDriver implements SandboxDriver {
  readonly name = 'local' as const;
  isolation() {
    return 'none' as const;
  }
  hostWorkspace = workspaceRoot;

  describe() {
    const isWin = process.platform === 'win32';
    const net = config.sandbox.network === 'none' ? '不能联网' : config.sandbox.network === 'proxy' ? '联网需经出口代理，只能访问白名单里的域名（如 npm、PyPI 镜像）' : '可以联网';
    return `操作系统：${isWin ? 'Windows（命令用 cmd 语法执行）' : os.type()}；工作目录就是当前会话的工作区；${net}；可用程序取决于本机安装情况。`;
  }

  async exec(sid: string, command: string, signal?: AbortSignal) {
    const ws = workspaceRoot(sid);
    const extra: Record<string, string> = {};
    const proxy = startLocalProxy();
    if (proxy) Object.assign(extra, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '', npm_config_proxy: proxy, npm_config_https_proxy: proxy });
    // Windows 的 cmd 默认用 GBK 输出中文，先切到 UTF-8，否则结果是乱码
    const cmd = process.platform === 'win32' ? `chcp 65001 >nul & ${command}` : command;
    return runProcess(cmd, [], { cwd: ws, env: sandboxEnv(ws, { PYTHONUTF8: '1', ...extra }), shell: true, signal });
  }

  async readFile(sid: string, rel: string) {
    const full = resolveIn(workspaceRoot(sid), rel);
    return fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full) : null;
  }
  async writeFile(sid: string, rel: string, data: Buffer | string) {
    const full = resolveIn(workspaceRoot(sid), rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }
  async list(sid: string, rel: string) {
    return hostList(workspaceRoot(sid), rel);
  }
  async usageBytes(sid: string) {
    return dirSize(workspaceRoot(sid));
  }
  async state() {
    return 'running' as const;
  }
  async hibernate() {}
  async destroy(sid: string) {
    fs.rmSync(workspaceRoot(sid), { recursive: true, force: true });
  }
}
