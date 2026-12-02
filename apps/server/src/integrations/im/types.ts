import type { Ctx } from '../../http/router.ts';
import type { Contact, Integration } from '../../store/integrations.ts';

export type ReplyTarget = Record<string, any>;

// 收到的一条用户消息（已验签、解密、去掉 @机器人）
export type Inbound = { chatKey: string; label: string; text: string; reply: ReplyTarget; msgId: string; senderId: string };
// 卡片按钮审批
export type CardAction = { approvalId: string; decision: 'approve' | 'reject'; operator: string; scope?: 'once' | 'session' };

export type Outbound = {
  title?: string;
  text: string; // 纯文本（不支持富文本的地方用它）
  markdown?: string; // 支持 Markdown 的地方优先用它
  approval?: { id: string; title: string; summary: string };
  url?: string; // "在网页打开"的链接
};

export type HandleResult = { status?: number; body: string | object; contentType?: string; inbound?: Inbound; action?: CardAction };

export interface ImProvider {
  type: 'app.wecom' | 'app.dingtalk' | 'app.feishu';
  label: string;
  handle(app: Integration, ctx: Ctx): Promise<HandleResult>;
  send(app: Integration, reply: ReplyTarget, out: Outbound): Promise<void>;
  sendToContact(app: Integration, contact: Contact, out: Outbound): Promise<boolean>; // 没有对应账号时返回 false
  test(app: Integration): Promise<string>;
  // 卡片按钮点完之后的回应（飞书可以直接更新卡片）
  actionResponse?(decisionText: string): object;
}

export const COMMANDS_HELP = '可以直接回复：同意 / 不同意 来处理审批；「新任务 …」开始一件新的事；「进度」查看当前任务；「停止」结束当前任务。';

export class ImError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
