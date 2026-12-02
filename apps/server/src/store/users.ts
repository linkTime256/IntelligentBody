// 用户与角色：管理员（配置模型、连接、成员、查看全部记录）和成员（只能看到、操作自己的任务和记忆）。
// 旧版本的数据（单人使用时期）在创建第一个管理员时自动归到他名下。
import crypto from 'node:crypto';
import { db, newId, now } from './db.ts';
import './integrations.ts'; // 确保 schedules、contacts 表先建好

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  pw_hash TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
`);

// ---------- 结构迁移 ----------
function hasColumn(table: string, col: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
}
function addColumn(table: string, col: string, def: string) {
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
// 记忆改为按人存：主键 (user_id, path)
{
  const pk = (db.prepare('PRAGMA table_info(memory_files)').all() as { name: string; pk: number }[]).filter((c) => c.pk > 0).map((c) => c.name);
  if (pk.length === 1) {
    db.exec(`
      BEGIN;
      CREATE TABLE memory_files_new (user_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, path));
      INSERT INTO memory_files_new (user_id, path, content, version, updated_at) SELECT user_id, path, content, version, updated_at FROM memory_files;
      DROP TABLE memory_files;
      ALTER TABLE memory_files_new RENAME TO memory_files;
      COMMIT;`);
  }
}
addColumn('memory_versions', 'user_id', "TEXT NOT NULL DEFAULT 'me'");
addColumn('schedules', 'owner_id', "TEXT NOT NULL DEFAULT 'me'");
addColumn('contacts', 'user_id', 'TEXT');
addColumn('audit_logs', 'actor', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id, archived, updated_at)');

export type Role = 'admin' | 'member';
export type User = { id: string; username: string; display_name: string; role: Role; disabled: boolean; created_at: string; last_login_at: string | null };
type Row = User & { pw_hash: string; disabled: any };
const toUser = (r: Row): User => ({ id: r.id, username: r.username, display_name: r.display_name, role: r.role, disabled: !!r.disabled, created_at: r.created_at, last_login_at: r.last_login_at });

export function hashPassword(pw: string) {
  const salt = crypto.randomBytes(16);
  return `scrypt:${salt.toString('base64')}:${crypto.scryptSync(pw, salt, 32).toString('base64')}`;
}
function verifyHash(pw: string, h: string) {
  const [, salt, hash] = h.split(':');
  if (!salt || !hash) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), 32);
  const want = Buffer.from(hash, 'base64');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
export function validatePassword(pw: string) {
  if (pw.length < 8) throw new Error('密码至少 8 位');
  if (/^\d+$/.test(pw) || /^[a-z]+$/i.test(pw)) throw new Error('密码不能只有数字或只有字母');
}

export const userCount = () => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
export const listUsers = () => (db.prepare('SELECT * FROM users ORDER BY created_at').all() as Row[]).map(toUser);
export function getUser(id: string): User | undefined {
  const r = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
  return r ? toUser(r) : undefined;
}
export function getPwHash(id: string) {
  return (db.prepare('SELECT pw_hash FROM users WHERE id = ?').get(id) as { pw_hash: string } | undefined)?.pw_hash ?? '';
}
export function firstAdmin(): User | undefined {
  const r = db.prepare("SELECT * FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY created_at LIMIT 1").get() as Row | undefined;
  return r ? toUser(r) : undefined;
}

export function createUser(input: { username: string; display_name?: string; password?: string; pw_hash?: string; role?: Role }): User {
  const username = input.username.trim();
  if (!/^[\w.\-@一-龥]{2,32}$/.test(username)) throw new Error('用户名 2~32 位，可以用中文、字母、数字、点、横线、下划线');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new Error('这个用户名已经有人用了');
  if (input.password !== undefined) validatePassword(input.password);
  const first = userCount() === 0;
  const id = newId('usr');
  db.prepare('INSERT INTO users (id, username, display_name, role, pw_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    username,
    (input.display_name || username).trim().slice(0, 32),
    first ? 'admin' : (input.role ?? 'member'),
    input.pw_hash ?? hashPassword(input.password!),
    now(),
  );
  // 第一个管理员接管单人使用时期的数据
  if (first) {
    db.prepare("UPDATE sessions SET user_id = ? WHERE user_id = 'me'").run(id);
    db.prepare("UPDATE memory_files SET user_id = ? WHERE user_id = 'me'").run(id);
    db.prepare("UPDATE memory_versions SET user_id = ? WHERE user_id = 'me'").run(id);
    db.prepare("UPDATE schedules SET owner_id = ? WHERE owner_id = 'me'").run(id);
  }
  return getUser(id)!;
}

export function verifyLogin(username: string, pw: string): User | null {
  const r = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim()) as Row | undefined;
  if (!r) {
    hashPassword(pw); // 用户不存在时也做一次同样耗时的计算，避免被探测用户名
    return null;
  }
  if (!verifyHash(pw, r.pw_hash)) return null;
  if (r.disabled) throw new Error('账号已停用，请联系管理员');
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), r.id);
  return toUser(r);
}

export function updateUser(id: string, patch: { display_name?: string; role?: Role; disabled?: boolean; password?: string }) {
  const u = getUser(id);
  if (!u) throw new Error('用户不存在');
  const admins = listUsers().filter((x) => x.role === 'admin' && !x.disabled);
  const losingAdmin = u.role === 'admin' && !u.disabled && ((patch.role && patch.role !== 'admin') || patch.disabled);
  if (losingAdmin && admins.length <= 1) throw new Error('至少要保留一个可用的管理员');
  if (patch.password !== undefined) {
    validatePassword(patch.password);
    db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(hashPassword(patch.password), id);
  }
  if (patch.display_name !== undefined) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(patch.display_name.trim().slice(0, 32) || u.username, id);
  if (patch.role) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(patch.role, id);
  if (patch.disabled !== undefined) db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(patch.disabled ? 1 : 0, id);
  return getUser(id)!;
}

export function checkPassword(id: string, pw: string) {
  return verifyHash(pw, getPwHash(id));
}
