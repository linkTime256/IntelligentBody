// IM 网关：把企业微信 / 钉钉 / 飞书里的对话接到会话上。
// - 每个单聊（或群）绑定一个会话；超过 6 小时没说话自动开新会话，也可以发「新任务 …」
// - 任务需要确认时推送审批（飞书是带按钮的卡片，其他两家回复"同意 / 不同意"）
// - 任务完成、出错时推送结果和文件链接
import { config } from '../../config.ts';
import { publicLink, signedPath } from '../../auth.ts';
import type { Ctx } from '../../http/router.ts';
import { bus, listEvents } from '../../store/events.ts';
import { bindingsForSession, findContact, getBinding, getIntegration, listContacts, saveBinding, type Integration } from '../../store/integrations.ts';
import { firstAdmin } from '../../store/users.ts';
import * as repo from '../../store/repo.ts';
import * as svc from '../../services/sessions.ts';
import { abortRun } from '../../agent/runtime.ts';
import { dingtalk } from './dingtalk.ts';
import { feishu } from './feishu.ts';
import { COMMANDS_HELP, ImError, type HandleResult, type ImProvider, type Inbound, type Outbound } from './types.ts';
import { wecom } from './wecom.ts';
import type { SessionEvent } from '../../../../../packages/contracts/src/index.ts';

export const providers: Record<string, ImProvider> = { 'app.wecom': wecom, 'app.feishu': feishu, 'app.dingtalk': dingtalk };
export { ImError };

const seen = new Map<string, number>(); // 消息去重（平台会重试推送）
const IDLE_NEW_SESSION_MS = 6 * 3600_000;

export function providerFor(app: Integration) {
  const p = providers[app.type];
  if (!p) throw new ImError(404, '不是 IM 应用');
  return p;
}

export async function handleCallback(appId: string, ctx: Ctx): Promise<HandleResult> {
  const app = getIntegration(appId);
  if (!app || !app.enabled) throw new ImError(404, '应用不存在或已停用');
  const p = providerFor(app);
  const r = await p.handle(app, ctx);
  if (r.action) {
    let text: string;
    try {
      svc.decide(r.action.approvalId, r.action.decision, `${p.label}:${r.action.operator}`, r.action.scope ?? 'once');
      text = r.action.decision === 'approve' ? '已同意，任务继续执行' : '已拒绝，这一步不会执行';
    } catch (e) {
      text = (e as Error).message;
    }
    return { body: p.actionResponse?.(text) ?? {} };
  }
  if (r.inbound) {
    const key = `${appId}:${r.inbound.msgId}`;
    if (r.inbound.msgId && seen.has(key)) return { body: r.body, contentType: r.contentType };
    seen.set(key, Date.now());
    if (seen.size > 5000) for (const [k, t] of seen) if (Date.now() - t > 600_000) seen.delete(k);
    const inbound = r.inbound;
    // 先回应平台（企业微信 5 秒、飞书 3 秒内必须回应），再异步处理
    setImmediate(() => onMessage(app, p, inbound).catch((e) => console.error('[im] 处理消息失败', e)));
  }
  return { status: r.status, body: r.body, contentType: r.contentType };
}

const reply = (app: Integration, p: ImProvider, target: Record<string, any>, out: Outbound) => p.send(app, target, out).catch((e) => console.error(`[im] ${p.label} 回复失败：`, e.message));

