// 群机器人：企业微信 / 钉钉 / 飞书。在群里添加"自定义机器人"拿到 Webhook 地址即可，不需要企业管理员审批。
// 只允许发往三家官方域名，防止有人把地址改成内网地址。
import crypto from 'node:crypto';
import { findContact, getIntegration, getSecrets, listIntegrations, type Contact, type Integration } from '../store/integrations.ts';

export type BotConfig = { keyword?: string; auto_send?: boolean; note?: string; access?: 'all' | 'admin' | string[] };
export type BotSecrets = { webhook: string; secret?: string };

const HOSTS: Record<string, string[]> = {
  'bot.wecom': ['qyapi.weixin.qq.com'],
  'bot.dingtalk': ['oapi.dingtalk.com', 'api.dingtalk.com'],
  'bot.feishu': ['open.feishu.cn', 'open.larksuite.com'],
};
export const BOT_LABEL: Record<string, string> = { 'bot.wecom': '企业微信群机器人', 'bot.dingtalk': '钉钉群机器人', 'bot.feishu': '飞书群机器人' };

export function validateWebhook(type: string, url: string) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('Webhook 地址格式不对');
  }
  if (u.protocol !== 'https:' || !HOSTS[type]?.includes(u.hostname)) throw new Error(`${BOT_LABEL[type]}的地址应以 https://${HOSTS[type]?.[0]} 开头`);
}

// 钉钉加签：timestamp + "\n" + secret，用 secret 做 HmacSHA256，再 Base64、URL 编码
export function dingtalkSign(secret: string, ts: number) {
  return encodeURIComponent(crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64'));
}
// 飞书加签：以 timestamp + "\n" + secret 作为密钥，对空字符串做 HmacSHA256，再 Base64（时间戳单位为秒）
export function feishuSign(secret: string, tsSec: number) {
  return crypto.createHmac('sha256', `${tsSec}\n${secret}`).update('').digest('base64');
}

export type Mention = { all?: boolean; contacts: Contact[]; unknown: string[] };

export function resolveMentions(names: string[] = []): Mention {
  const m: Mention = { contacts: [], unknown: [] };
  for (const raw of names) {
    const n = raw.trim().replace(/^@/, '');
    if (!n) continue;
    if (['所有人', '全体', '全体成员', 'all', '@all'].includes(n)) m.all = true;
    else {
      const c = findContact(n);
      if (c) m.contacts.push(c);
      else m.unknown.push(n);
    }
  }
  return m;
}

export function buildBotPayload(type: string, text: string, mention: Mention, cfg: BotConfig, secret?: string, now = Date.now()) {
  const content = cfg.keyword && !text.includes(cfg.keyword) ? `【${cfg.keyword}】${text}` : text;
  if (type === 'bot.wecom') {
    const mobiles = mention.contacts.map((c) => c.mobile).filter(Boolean) as string[];
    const users = mention.contacts.map((c) => c.wecom_userid).filter(Boolean) as string[];
    if (mention.all) users.push('@all');
    return { query: '', body: { msgtype: 'text', text: { content, mentioned_list: users, mentioned_mobile_list: mobiles } } };
  }
  if (type === 'bot.dingtalk') {
    const mobiles = mention.contacts.map((c) => c.mobile).filter(Boolean) as string[];
    const userIds = mention.contacts.map((c) => c.dingtalk_userid).filter(Boolean) as string[];
    // 钉钉要求正文里包含 @手机号 才会高亮
    const tail = [...mobiles.map((m) => `@${m}`), ...userIds.map((u) => `@${u}`)].join(' ');
    const query = secret ? `&timestamp=${now}&sign=${dingtalkSign(secret, now)}` : '';
    return { query, body: { msgtype: 'text', text: { content: tail ? `${content}\n${tail}` : content }, at: { atMobiles: mobiles, atUserIds: userIds, isAtAll: !!mention.all } } };
  }
  // 飞书
  const ats = mention.contacts.filter((c) => c.feishu_open_id).map((c) => `<at user_id="${c.feishu_open_id}">${c.name}</at>`);
  if (mention.all) ats.unshift('<at user_id="all">所有人</at>');
  const body: Record<string, unknown> = { msg_type: 'text', content: { text: ats.length ? `${ats.join(' ')} ${content}` : content } };
  if (secret) {
    const ts = Math.floor(now / 1000);
    Object.assign(body, { timestamp: String(ts), sign: feishuSign(secret, ts) });
  }
  return { query: '', body };
}

export async function sendBot(bot: Integration<BotConfig>, text: string, mentionNames: string[] = []): Promise<string> {
  const s = getSecrets(bot.id) as BotSecrets;
  if (!s.webhook) throw new Error(`渠道「${bot.name}」还没有填写 Webhook 地址`);
  validateWebhook(bot.type, s.webhook);
  const mention = resolveMentions(mentionNames);
  const { query, body } = buildBotPayload(bot.type, text, mention, bot.config, s.secret);
  const res = await fetch(s.webhook + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const data: any = await res.json().catch(() => ({}));
  const code = data.errcode ?? data.code ?? data.StatusCode ?? (res.ok ? 0 : res.status);
  if (code !== 0) throw new Error(`${BOT_LABEL[bot.type]}返回错误 ${code}：${data.errmsg ?? data.msg ?? data.StatusMessage ?? res.statusText}${hint(bot.type, code, data)}`);
  const who = [mention.all ? '所有人' : '', ...mention.contacts.map((c) => c.name)].filter(Boolean);
  const missingId = mention.contacts.filter((c) => (bot.type === 'bot.feishu' ? !c.feishu_open_id : !c.mobile && !(bot.type === 'bot.wecom' ? c.wecom_userid : c.dingtalk_userid)));
  return [
    `已发送到「${bot.name}」${who.length ? `，并 @ 了 ${who.join('、')}` : ''}`,
    mention.unknown.length ? `通讯录里没有找到：${mention.unknown.join('、')}（没有 @ 到，可以在「连接 → 通讯录」里补充）` : '',
    missingId.length ? `${missingId.map((c) => c.name).join('、')} 缺少${bot.type === 'bot.feishu' ? '飞书 open_id' : '手机号'}，没能 @ 到` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function hint(type: string, code: number, data: any) {
  const msg = String(data.errmsg ?? data.msg ?? '');
  if (type === 'bot.dingtalk' && code === 310000) return /keywords/i.test(msg) ? '（消息里没有包含机器人设置的关键词，请在渠道里填写"关键词"）' : '（签名或 IP 校验没通过，请检查"加签密钥"）';
  if (type === 'bot.feishu' && code === 19021) return '（签名校验失败，请检查"签名校验密钥"）';
  if (type === 'bot.feishu' && code === 19024) return '（消息里没有包含机器人设置的关键词）';
  if (type === 'bot.wecom' && code === 93000) return '（Webhook 地址无效，机器人可能已被移出群）';
  return '';
}

export const listBots = () => listIntegrations('bot.') as Integration<BotConfig>[];
export const getBot = (id: string) => getIntegration(id) as Integration<BotConfig> | undefined;
