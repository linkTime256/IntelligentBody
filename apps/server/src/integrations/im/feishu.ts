// 飞书自建应用：事件订阅（接收消息 im.message.receive_v1）+ 卡片按钮回调（card.action.trigger）+ 发消息。
// 开发者后台 → 事件与回调：请求地址填本服务的回调地址；可选填 Encrypt Key；订阅"接收消息"事件，开通"获取与发送单聊、群组消息"权限。
import { getSecrets, type Integration } from '../../store/integrations.ts';
import { feishuDecrypt, feishuSignature, safeEqual } from './crypto.ts';
import { ImError, type ImProvider, type Outbound } from './types.ts';

type Cfg = { app_id: string; api_base?: string };
type Sec = { app_secret: string; verification_token?: string; encrypt_key?: string };

const tokens = new Map<string, { token: string; until: number }>();
const base = (app: Integration<Cfg>) => (app.config.api_base || 'https://open.feishu.cn').replace(/\/$/, '');

async function tenantToken(app: Integration<Cfg>) {
  const c = tokens.get(app.id);
  if (c && c.until > Date.now()) return c.token;
  const s = getSecrets(app.id) as Sec;
  if (!app.config.app_id || !s.app_secret) throw new Error('请填写 App ID 和 App Secret');
  const r: any = await (
    await fetch(`${base(app)}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: app.config.app_id, app_secret: s.app_secret }),
      signal: AbortSignal.timeout(10_000),
    })
  ).json();
  if (r.code) throw new Error(`飞书获取令牌失败 ${r.code}：${r.msg}`);
  tokens.set(app.id, { token: r.tenant_access_token, until: Date.now() + (r.expire - 300) * 1000 });
  return r.tenant_access_token as string;
}

function card(out: Outbound, decided?: string) {
  const elements: any[] = [{ tag: 'div', text: { tag: 'lark_md', content: (out.approval ? `**${out.approval.title}**\n${out.approval.summary}` : (out.markdown ?? out.text)).slice(0, 3000) } }];
  if (out.approval && !decided)
    elements.push({
      tag: 'action',
      actions: [
        { tag: 'button', text: { tag: 'plain_text', content: '同意，继续' }, type: 'primary', value: { zq_approval: out.approval.id, decision: 'approve' } },
        { tag: 'button', text: { tag: 'plain_text', content: '同意，本任务不再问' }, type: 'default', value: { zq_approval: out.approval.id, decision: 'approve', scope: 'session' } },
        { tag: 'button', text: { tag: 'plain_text', content: '不同意' }, type: 'danger', value: { zq_approval: out.approval.id, decision: 'reject' } },
      ],
    });
  if (decided) elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: decided }] });
  if (out.url) elements.push({ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '在网页打开' }, type: 'default', url: out.url }] });
  return { config: { wide_screen_mode: true }, header: { template: out.approval ? 'orange' : 'turquoise', title: { tag: 'plain_text', content: out.title ?? (out.approval ? '需要你确认' : '智能躯体') } }, elements };
}

async function sendRaw(app: Integration<Cfg>, idType: 'chat_id' | 'open_id', id: string, out: Outbound) {
  const token = await tenantToken(app);
  const useCard = !!(out.approval || out.markdown || out.url);
  const body = { receive_id: id, msg_type: useCard ? 'interactive' : 'text', content: JSON.stringify(useCard ? card(out) : { text: out.text }) };
  const r: any = await (
    await fetch(`${base(app)}/open-apis/im/v1/messages?receive_id_type=${idType}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  ).json();
  if (r.code === 99991663 || r.code === 99991661) tokens.delete(app.id);
  if (r.code) throw new Error(`飞书发送失败 ${r.code}：${r.msg}`);
}

export const feishu: ImProvider = {
  type: 'app.feishu',
  label: '飞书',
  async handle(app, ctx) {
    const s = getSecrets(app.id) as Sec;
    const raw = (await ctx.raw()).toString('utf8');
    let body: any = JSON.parse(raw || '{}');
    if (body.encrypt) {
      if (!s.encrypt_key) throw new ImError(400, '收到加密消息，但没有填写 Encrypt Key');
      // 有签名头时校验签名（URL 验证请求没有签名头）
      const sig = String(ctx.req.headers['x-lark-signature'] ?? '');
      if (sig) {
        const expect = feishuSignature(String(ctx.req.headers['x-lark-request-timestamp'] ?? ''), String(ctx.req.headers['x-lark-request-nonce'] ?? ''), s.encrypt_key, raw);
        if (!safeEqual(expect, sig)) throw new ImError(403, '签名校验失败');
      }
      body = JSON.parse(feishuDecrypt(s.encrypt_key, body.encrypt));
    }
    const token = body.token ?? body.header?.token;
    if (s.verification_token && token && !safeEqual(String(token), s.verification_token)) throw new ImError(403, 'Verification Token 不匹配');
    if (body.type === 'url_verification') return { body: { challenge: body.challenge } };

    const type = body.header?.event_type;
    // 卡片按钮（新版回调 card.action.trigger，或旧版消息卡片回调）
    const value = type === 'card.action.trigger' ? body.event?.action?.value : body.action?.value;
    if (value?.zq_approval) {
      const operator = body.event?.operator?.open_id ?? body.open_id ?? '';
      return { body: {}, action: { approvalId: String(value.zq_approval), decision: value.decision === 'approve' ? 'approve' : 'reject', scope: value.scope === 'session' ? 'session' : 'once', operator } };
    }
    if (type !== 'im.message.receive_v1') return { body: {} };
    const msg = body.event.message;
    const openId = body.event.sender?.sender_id?.open_id ?? '';
    if (msg.message_type !== 'text') return { body: {} };
    const text = String(JSON.parse(msg.content || '{}').text ?? '')
      .replace(/@_user_\d+/g, '')
      .trim();
    const isGroup = msg.chat_type === 'group';
    return {
      body: {},
      inbound: {
        chatKey: `${app.id}:${isGroup ? msg.chat_id : openId}`,
        label: `飞书 · ${isGroup ? '群聊' : '单聊'}`,
        text,
        reply: { chat_id: msg.chat_id },
        msgId: body.header?.event_id ?? msg.message_id,
        senderId: openId,
      },
    };
  },
  async send(app, reply, out) {
    await sendRaw(app as Integration<Cfg>, 'chat_id', reply.chat_id, out);
  },
  async sendToContact(app, contact, out) {
    if (!contact.feishu_open_id) return false;
    await sendRaw(app as Integration<Cfg>, 'open_id', contact.feishu_open_id, out);
    return true;
  },
  async test(app) {
    await tenantToken(app as Integration<Cfg>);
    return 'App ID 和 App Secret 正确，可以发消息';
  },
  actionResponse(decisionText) {
    return { toast: { type: 'success', content: decisionText } };
  },
};
