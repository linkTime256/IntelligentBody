// 远程驱动：沙箱跑在另一台机器（推荐 Firecracker 微虚拟机或独立虚拟机）上的 sandbox-agent 里。
// 平台服务器上不执行任何用户命令，宿主机与沙箱完全分离。
import { config } from '../config.ts';
import type { Entry, ExecResult, SandboxDriver } from './types.ts';

export class RemoteDriver implements SandboxDriver {
  readonly name = 'remote' as const;
  constructor(private base = config.sandbox.remoteUrl.replace(/\/$/, ''), private token = config.sandbox.remoteToken) {
    if (!this.base) throw new Error('使用远程沙箱需要设置 SANDBOX_REMOTE_URL 和 SANDBOX_REMOTE_TOKEN');
  }
  isolation() {
    return 'vm' as const;
  }
  describe() {
    return '独立的 Linux 沙箱机器，工作目录就是当前会话的工作区，用 bash 语法；联网受沙箱机器的网络策略限制。';
  }

  private async call(method: string, sid: string, action: string, opts: { query?: Record<string, string>; body?: BodyInit; json?: unknown; signal?: AbortSignal } = {}) {
    const qs = opts.query ? '?' + new URLSearchParams(opts.query).toString() : '';
    const res = await fetch(`${this.base}/v1/sessions/${encodeURIComponent(sid)}${action}${qs}`, {
      method,
      signal: opts.signal,
      headers: { authorization: `Bearer ${this.token}`, ...(opts.json ? { 'content-type': 'application/json' } : {}) },
      body: opts.json ? JSON.stringify(opts.json) : opts.body,
    });
    return res;
  }
  private async ok(res: Response) {
    if (!res.ok) throw new Error(`沙箱返回错误 ${res.status}：${(await res.text()).slice(0, 200)}`);
    return res;
  }

  async exec(sid: string, command: string, signal?: AbortSignal): Promise<ExecResult> {
    const res = await this.ok(await this.call('POST', sid, '/exec', { json: { command, timeoutMs: config.sandbox.commandTimeoutMs }, signal }));
    return (await res.json()) as ExecResult;
  }
  async readFile(sid: string, rel: string) {
    const res = await this.call('GET', sid, '/file', { query: { path: rel } });
    if (res.status === 404) return null;
    return Buffer.from(await (await this.ok(res)).arrayBuffer());
  }
  async writeFile(sid: string, rel: string, data: Buffer | string) {
    await this.ok(await this.call('PUT', sid, '/file', { query: { path: rel }, body: typeof data === 'string' ? data : new Uint8Array(data) }));
  }
  async list(sid: string, rel: string): Promise<Entry[]> {
    return (await (await this.ok(await this.call('GET', sid, '/list', { query: { path: rel } }))).json()) as Entry[];
  }
  async usageBytes(sid: string) {
    return ((await (await this.ok(await this.call('GET', sid, '/usage'))).json()) as { bytes: number }).bytes;
  }
  async state() {
    return 'running' as const;
  }
  async hibernate() {}
  async destroy(sid: string) {
    await this.call('DELETE', sid, '');
  }
}
