// 沙箱的通用安全策略：环境变量白名单、路径限制、进程树终止、输出截断、工作区大小统计
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Entry, ExecResult } from './types.ts';

// ---------- 环境变量白名单 ----------
// 服务进程里有模型密钥等敏感变量，命令只能拿到下面这些，其余一律不传。
const PASS_THROUGH = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];

export function sandboxEnv(workspace: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_THROUGH) if (process.env[k]) env[k] = process.env[k]!;
  const home = path.join(workspace, '.home');
  fs.mkdirSync(home, { recursive: true });
  const tmp = path.join(workspace, '.tmp');
  fs.mkdirSync(tmp, { recursive: true });
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    npm_config_cache: path.join(home, '.npm'),
    PIP_CACHE_DIR: path.join(home, '.cache', 'pip'),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUSERBASE: path.join(home, '.local'),
  });
  return { ...env, ...extra };
}

// ---------- 路径限制 ----------
export function resolveIn(root: string, rel: string): string {
  const cleaned = String(rel || '.').replace(/^\/workspace\/?/, '').replace(/^[/\\]+/, '');
  const full = path.resolve(root, cleaned);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('路径超出了工作区范围');
  // 防止通过符号链接跳出工作区
  if (fs.existsSync(full)) {
    const real = fs.realpathSync(full);
    const realRoot = fs.realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error('路径通过链接指向了工作区之外');
  }
  return full;
}

// ---------- 进程 ----------
// 结束整个进程树：Windows 用 taskkill /T，其他系统按进程组结束
export function killTree(child: ChildProcess) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export function clipOutput(s: string, max = config.sandbox.maxOutputChars) {
  return s.length <= max ? s : s.slice(0, max / 2) + `\n…（输出过长，已省略 ${s.length - max} 个字符）…\n` + s.slice(-max / 2);
}

export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; shell?: boolean; signal?: AbortSignal; timeoutMs?: number; onTimeout?: () => void },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, shell: opts.shell, windowsHide: true, detached: process.platform !== 'win32' });
    const onData = (d: Buffer) => {
      if (output.length < config.sandbox.maxOutputChars * 2) output += d.toString('utf8');
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      opts.onTimeout?.();
      killTree(child);
    }, opts.timeoutMs ?? config.sandbox.commandTimeoutMs);
    opts.signal?.addEventListener('abort', () => killTree(child));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, output: clipOutput(output), timedOut });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, output: String(e), timedOut: false });
    });
  });
}

// ---------- 宿主机工作区上的文件操作（本机与 Docker 驱动共用） ----------
const SKIP = new Set(['node_modules', '.home', '.tmp', '.git', '__pycache__']);

export function hostList(root: string, rel: string): Entry[] {
  const base = resolveIn(root, rel);
  if (!fs.existsSync(base)) return [];
  const out: Entry[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= 300 || SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const relPath = path.relative(base, full).replace(/\\/g, '/');
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        out.push({ path: relPath, dir: true, size: 0 });
        if (depth < 3) walk(full, depth + 1);
      } else out.push({ path: relPath, dir: false, size: fs.statSync(full).size });
    }
  };
  walk(base, 0);
  return out;
}

export function dirSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else
        try {
          total += fs.statSync(full).size;
        } catch {}
    }
  }
  return total;
}

export function workspaceRoot(sid: string) {
  if (!/^[\w-]+$/.test(sid)) throw new Error('非法会话编号');
  const dir = path.join(config.dataDir, 'workspaces', sid);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