async function onMessage(app: Integration, p: ImProvider, m: Inbound) {
  const text = m.text.trim();
  if (!text) return;
  let b = getBinding(m.chatKey);
  const session = b && repo.getSession(b.session_id);
  const fresh = !b || !session || session.archived || Date.now() - Date.parse(session.updated_at) > IDLE_NEW_SESSION_MS;

  // ---- 命令 ----
  if (/^(帮助|help|\/help|\?|？)$/i.test(text)) return reply(app, p, m.reply, { text: COMMANDS_HELP });
  // 有待挑选的数据时：回复「全部」、行号（1,3,5-8）或「取消」
  if (b && session) {
    const q = svc.pendingQuestions(b.session_id)[0];
    const pick = q && parsePick(text, q.rows.length);
    if (q && pick) {
      try {
        svc.answerQuestion(q.approval_id, pick === 'cancel' ? { cancelled: true } : { rows: pick }, `${p.label}:${m.senderId}`);
        return reply(app, p, m.reply, { text: pick === 'cancel' ? `已取消：${q.title}` : `已选择 ${pick.length} 行，继续处理。` });
      } catch (e) {
        return reply(app, p, m.reply, { text: (e as Error).message });
      }
    }
  }
  if (b && session && /^(都同意|全部同意|一直同意|同意，不再问|同意不再问)$/.test(text)) return decideByText(app, p, b.session_id, 'approve', m, 'session');
  if (b && session && /^(同意|确认|可以|批准|ok|yes|y|同意，继续)$/i.test(text)) return decideByText(app, p, b.session_id, 'approve', m);
  if (b && session && /^(不同意|拒绝|不行|驳回|no|n)$/i.test(text)) return decideByText(app, p, b.session_id, 'reject', m);
  if (b && session && /^(进度|状态|现在怎么样了)$/.test(text)) return reply(app, p, m.reply, { text: statusText(b.session_id), url: webLink(b.session_id) });
  if (b && session && /^(停止|取消|别做了)$/.test(text)) {
    const run = repo.activeRun(b.session_id);
    if (run) {
      repo.setRunStatus(run.id, 'cancelled', `在${p.label}里停止`);
      abortRun(run.id);
    }
    return reply(app, p, m.reply, { text: run ? '已停止当前任务。' : '现在没有正在进行的任务。' });
  }
  const nm = text.match(/^(新任务|\/new)[\s：:，,]*([\s\S]*)$/i);

  if (nm || fresh) {
    const ask = nm ? nm[2].trim() : text;
    const s = repo.createSession('新任务', ownerFor(app, m.senderId));
    saveBinding({ key: m.chatKey, app_id: app.id, session_id: s.id, reply: m.reply, label: m.label });
    if (!ask) return reply(app, p, m.reply, { text: '好的，新任务已经开始。说说要做什么？' });
    svc.postMessage(s.id, ask, p.label);
    return reply(app, p, m.reply, { text: `收到，开始处理。做完会在这里告诉你。${b ? '' : `\n\n${COMMANDS_HELP}`}` });
  }
  // 更新回复上下文（钉钉的临时回复地址会变）
  saveBinding({ key: m.chatKey, app_id: app.id, session_id: b!.session_id, reply: m.reply, label: m.label });
  const wasActive = !!repo.activeRun(b!.session_id);
  svc.postMessage(b!.session_id, text, p.label);
  if (!wasActive) reply(app, p, m.reply, { text: '收到，继续处理。' });
}

// 「全部」→ 所有行；「1,3,5-8」→ 对应行（行号从 1 开始）；「取消」→ 放弃。认不出来返回 null，当普通消息处理
export function parsePick(text: string, total: number): number[] | 'cancel' | null {
  const t = text.trim().replace(/^(选|选择|选中|要)\s*/, '').replace(/行$/, '');
  if (/^(取消|不选|都不要|算了)$/.test(t)) return 'cancel';
  if (/^(全部|全选|都要|所有|all)$/i.test(t)) return Array.from({ length: total }, (_, i) => i);
  if (!/^[\d\s,，、\-~～到]+$/.test(t) || !/\d/.test(t)) return null;
  const out = new Set<number>();
  for (const part of t.split(/[\s,，、]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:[-~～到](\d+))?$/);
    if (!m) return null;
    const a = Number(m[1]);
    const z = m[2] ? Number(m[2]) : a;
    for (let k = Math.min(a, z); k <= Math.max(a, z) && k <= total; k++) if (k >= 1) out.add(k - 1);
  }
  return out.size ? [...out].sort((x, y) => x - y) : null;
}

function decideByText(app: Integration, p: ImProvider, sid: string, decision: 'approve' | 'reject', m: Inbound, scope: 'once' | 'session' = 'once') {
  const pend = svc.pendingApprovals(sid);
  if (!pend.length) return reply(app, p, m.reply, { text: '现在没有需要确认的事项。' });
  const target = pend[0];
  try {
    svc.decide(target.approval_id, decision, `${p.label}:${m.senderId}`, scope);
    const more = pend.length > 1 ? `\n还有 ${pend.length - 1} 项待确认。` : '';
    return reply(app, p, m.reply, { text: `${decision === 'approve' ? '已同意' : '已拒绝'}：${target.title}${scope === 'session' ? '（这个任务里同类操作不再询问）' : ''}${more}` });
  } catch (e) {
    return reply(app, p, m.reply, { text: (e as Error).message });
  }
}

