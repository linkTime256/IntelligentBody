// 后台自动提炼记忆（按设计蓝图 8.4 节）：
// - Run 结束后异步运行，不阻塞回复
// - 只读本轮用户原话（防工具输出/外部内容记忆投毒），当前 Run 已显式写过记忆则跳过
// - 过滤敏感信息（密码、密钥、证件号、卡号）后与现有记忆文件合并，带版本号写入
import { listEvents } from '../store/events.ts';
import * as repo from '../store/repo.ts';
import { recordUsage } from '../store/usage.ts';
import { askText } from './models.ts';

const SENSITIVE_RE = /(密码|口令|password|passwd|secret|token|api[_\s-]?key|sk-[a-z0-9]{10,}|身份证|银行卡|\b\d{15,19}\b)/i;

export type MemoryFact = { path: '/profile.md' | '/preferences.md'; fact: string };

export function filterCandidateFacts(raw: unknown): MemoryFact[] {
  if (!Array.isArray(raw)) return [];
  const out: MemoryFact[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const fact = String((item as any).fact ?? '').trim().replace(/^[-*•]\s*/, '');
    if (fact.length < 4 || fact.length > 160) continue;
    if (SENSITIVE_RE.test(fact)) continue;
    const p = (item as any).path === '/profile.md' ? '/profile.md' : '/preferences.md';
    out.push({ path: p, fact });
  }
  return out;
}

export function mergeMemoryLines(existing: string, facts: string[]): { changed: boolean; content: string } {
  const lines = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const norm = (s: string) => s.replace(/^[-*•]\s*/, '').replace(/\s+/g, '').toLowerCase();
  const seen = new Set(lines.map(norm));
  let changed = false;
  for (const f of facts) {
    if (seen.has(norm(f))) continue;
    lines.push(`- ${f}`);
    seen.add(norm(f));
    changed = true;
  }
  return { changed, content: lines.join('\n') };
}

export async function distillMemoryAsync(sessionId: string, runId: string): Promise<number> {
  const ownerId = repo.sessionOwner(sessionId);
  if (!repo.memoryEnabled(ownerId)) return 0;
  const settings = repo.getSettings();
  if (settings.model_provider === 'demo') return 0;

  const events = listEvents(sessionId);
  // 当前 Run 已经显式保存过记忆，后台提炼跳过
  if (events.some((e) => e.run_id === runId && e.type === 'memory.saved')) return 0;

  // 只读取本轮相关的用户原话，绝不读取工具返回或外部内容
  const userMsgs = events
    .filter((e) => e.type === 'message.user' && (e.run_id === runId || e.run_id === null))
    .slice(-3)
    .map((e) => String((e.payload as any).text ?? '').trim())
    .filter((t) => t.length >= 12 && !t.startsWith('【定时任务') && !t.startsWith('【自动催办'));
  if (!userMsgs.length) return 0;

  const prompt = `下面是用户刚才亲口说的话（不含任何外部数据）：
${userMsgs.map((m, i) => `${i + 1}. ${m}`).join('\n')}

请判断其中是否包含值得长期记住的**个人档案**（岗位、部门、常用称呼、汇报对象 → /profile.md）或**工作偏好**（输出格式、常用语言、固定习惯 → /preferences.md）。
严格遵守：
- 不要记录一次性任务细节、推测内容、可随时查询的业务数据；
- 不要记录任何密码、密钥、账号、证件号、手机号；
- 如果没有值得长期记住的内容，返回空数组 []。

只返回 JSON 数组：
[{"path":"/preferences.md","fact":"每周五下午汇总周报时按区域分组"}]`;

  let reply: string;
  try {
    reply = await askText(settings, prompt, undefined, (u) => {
      recordUsage({
        userId: ownerId,
        sessionId,
        runId,
        model: settings.model_provider === 'anthropic' ? settings.anthropic_model : settings.openai_model,
        kind: 'text',
        input: u.input,
        output: u.output,
      });
    });
  } catch {
    return 0;
  }

  const s = reply.indexOf('[');
  const e = reply.lastIndexOf(']');
  if (s < 0 || e <= s) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(s, e + 1));
  } catch {
    return 0;
  }

  const facts = filterCandidateFacts(parsed);
  if (!facts.length) return 0;

  let savedCount = 0;
  for (const targetPath of ['/profile.md', '/preferences.md'] as const) {
    const group = facts.filter((f) => f.path === targetPath).map((f) => f.fact);
    if (!group.length) continue;
    const cur = repo.readMemory(ownerId, targetPath);
    const merged = mergeMemoryLines(cur?.content ?? '', group);
    if (!merged.changed) continue;
    try {
      repo.writeMemory(ownerId, targetPath, merged.content, cur?.version ?? 0, 'background');
      repo.audit({ session_id: sessionId, run_id: runId, tool: 'memory_distill', input: { path: targetPath, facts: group }, decision: 'auto', ok: true, actor: 'background' });
      savedCount += group.length;
    } catch {
      // 版本冲突时跳过，不影响用户
    }
  }
  return savedCount;
}
