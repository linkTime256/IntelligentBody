// 钉钉企业内部应用机器人（HTTP 回调模式）：接收单聊和群里 @机器人 的消息，并主动发消息。
// 开发者后台 → 应用 → 机器人 → 消息接收模式选"HTTP 模式"，消息接收地址填本服务的回调地址。
import { getSecrets, type Integration } from '../../store/integrations.ts';
import { dingtalkCallbackSign, safeEqual } from './crypto.ts';
import { ImError, type ImProvider, type Outbound } from './types.ts';

type Cfg = { app_key: string; robot_code?: string; api_base?: string };
type Sec = { app_secret: string };

const tokens = new Map<string, { token: string; until: number }>();
const base = (app: Integration<Cfg>) => (app.config.api_base || 'https://api.dingtalk.com').replace(/\/$/, '');

async function accessToken(app: Integration<Cfg>) {
  const c = tokens.get(app.id);
  if (c && c.until > Date.now()) return c.token;
  const s = getSecrets(app.id) as Sec;
  if (!app.config.app_key || !s.app_secret) throw new Error('请填写 AppKey（Client ID）和 AppSecret（Client Secret）');
  const r: any = await (
    await fetch(`${base(app)}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: app.config.app_key, appSecret: s.app_secret }),
      signal: AbortSignal.timeout(10_000),
    })
  ).json();
  if (!r.accessToken) throw new Error(`钉钉获取令牌失败：${r.message ?? JSON.stringify(r)}`);
  tokens.set(app.id, { token: r.accessToken, until: Date.now() + (r.expireIn - 300) * 1000 });
  return r.accessToken as string;
}

function md(out: Outbound) {
  const title = out.title ?? (out.approval ? '需要你确认' : '智能躯体');
  let text = out.approval ? `### ${title}\n\n**${out.approval.title}**\n\n${out.approval.summary}\n\n回复「同意」或「不同意」即可处理；回复「都同意」则这个任务里同类操作不再询问` : `${out.title ? `### ${out.title}\n\n` : ''}${out.markdown ?? out.text}`;
  if (out.url) text += `\n\n[在网页打开](${out.url})`;
  return { title, text };
}

async function api(app: Integration<Cfg>, path: string, body: unknown) {
  const token = await accessToken(app);
  const res = await fetch(`${base(app)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`钉钉发送失败 ${res.status}：${(await res.text()).slice(0, 200)}`);
}

export const dingtalk: ImProvider = {
  type: 'app.dingtalk',
  label: '钉钉',
  async handle(app, ctx) {
    const s = getSecrets(app.id) as Sec;
    const ts = String(ctx.req.headers['timestamp'] ?? '');
    const sign = String(ctx.req.headers['sign'] ?? '');
    if (!s.app_secret) throw new ImError(400, '请先填写 AppSecret');
    if (!ts || Math.abs(Date.now() - Number(ts)) > 3600_000 || !safeEqual(dingtalkCallbackSign(s.app_secret, ts), sign)) throw new ImError(403, '签名校验失败');
    const b = await ctx.body();
    if (b.msgtype !== 'text') return { body: {} };
    const isGroup = b.conversationType === '2';
    return {
      body: {},
      inbound: {
        chatKey: `${app.id}:${isGroup ? b.conversationId : b.senderStaffId}`,
        label: `钉钉 · ${isGroup ? '群聊' : b.senderNick ?? '单聊'}`,
        text: String(b.text?.content ?? '').trim(),
        reply: {
          session_webhook: b.sessionWebhook,
          webhook_until: Number(b.sessionWebhookExpiredTime ?? 0),
          is_group: isGroup,
          conversation_id: b.conversationId,
          staff_id: b.senderStaffId,
          robot_code: b.robotCode ?? app.config.robot_code ?? app.config.app_key,
        },
        msgId: b.msgId,
        senderId: b.senderStaffId,
      },
    };
  },
  async send(app, reply, out) {
    const a = app as Integration<Cfg>;
    const m = md(out);
    // 会话内的临时地址还有效时优先用它（无需额外权限）
    if (reply.session_webhook && reply.webhook_until > Date.now() + 10_000 && /^https:\/\/(oapi|api)\.dingtalk\.com\//.test(reply.session_webhook)) {
      const r: any = await (await fetch(reply.session_webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: m }), signal: AbortSignal.timeout(15_000) })).json();
      if (!r.errcode) return;
    }
    const robotCode = reply.robot_code || a.config.robot_code || a.config.app_key;
    const msgParam = JSON.stringify(m);
    if (reply.is_group) await api(a, '/v1.0/robot/groupMessages/send', { robotCode, openConversationId: reply.conversation_id, msgKey: 'sampleMarkdown', msgParam });
    else await api(a, '/v1.0/robot/oToMessages/batchSend', { robotCode, userIds: [reply.staff_id], msgKey: 'sampleMarkdown', msgParam });
  },
  async sendToContact(app, contact, out) {
    if (!contact.dingtalk_userid) return false;
    await this.send(app, { is_group: false, staff_id: contact.dingtalk_userid }, out);
    return true;
  },
  async test(app) {
    await accessToken(app as Integration<Cfg>);
    return 'AppKey 和 AppSecret 正确，可以发消息';
  },
};
