import type { DeliveredFile, MemoryFile, SessionEvent, SessionSummary, Settings } from '../../../../packages/contracts/src/index.ts';

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && (data.login || data.setup)) window.dispatchEvent(new Event('zq:login'));
  if (!res.ok) throw new Error(data.error ?? `请求失败（${res.status}）`);
  return data as T;
}

export const api = {
  sessions: (opts: { all?: boolean; q?: string } = {}) => req<SessionSummary[]>('GET', `/api/sessions?${new URLSearchParams({ ...(opts.all ? { all: '1' } : {}), ...(opts.q ? { q: opts.q } : {}) })}`),
  session: (id: string) => req<SessionSummary>('GET', `/api/sessions/${id}`),
  upload: async (id: string, file: File) => {
    const res = await fetch(`/api/sessions/${id}/uploads?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `上传失败（${res.status}）`);
    return data as { name: string; path: string; size: number };
  },
  createSession: () => req<SessionSummary>('POST', '/api/sessions', {}),
  renameSession: (id: string, title: string) => req('PUT', `/api/sessions/${id}`, { title }),
  deleteSession: (id: string) => req('DELETE', `/api/sessions/${id}`),
  send: (id: string, text: string) => req<{ seq: number; run_id: string }>('POST', `/api/sessions/${id}/messages`, { text }),
  cancel: (id: string) => req('POST', `/api/sessions/${id}/cancel`),
  decide: (approvalId: string, decision: 'approve' | 'reject', scope: 'once' | 'session' = 'once') => req('POST', `/api/approvals/${approvalId}/decision`, { decision, scope }),
  answer: (id: string, body: { rows?: number[]; cancelled?: boolean; note?: string }) => req('POST', `/api/questions/${id}/answer`, body),
  files: (id: string) => req<DeliveredFile[]>('GET', `/api/sessions/${id}/files`),
  preview: (fileId: string) => req<{ previewable: boolean; content?: string }>('GET', `/api/files/${fileId}/preview`),
  memory: () => req<MemoryFile[]>('GET', '/api/memory'),
  saveMemory: (path: string, content: string, version?: number) => req<MemoryFile>('PUT', '/api/memory', { path, content, version }),
  deleteMemory: (path: string) => req('DELETE', `/api/memory?path=${encodeURIComponent(path)}`),
  settings: () => req<Settings & { sandbox: string }>('GET', '/api/settings'),
  saveSettings: (s: Partial<Settings>) => req('PUT', '/api/settings', s),
  testModel: (s: Partial<Settings>) => req<{ ok: boolean; message: string; ms: number }>('POST', '/api/settings/test', s),
  testVision: (s: Partial<Settings>) => req<{ ok: boolean; message: string; ms: number; model: string }>('POST', '/api/settings/test-vision', s),
  // 登录与账号
  authStatus: () => req<{ setup: boolean; user: UserView | null; public_url: string | null }>('GET', '/api/auth/status'),
  setup: (b: { username: string; display_name?: string; password: string }) => req<UserView>('POST', '/api/auth/setup', b),
  login: (username: string, password: string, remember = true) => req<UserView>('POST', '/api/auth/login', { username, password, remember }),
  logout: () => req('POST', '/api/auth/logout'),
  updateAccount: (b: { display_name?: string; current_password?: string; new_password?: string }) => req<UserView>('PUT', '/api/account', b),
  users: () => req<(UserView & { session_count: number })[]>('GET', '/api/users'),
  createUser: (b: { username: string; display_name?: string; password: string; role: string }) => req<UserView>('POST', '/api/users', b),
  updateUser: (id: string, b: Partial<{ display_name: string; role: string; disabled: boolean; password: string }>) => req<UserView>('PUT', `/api/users/${id}`, b),
  audit: (q: { before?: number; q?: string; decision?: string } = {}) =>
    req<AuditRow[]>('GET', `/api/audit?${new URLSearchParams(Object.entries({ limit: '60', ...q }).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]))}`),
  memoryEnabled: () => req<{ enabled: boolean }>('GET', '/api/memory/enabled'),
  setMemoryEnabled: (enabled: boolean) => req<{ enabled: boolean }>('PUT', '/api/memory/enabled', { enabled }),
  // 连接
  integrations: (prefix?: string) => req<IntegrationView[]>('GET', `/api/integrations${prefix ? `?prefix=${prefix}` : ''}`),
  createIntegration: (b: Partial<IntegrationView>) => req<IntegrationView>('POST', '/api/integrations', b),
  updateIntegration: (id: string, b: Partial<IntegrationView>) => req<IntegrationView>('PUT', `/api/integrations/${id}`, b),
  deleteIntegration: (id: string) => req('DELETE', `/api/integrations/${id}`),
  testIntegration: (id: string, b: Record<string, unknown> = {}) => req<{ ok: boolean; message: string }>('POST', `/api/integrations/${id}/test`, b),
  parseOpenApi: (b: { url?: string; text?: string }) => req<{ base_url: string | null; operations: any[]; title: string | null }>('POST', '/api/integrations/openapi-parse', b),
  bindings: () => req<{ key: string; app_id: string; session_id: string; label: string; session_title: string; updated_at: string }[]>('GET', '/api/im/bindings'),
  contacts: () => req<ContactView[]>('GET', '/api/contacts'),
  saveContact: (c: Partial<ContactView>) => (c.id ? req<ContactView>('PUT', `/api/contacts/${c.id}`, c) : req<ContactView>('POST', '/api/contacts', c)),
  deleteContact: (id: string) => req('DELETE', `/api/contacts/${id}`),
  nodes: () => req<NodeView[]>('GET', '/api/nodes'),
  createNode: (b: { name: string; allow: string[]; description?: string; server?: string }) => req<{ node: NodeView; token: string; server: string; command: string }>('POST', '/api/nodes', b),
  nodeCommand: (id: string, server: string) => req<{ server: string; command: string }>('GET', `/api/nodes/${id}/command?server=${encodeURIComponent(server)}`),
  nodeLauncher: (id: string, server: string, os: 'win' | 'mac' = 'win') => `/api/nodes/${id}/launcher?server=${encodeURIComponent(server)}&os=${os}`,
  nodeLocalInfo: () => req<{ platform: string; script: boolean; public_url: string | null }>('GET', '/api/nodes/local-info'),
  enableLocalNode: (allow?: string[]) => req<NodeView>('POST', '/api/nodes/local', { allow }),
  nodeSelftest: (id: string) => req<{ at: string; version?: string; checks: { key: string; name: string; ok: boolean; detail: string; image?: string }[] } | null>('GET', `/api/nodes/${id}/selftest`),
  runNodeSelftest: (id: string) => req<{ at: string; version?: string; checks: { key: string; name: string; ok: boolean; detail: string; image?: string }[] }>('POST', `/api/nodes/${id}/selftest`, {}),
  updateNode: (id: string, b: Partial<{ name: string; allow: string[]; description: string; enabled: boolean }>) => req('PUT', `/api/nodes/${id}`, b),
  rotateNodeToken: (id: string, server: string) => req<{ token: string; server: string; command: string }>('POST', `/api/nodes/${id}/token?server=${encodeURIComponent(server)}`),
  deleteNode: (id: string) => req('DELETE', `/api/nodes/${id}`),
  // 定时
  schedules: (all = false) => req<ScheduleView[]>('GET', `/api/schedules${all ? '?all=1' : ''}`),
  saveSchedule: (s: Partial<ScheduleView> & { at?: string | null }) => (s.id ? req<ScheduleView>('PUT', `/api/schedules/${s.id}`, s) : req<ScheduleView>('POST', '/api/schedules', s)),
  scheduleEnabled: (id: string, enabled: boolean) => req<ScheduleView>('POST', `/api/schedules/${id}/enabled`, { enabled }),
  runSchedule: (id: string) => req<{ session_id: string | null; error: string | null }>('POST', `/api/schedules/${id}/run`),
  deleteSchedule: (id: string) => req('DELETE', `/api/schedules/${id}`),
  sandboxStatus: () => req<SandboxStatus>('GET', '/api/sandbox/status'),
  saveAllowlist: (allowlist: string[]) => req<{ allowlist: string[] }>('PUT', '/api/sandbox/allowlist', { allowlist }),
  egressLogs: () => req<EgressLog[]>('GET', '/api/sandbox/egress-logs?limit=50'),
  sessionSandbox: (id: string) => req<SessionSandbox>('GET', `/api/sessions/${id}/sandbox`),
  snapshot: (id: string) => req<{ name: string }>('POST', `/api/sessions/${id}/snapshots`),
  restore: (id: string, name: string) => req('POST', `/api/sessions/${id}/snapshots/restore`, { name }),
  skills: () => req<SkillView[]>('GET', '/api/skills'),
  setSkillEnabled: (id: string, enabled: boolean) => req<SkillView>('PUT', `/api/skills/${id}`, { enabled }),
  setSkillAccess: (id: string, access: 'all' | 'admin' | string[]) => req<SkillView>('PUT', `/api/skills/${id}`, { access }),
  deleteSkill: (id: string) => req('DELETE', `/api/skills/${id}`),
  usage: (days = 30) => req<UsageSummary>('GET', `/api/usage?days=${days}`),
  setUsageQuota: (monthly_token_quota: number) => req('PUT', '/api/usage/quota', { monthly_token_quota }),
  knowledge: () => req<KnowledgeDocView[]>('GET', '/api/knowledge'),
  addKnowledge: (body: { title: string; category?: string; access?: 'all' | 'admin'; content: string }) => req<KnowledgeDocView>('POST', '/api/knowledge', body),
  deleteKnowledge: (id: string) => req('DELETE', `/api/knowledge/${id}`),
};

export type SandboxStatus = {
  driver: 'local' | 'docker' | 'remote';
  isolation: 'none' | 'container' | 'vm';
  network: 'proxy' | 'none' | 'open';
  runtime: string | null;
  image: string;
  allowlist: string[];
  quota_mb: number;
  idle_minutes: number;
  timeout_sec: number;
  limits: { memory: string; cpus: string; pids: number; user: string } | null;
  snapshots: boolean;
  warnings: string[];
};
export type EgressLog = { at: string; method: string; host: string; port: number; allowed: boolean; reason?: string; via?: string };
export type SessionSandbox = {
  state: 'running' | 'hibernated' | 'absent';
  usage_bytes: number;
  quota_bytes: number;
  snapshots: { name: string; size: number; created_at: string }[] | null;
};

export const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(0)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);

export const downloadUrl = (fileId: string) => `/api/files/${fileId}/download`;

export type StreamHandlers = {
  onEvent: (e: SessionEvent) => void;
  onLive: (d: { type: string; run_id: string; text?: string }) => void;
  onConnection: (ok: boolean) => void;
};

// 订阅会话事件：浏览器的 EventSource 断线会自动重连，并带上 Last-Event-ID 补发
export function subscribe(sessionId: string, since: number, h: StreamHandlers) {
  const es = new EventSource(`/api/sessions/${sessionId}/stream?since=${since}`);
  es.addEventListener('event', (m) => h.onEvent(JSON.parse((m as MessageEvent).data)));
  es.addEventListener('live', (m) => h.onLive(JSON.parse((m as MessageEvent).data)));
  es.onopen = () => h.onConnection(true);
  es.onerror = () => h.onConnection(false);
  return () => es.close();
}

export type IntegrationView = {
  id: string;
  type: string;
  name: string;
  config: Record<string, any>;
  secrets: Record<string, string>;
  enabled: boolean;
  created_at: string;
  callback_url?: string | null;
  callback_path?: string;
};
export type ContactView = { id: string; name: string; mobile: string | null; wecom_userid: string | null; dingtalk_userid: string | null; feishu_open_id: string | null; note: string | null; user_id?: string | null };
export type NodeView = IntegrationView & { online: boolean; local?: boolean; local_status?: { running: boolean; log: string[] }; jobs: { id: string; kind: string; status: string; created_at: string }[] };
export type ScheduleView = {
  id: string;
  name: string;
  kind: 'task' | 'followup';
  cron: string | null;
  every_minutes: number | null;
  prompt: string;
  session_mode: 'new' | 'same';
  session_id: string | null;
  session_title: string | null;
  max_runs: number | null;
  run_count: number;
  until_at: string | null;
  enabled: boolean;
  next_at: string | null;
  last_at: string | null;
  last_session_id: string | null;
  last_error: string | null;
  created_by: string;
  owner_name?: string | null;
  when: string;
};

export type UserView = { id: string; username: string; display_name: string; role: 'admin' | 'member'; disabled: boolean; created_at: string; last_login_at: string | null };
export type AuditRow = { id: number; session_id: string; run_id: string; tool: string; input: string; decision: string; ok: number | null; ms: number | null; created_at: string; actor: string | null; session_title: string | null; owner_name: string | null };
export type SkillView = {
  id: string;
  name: string;
  description: string;
  kind: 'desktop' | 'web';
  target: string;
  params: { name: string; sample: string }[];
  steps: Record<string, any>[];
  done_when: string | null;
  version: number;
  enabled: boolean;
  access?: 'all' | 'admin' | string[];
  runs: number;
  fails: number;
  heals: number;
  created_at: string;
  updated_at: string;
};
export type UsageSummary = {
  days: number;
  quota: number;
  totals: { calls: number; input: number; output: number; tokens: number; cost_cny: number };
  by_user: { user_id: string; user_name: string; calls: number; input: number; output: number; cost: number }[];
  by_model: { model: string; kind: string; calls: number; input: number; output: number; cost: number }[];
  by_day: { day: string; calls: number; tokens: number; cost: number }[];
};
export type KnowledgeDocView = {
  id: string;
  title: string;
  category: string;
  access: 'all' | 'admin' | string[];
  chunk_count: number;
  created_at: string;
  updated_at: string;
};
