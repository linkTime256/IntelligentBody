// 集成相关的存储：消息渠道、IM 应用、连接器、执行节点（统一放在 integrations 表），通讯录、IM 会话绑定、定时任务、节点作业。
import { db, newId, now } from './db.ts';
import { maskSecrets, mergeSecrets, open, seal } from './vault.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,          -- bot.wecom / bot.dingtalk / bot.feishu / app.wecom / app.dingtalk / app.feishu / conn.http / conn.web / node
  name TEXT NOT NULL,
  config TEXT NOT NULL,        -- 非敏感配置（JSON）
  secrets TEXT,                -- 加密后的敏感配置
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mobile TEXT,
  wecom_userid TEXT,
  dingtalk_userid TEXT,
  feishu_open_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS im_bindings (
  key TEXT PRIMARY KEY,        -- 应用编号:会话标识（单聊为用户，群聊为群）
  app_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  reply TEXT NOT NULL,         -- 回复所需的上下文（JSON）
  label TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS im_bindings_session ON im_bindings(session_id);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,          -- task（定时让 Agent 做事）/ followup（催办）
  cron TEXT,                   -- 5 段 cron，与 every_minutes 二选一
  every_minutes INTEGER,
  prompt TEXT NOT NULL,
  session_mode TEXT NOT NULL DEFAULT 'new',  -- new：每次新建会话；same：在 session_id 里继续
  session_id TEXT,
  max_runs INTEGER,            -- 最多执行次数（催办用），为空表示不限
  run_count INTEGER NOT NULL DEFAULT 0,
  until_at TEXT,               -- 截止时间
  enabled INTEGER NOT NULL DEFAULT 1,
  next_at TEXT,
  last_at TEXT,
  last_session_id TEXT,
  last_error TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_jobs (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,        -- queued / sent / done / failed / expired
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS node_jobs_node ON node_jobs(node_id, status);
`);

export type IntegrationType = 'bot.wecom' | 'bot.dingtalk' | 'bot.feishu' | 'app.wecom' | 'app.dingtalk' | 'app.feishu' | 'conn.http' | 'conn.web' | 'node';
export type Integration<C = Record<string, any>> = {
  id: string;
  type: IntegrationType;
  name: string;
  config: C;
  enabled: boolean;
  created_at: string;
  updated_at: string;
};

const rowTo = (r: any): Integration & { _secrets: string | null } => ({
  id: r.id,
  type: r.type,
  name: r.name,
  config: JSON.parse(r.config),
  enabled: !!r.enabled,
  created_at: r.created_at,
  updated_at: r.updated_at,
  _secrets: r.secrets,
});

export function listIntegrations(prefix?: string): Integration[] {
  const rows = prefix
    ? db.prepare('SELECT * FROM integrations WHERE type LIKE ? ORDER BY created_at').all(`${prefix}%`)
    : db.prepare('SELECT * FROM integrations ORDER BY created_at').all();
  return rows.map(rowTo).map(({ _secrets, ...i }) => i);
}

export function getIntegration(id: string): Integration | undefined {
  const r = db.prepare('SELECT * FROM integrations WHERE id = ?').get(id);
  if (!r) return;
  const { _secrets, ...i } = rowTo(r);
  return i;
}

export function findIntegrationByName(prefix: string, name: string): Integration | undefined {
  const all = listIntegrations(prefix).filter((i) => i.enabled);
  return all.find((i) => i.name === name) ?? all.find((i) => i.name.includes(name) || name.includes(i.name));
}

export function getSecrets(id: string): Record<string, string> {
  const r = db.prepare('SELECT secrets FROM integrations WHERE id = ?').get(id) as { secrets: string | null } | undefined;
  return open(r?.secrets);
}

export function maskedSecrets(id: string) {
  return maskSecrets(getSecrets(id));
}

export function saveIntegration(input: { id?: string; type: IntegrationType; name: string; config?: Record<string, unknown>; secrets?: Record<string, unknown>; enabled?: boolean }): Integration {
  const t = now();
  if (input.id) {
    const old = getIntegration(input.id);
    if (!old) throw new Error('不存在');
    const secrets = mergeSecrets(getSecrets(input.id), input.secrets);
    db.prepare('UPDATE integrations SET name = ?, config = ?, secrets = ?, enabled = ?, updated_at = ? WHERE id = ?').run(
      input.name ?? old.name,
      JSON.stringify(input.config ?? old.config),
      seal(secrets),
      (input.enabled ?? old.enabled) ? 1 : 0,
      t,
      input.id,
    );
    return getIntegration(input.id)!;
  }
  const id = newId(input.type.split('.')[0]);
  db.prepare('INSERT INTO integrations (id, type, name, config, secrets, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    input.type,
    input.name,
    JSON.stringify(input.config ?? {}),
    seal(mergeSecrets({}, input.secrets)),
    input.enabled === false ? 0 : 1,
    t,
    t,
  );
  return getIntegration(id)!;
}

export function deleteIntegration(id: string) {
  db.prepare('DELETE FROM integrations WHERE id = ?').run(id);
  db.prepare('DELETE FROM im_bindings WHERE app_id = ?').run(id);
}

// ---------- 通讯录 ----------
export type Contact = { id: string; name: string; mobile: string | null; wecom_userid: string | null; dingtalk_userid: string | null; feishu_open_id: string | null; note: string | null; user_id?: string | null };
export const listContacts = () => db.prepare('SELECT * FROM contacts ORDER BY name').all() as Contact[];
export function saveContact(c: Partial<Contact> & { name: string }): Contact {
  if (c.id) {
    db.prepare('UPDATE contacts SET name=?, mobile=?, wecom_userid=?, dingtalk_userid=?, feishu_open_id=?, note=?, user_id=? WHERE id=?').run(
      c.name,
      c.mobile ?? null,
      c.wecom_userid ?? null,
      c.dingtalk_userid ?? null,
      c.feishu_open_id ?? null,
      c.note ?? null,
      c.user_id || null,
      c.id,
    );
    return db.prepare('SELECT * FROM contacts WHERE id = ?').get(c.id) as Contact;
  }
  const id = newId('ct');
  db.prepare('INSERT INTO contacts (id, name, mobile, wecom_userid, dingtalk_userid, feishu_open_id, note, user_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    id,
    c.name,
    c.mobile ?? null,
    c.wecom_userid ?? null,
    c.dingtalk_userid ?? null,
    c.feishu_open_id ?? null,
    c.note ?? null,
    c.user_id || null,
    now(),
  );
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as Contact;
}
export const deleteContact = (id: string) => db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
export function findContact(name: string): Contact | undefined {
  const all = listContacts();
  return all.find((c) => c.name === name) ?? all.find((c) => c.name.includes(name) || name.includes(c.name));
}

// ---------- IM 会话绑定 ----------
export type Binding = { key: string; app_id: string; session_id: string; reply: Record<string, any>; label: string | null; updated_at: string };
const bRow = (r: any): Binding => ({ ...r, reply: JSON.parse(r.reply) });
export function getBinding(key: string): Binding | undefined {
  const r = db.prepare('SELECT * FROM im_bindings WHERE key = ?').get(key);
  return r ? bRow(r) : undefined;
}
export function bindingsForSession(sessionId: string): Binding[] {
  return db.prepare('SELECT * FROM im_bindings WHERE session_id = ?').all(sessionId).map(bRow);
}
export function saveBinding(b: Omit<Binding, 'updated_at'>) {
  db.prepare(
    'INSERT INTO im_bindings (key, app_id, session_id, reply, label, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET session_id=excluded.session_id, reply=excluded.reply, label=excluded.label, updated_at=excluded.updated_at',
  ).run(b.key, b.app_id, b.session_id, JSON.stringify(b.reply), b.label, now());
}
export const listBindings = () => db.prepare('SELECT * FROM im_bindings ORDER BY updated_at DESC LIMIT 200').all().map(bRow);