function statusText(sid: string) {
  const s = repo.getSession(sid);
  const run = repo.activeRun(sid);
  const events = listEvents(sid);
  const plan = [...events].reverse().find((e) => e.type === 'plan.updated');
  const items = ((plan?.payload as any)?.items ?? []) as { text: string; status: string }[];
  const label: Record<string, string> = { queued: '排队中', running: '进行中', waiting_approval: '等你确认' };
  return [
    `当前任务：${s?.title}`,
    `状态：${run ? label[run.status] : '已结束'}`,
    ...items.map((i) => `${i.status === 'done' ? '✓' : i.status === 'in_progress' ? '→' : '·'} ${i.text}`),
  ].join('\n');
}

const webLink = (sid: string) => publicLink(`/#/s/${sid}`);

// IM 里的人对应平台上的哪个账号：通讯录里关联了账号就用他的，否则归到管理员名下
function ownerFor(app: Integration, senderId: string): string {
  const field = app.type === 'app.wecom' ? 'wecom_userid' : app.type === 'app.feishu' ? 'feishu_open_id' : 'dingtalk_userid';
  const c = listContacts().find((x) => (x as any)[field] === senderId && x.user_id);
  return c?.user_id ?? firstAdmin()?.id ?? 'me';
}

// ---------- 推送：审批、完成、出错 ----------
function lastRunReply(sid: string, runId: string) {
  const ev = listEvents(sid).filter((e) => e.run_id === runId);
  const texts = ev
    .filter((e) => e.type === 'message.assistant')
    .map((e) => ((e.payload as any).content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join(''))
    .filter(Boolean);
  const files = ev.filter((e) => e.type === 'file.delivered').map((e) => e.payload as any);
  return { text: texts.at(-1) ?? '已完成。', files };
}

async function push(sid: string, out: Outbound) {
  for (const b of bindingsForSession(sid)) {
    const app = getIntegration(b.app_id);
    if (!app?.enabled) continue;
    // 只推给当前绑定这个会话的对话
    await providerFor(app)
      .send(app, b.reply, out)
      .catch((e) => console.error(`[im] 推送失败（${app.name}）：`, e.message));
  }
}

export function startImPush() {
  bus.on('event', (e: SessionEvent) => {
    if (!bindingsForSession(e.session_id).length) return;
    const p = e.payload as any;
    if (e.type === 'approval.requested') {
      push(e.session_id, { title: '需要你确认', text: `${p.title}\n${p.summary}`, approval: { id: p.approval_id, title: p.title, summary: p.summary }, url: webLink(e.session_id) });
    } else if (e.type === 'question.requested') {
      const lines = (p.rows as string[][]).slice(0, 15).map((r, i) => `${i + 1}. ${r.slice(0, 4).join(' | ')}`);
      const more = p.rows.length > 15 ? `\n…共 ${p.total} 行，完整列表请在网页上看` : '';
      const text = `${p.title}\n${(p.columns as string[]).slice(0, 4).join(' | ')}\n${lines.join('\n')}${more}\n\n回复「全部」、行号（如 1,3,5-8）或「取消」；也可以在网页上勾选。`;
      push(e.session_id, { title: '请选择数据', text, markdown: text.replace(/\n/g, '\n\n'), url: webLink(e.session_id) });
    } else if (e.type === 'run.status_changed' && (p.status === 'completed' || p.status === 'failed')) {
      const r = lastRunReply(e.session_id, e.run_id!);
      const links = r.files.map((f: any) => {
        const url = publicLink(signedPath(`/api/files/${f.file_id}/download`));
        return url ? `[${f.name}](${url})` : f.name;
      });
      const body = p.status === 'failed' ? `任务没能完成：${p.reason ?? r.text}` : r.text;
      const fileLine = links.length ? `\n\n交付的文件：${links.join('、')}${config.publicUrl ? '' : '（请在网页里下载）'}` : '';
      push(e.session_id, { title: p.status === 'failed' ? '任务出错了' : '任务完成', text: body + fileLine.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2'), markdown: body + fileLine, url: webLink(e.session_id) });
    }
  });
}

// 通知工具用：按通讯录直接发给某个人（优先用已配置的 IM 应用）
export async function sendToPerson(name: string, out: Outbound, apps: Integration[]): Promise<string> {
  const c = findContact(name);
  if (!c) return `通讯录里没有找到「${name}」`;
  for (const app of apps) {
    const ok = await providerFor(app).sendToContact(app, c, out);
    if (ok) return `已通过${providerFor(app).label}发给 ${c.name}`;
  }
  return `${c.name} 在已配置的应用里没有账号（需要在通讯录里填写企业微信账号 / 钉钉 userId / 飞书 open_id）`;
}
