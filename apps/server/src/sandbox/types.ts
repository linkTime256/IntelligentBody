export type ExecResult = { exitCode: number | null; output: string; timedOut: boolean };
export type Entry = { path: string; dir: boolean; size: number };
export type Isolation = 'none' | 'container' | 'vm';
export type SandboxState = 'running' | 'hibernated' | 'absent';

// 所有驱动统一的接口：执行命令 + 文件操作 + 生命周期。工具层只调用这个接口，不直接碰宿主机文件系统。
export interface SandboxDriver {
  readonly name: 'local' | 'docker' | 'remote';
  isolation(): Isolation;
  describe(): string; // 写进系统提示词，告诉模型环境是什么样的
  exec(sid: string, command: string, signal?: AbortSignal): Promise<ExecResult>;
  readFile(sid: string, rel: string): Promise<Buffer | null>;
  writeFile(sid: string, rel: string, data: Buffer | string): Promise<void>;
  list(sid: string, rel: string): Promise<Entry[]>;
  usageBytes(sid: string): Promise<number>;
  state(sid: string): Promise<SandboxState>;
  hibernate(sid: string): Promise<void>;
  destroy(sid: string): Promise<void>;
  // 快照（本机和 Docker 驱动支持；工作区在宿主机上）
  hostWorkspace?(sid: string): string;
}
