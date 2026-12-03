// 资源级权限判定：控制连接器、群机器人、执行节点、技能和知识库谁能用。
// access 取值：'all'（默认，所有成员可用）| 'admin'（仅管理员）| string[]（管理员 + 指定 user_id 列表）
import { getUser } from './users.ts';

export type ResourceAccess = 'all' | 'admin' | string[];

export function normalizeAccess(raw: unknown): ResourceAccess {
  if (raw === 'admin') return 'admin';
  if (Array.isArray(raw)) {
    const ids = raw.map(String).map((s) => s.trim()).filter(Boolean);
    return ids.length ? [...new Set(ids)] : 'admin';
  }
  return 'all';
}

export function canUseResource(userId: string | undefined, access: unknown): boolean {
  if (!userId || userId === 'me') return true; // 内部调用或无用户上下文时放行
  const u = getUser(userId);
  if (u?.role === 'admin') return true; // 管理员始终有全部资源权限
  const acc = normalizeAccess(access);
  if (acc === 'all') return true;
  if (acc === 'admin') return false;
  return acc.includes(userId);
}
