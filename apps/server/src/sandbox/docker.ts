// Docker 驱动：每个会话一个常驻容器（装好的依赖会保留），空闲自动休眠、用时自动唤醒。
// 加固：普通用户运行、去掉全部 Linux 能力、禁止提权、限制进程数 / 内存 / CPU、根文件系统只读、
// /tmp 用内存盘、只挂载当前会话工作区；可选 gVisor（runsc）或 Kata（kata-runtime）运行时获得更强隔离。
// 网络：proxy 模式下容器只接入一个没有外网的内部网络，唯一的出口是 zq-egress 代理容器（按白名单放行）。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.ts';
import { egressDir, syncAllowlistFile } from './egress.ts';
import { dirSize, hostList, resolveIn, runProcess, workspaceRoot } from './policy.ts';
import type { SandboxDriver, SandboxState } from './types.ts';

const run = promisify(execFile);
const docker = async (...args: string[]) => (await run('docker', args, { windowsHide: true, maxBuffer: 10 * 1024 * 1024 })).stdout.trim();
const INTERNAL_NET = 'zq-internal';
const EGRESS = 'zq-egress';
const name = (sid: string) => `zq-${sid}`.toLowerCase();
// 应用在容器里运行时，挂载要用宿主机上的路径
const hostPath = (p: string) => {
  const host = config.sandbox.hostDataDir;
  if (!host) return p;
  const rel = path.relative(path.resolve(config.dataDir), path.resolve(p));
  return rel.startsWith('..') ? p : path.posix.join(host.replace(/\\/g, '/'), rel.split(path.sep).join('/'));
};

export class DockerDriver implements SandboxDriver {
  readonly name = 'docker' as const;
  private starting = new Map<string, Promise<void>>();
  hostWorkspace = workspaceRoot;

  isolation() {
    return config.sandbox.runtime ? ('vm' as const) : ('container' as const);
  }

  describe() {
    const net =
      config.sandbox.network === 'none'
        ? '不能联网'
        : config.sandbox.network === 'proxy'
          ? '联网只能经出口代理访问白名单里的域名（npm、PyPI 镜像等），其他网站会被拦截'
          : '可以联网';
    return `Linux 容器（镜像 ${config.sandbox.image}），以普通用户运行，根目录只读；工作目录 /workspace 就是当前会话的工作区，安装的工具请放在工作区或 $HOME（$HOME 在工作区里）；用 bash 语法；${net}。`;
  }

  // 出口代理：内部网络（无外网）+ 同时接入内外网的代理容器
  private async ensureEgress() {
    syncAllowlistFile();
    try {
      await docker('network', 'inspect', INTERNAL_NET);
    } catch {
      await docker('network', 'create', '--internal', INTERNAL_NET);
    }
    let running = '';
    try {
      running = await docker('inspect', '-f', '{{.State.Running}}', EGRESS);
    } catch {}
    if (running === 'true') return;
    if (running === 'false') {
      await docker('start', EGRESS);
      return;
    }
    // 代理程序：默认挂载本地的 agents/egress-proxy；应用跑在容器里时直接用应用镜像里自带的
    const image = config.sandbox.egressImage || config.sandbox.image;
    const code = config.sandbox.egressImage ? [] : ['-v', `${path.resolve(process.cwd(), 'agents/egress-proxy')}:/proxy:ro`];
    const script = config.sandbox.egressImage ? '/app/agents/egress-proxy/proxy.mjs' : '/proxy/proxy.mjs';
    await docker(
      'run', '-d', '--name', EGRESS, '--restart', 'unless-stopped',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', config.sandbox.user,
      '--memory', '256m', '--pids-limit', '128',
      ...code, '-v', `${hostPath(egressDir)}:/egress`,
      '-e', 'ALLOWLIST_FILE=/egress/allowlist.txt', '-e', 'LOG_FILE=/egress/egress.log', '-e', 'PORT=3128',
      '--entrypoint', 'node', image, script,
    );
    await docker('network', 'connect', INTERNAL_NET, EGRESS);
  }

  private async create(sid: string) {
    const ws = workspaceRoot(sid);
    for (const d of ['.home', '.tmp']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    try {
      fs.chmodSync(ws, 0o777); // Linux 宿主机上让容器内的普通用户可写
    } catch {}
    const netArgs: string[] = [];
    if (config.sandbox.network === 'none') netArgs.push('--network', 'none');
    else if (config.sandbox.network === 'proxy') {
      await this.ensureEgress();
      const p = `http://${EGRESS}:3128`;
      netArgs.push('--network', INTERNAL_NET);
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'npm_config_proxy', 'npm_config_https_proxy']) netArgs.push('-e', `${k}=${p}`);
      netArgs.push('-e', 'NO_PROXY=localhost,127.0.0.1');
    }
    await docker(
      'run', '-d', '--name', name(sid), '--label', `zq.session=${sid}`,
      '--user', config.sandbox.user,
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', String(config.sandbox.pids),
      '--memory', config.sandbox.memory, '--memory-swap', config.sandbox.memory, '--cpus', config.sandbox.cpus,
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
      '-v', `${hostPath(ws)}:/workspace:rw`, '-w', '/workspace',
      '-e', 'HOME=/workspace/.home', '-e', 'TMPDIR=/workspace/.tmp', '-e', 'npm_config_cache=/workspace/.home/.npm',
      '-e', 'PIP_CACHE_DIR=/workspace/.home/.cache/pip', '-e', 'PYTHONUSERBASE=/workspace/.home/.local', '-e', 'PYTHONIOENCODING=utf-8',
      ...netArgs,
      ...(config.sandbox.runtime ? ['--runtime', config.sandbox.runtime] : []),
      config.sandbox.image, 'sleep', 'infinity',
    );
  }

  // 确保容器在运行：不存在就创建，休眠中就唤醒
  private ensure(sid: string): Promise<void> {
    const pending = this.starting.get(sid);
    if (pending) return pending;
    const p = (async () => {
      const st = await this.state(sid);
      if (st === 'absent') await this.create(sid);
      else if (st === 'hibernated') await docker('start', name(sid));
    })().finally(() => this.starting.delete(sid));
    this.starting.set(sid, p);
    return p;
  }

  async exec(sid: string, command: string, signal?: AbortSignal) {
    await this.ensure(sid);
    const secs = Math.ceil(config.sandbox.commandTimeoutMs / 1000);
    // 用容器内的 timeout 结束命令：仅结束 docker exec 客户端不会停掉容器里的进程
    return runProcess('docker', ['exec', '-w', '/workspace', name(sid), 'timeout', '--signal=KILL', String(secs), 'bash', '-lc', command], {
      cwd: workspaceRoot(sid),
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
      signal,
      timeoutMs: config.sandbox.commandTimeoutMs + 5000,
    }).then((r) => (r.exitCode === 137 ? { ...r, timedOut: true } : r));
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
  async state(sid: string): Promise<SandboxState> {
    try {
      return (await docker('inspect', '-f', '{{.State.Running}}', name(sid))) === 'true' ? 'running' : 'hibernated';
    } catch {
      return 'absent';
    }
  }
  async hibernate(sid: string) {
    try {
      await docker('stop', '-t', '2', name(sid));
    } catch {}
  }
  async destroy(sid: string) {
    try {
      await docker('rm', '-f', name(sid));
    } catch {}
  }
}
