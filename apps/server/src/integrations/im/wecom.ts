// 企业微信自建应用：接收消息（回调模式）+ 主动发消息（应用消息）。
// 管理后台 → 应用管理 → 自建应用 → 接收消息 → 设置 API 接收：填 URL、Token、EncodingAESKey。
// 2022 年后新建的应用需要在"企业可信 IP"里加上本服务器的出口 IP，才能主动发消息。
import { getSecrets, type Integration } from '../../store/integrations.ts';
import { safeEqual, wecomDecrypt, wecomSignature, xmlValue } from './crypto.ts';
import { ImError, type ImProvider, type Outbound } from './types.ts';

type Cfg = { corp_id: string; agent_id: string; api_base?: string };
type Sec = { secret: string; token: string; aes_key: string };

const tokens = new Map<string, { token: string; until: number }>();
const base = (app: Integration<Cfg>) => (app.config.api_base || 'https://qyapi.weixin.qq.com').replace(/\/$/, '');

async function accessToken(app: Integration<Cfg>): Promise<string> {
  const c = tokens.get(app.id);
  if (c && c.until > Date.now()) return c.token;
  const s = getSecrets(app.id) as Sec;
  if (!app.config.corp_id || !s.secret) throw new Error('请填写企业 ID 和应用 Secret');
  const r: any = await (await fetch(`${base(app)}/cgi-bin/gettoken?corpid=${encodeURIComponent(app.config.corp_id)}&corpsecret=${encodeURIComponent(s.secret)}`, { signal: AbortSignal.timeout(10_000) })).json();
  if (r.errcode) throw new Error(`企业微信获取令牌失败 ${r.errcode}：${r.errmsg}`);
  tokens.set(app.id, { token: r.access_token, until: Date.now() + (r.expires_in - 300) * 1000 });
  return r.access_token;
}

async function post(app: Integration<Cfg>, path: string, body: unknown) {
  const token = await accessToken(app);
  const r: any = await (await fetch(`${base(app)}${path}?access_token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })).json();
  if (r.errcode === 40014 || r.errcode === 42001) tokens.delete(app.id);
  if (r.errcode) throw new Error(`企业微信发送失败 ${r.errcode}：${r.errmsg}${r.errcode === 60020 ? '（服务器 IP 不在企业可信 IP 里）' : ''}`);
  return r;
}

function message(app: Integration<Cfg>, touser: string, out: Outbound) {
  const agentid = Number(app.config.agent_id);
  if (out.approval) {
    // 文本卡片：点"去处理"打开网页；也可以直接回复"同意 / 不同意"
    const desc = `<div class="highlight">${esc(out.approval.title)}</div><div class="gray">${esc(out.approval.summary).slice(0, 400)}</div><div class="normal">回复「同意」或「不同意」即可处理；回复「都同意」则这个任务里同类操作不再询问</div>`;
    if (out.url) return { touser, agentid, msgtype: 'textcard', textcard: { title: out.title ?? '需要你确认', description: desc, url: out.url, btntxt: '去处理' } };
    return { touser, agentid, msgtype: 'text', text: { content: `${out.title ?? '需要你确认'}\n${out.approval.title}\n${out.approval.summary}\n\n回复「同意」「都同意」或「不同意」` } };
  }
  if (out.markdown) return { touser, agentid, msgtype: 'markdown', markdown: { content: `${out.title ? `**${out.title}**\n` : ''}${out.markdown}${out.url ? `\n[在网页打开](${out.url})` : ''}` } };
  return { touser, agentid, msgtype: 'text', text: { content: out.text } };
}
const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);

export const wecom: ImProvider = {
  type: 'app.wecom',
  label: '企业微信',
  async handle(app, ctx) {
    const s = getSecrets(app.id) as Sec;
    if (!s.token || !s.aes_key) throw new ImError(400, '请先填写 Token 和 EncodingAESKey');
    const q = ctx.query;
    const sig = q.get('msg_signature') ?? '';
    const ts = q.get('timestamp') ?? '';
    const nonce = q.get('nonce') ?? '';
    // 配置回调时的 URL 验证
    if (ctx.req.method === 'GET') {
      const echo = q.get('echostr') ?? '';
      if (!safeEqual(wecomSignature(s.token, ts, nonce, echo), sig)) throw new ImError(403, '签名校验失败');
      return { body: wecomDecrypt(s.aes_key, echo).message, contentType: 'text/plain' };
    }
    const xml = (await ctx.raw()).toString('utf8');
    const enc = xmlValue(xml, 'Encrypt');
    if (!safeEqual(wecomSignature(s.token, ts, nonce, enc), sig)) throw new ImError(403, '签名校验失败');
    const { message: inner, receiveId } = wecomDecrypt(s.aes_key, enc);
    if (app.config.corp_id && receiveId !== app.config.corp_id) throw new ImError(403, '企业 ID 不匹配');
    if (xmlValue(inner, 'MsgType') !== 'text') return { body: '' }; // 只处理文字消息
    const from = xmlValue(inner, 'FromUserName');
    return {
      body: '', // 企业微信要求 5 秒内回应，回复内容改为异步通过应用消息发送
      inbound: { chatKey: `${app.id}:${from}`, label: `企业微信 · ${from}`, text: xmlValue(inner, 'Content'), reply: { touser: from }, msgId: xmlValue(inner, 'MsgId'), senderId: from },
    };
  },
  async send(app, reply, out) {
    await post(app as Integration<Cfg>, '/cgi-bin/message/send', message(app as Integration<Cfg>, reply.touser, out));
  },
  async sendToContact(app, contact, out) {
    if (!contact.wecom_userid) return false;
    await this.send(app, { touser: contact.wecom_userid }, out);
    return true;
  },
  async test(app) {
    await accessToken(app as Integration<Cfg>);
    return '企业 ID 和 Secret 正确，可以发消息';
  },
};
