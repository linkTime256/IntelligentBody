// 微信固化发消息流程（快捷键 + 离线 Windows OCR 核对 + 单窗口截图审批，0 次看图模型调用）
import crypto from 'node:crypto';
import { runJob } from '../nodes/hub.ts';
import { sandbox } from '../sandbox/index.ts';
import * as repo from '../store/repo.ts';
import { screenHasText, type Observation } from './operator.ts';

export type WechatDraft = {
  id: string;
  sessionId: string;
  nodeId: string;
  contact: string;
  message: string;
  image: string;
  updated: number;
};

type Ctx = { sessionId: string; progress?: (text: string, image?: string) => void };

const WECHAT_WIN = '微信';

export function getWechatDraft(id: string): WechatDraft | undefined {
  return repo.loadOperatorOp<WechatDraft>(id, 'wechat');
}

function checkStepError(r: any, label: string) {
  const err = (r?.steps ?? []).find((x: any) => x && typeof x === 'object' && 'error' in x);
  if (err) throw new Error(`${label}失败：${String(err.error).trim()}`);
}

async function captureWechat(nodeId: string, sessionId: string, draftId: string, seq: number): Promise<{ obs: Observation; image: string }> {
  const r = await runJob(nodeId, 'screenshot', { window: WECHAT_WIN, ocr: true, max_width: 1100, format: 'jpeg' }, 45_000);
  if (r.blank) throw new Error('微信窗口截到的是一片空白（可能缩在托盘或屏幕已锁定），请先把微信窗口打开到桌面上再试');
  const image = `screens/${draftId}/${String(seq).padStart(3, '0')}.jpg`;
  await sandbox.writeFile(sessionId, image, Buffer.from(r.data, 'base64'));
  const obs: Observation = {
    data: '',
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
    blank: r.blank,
    texts: r.texts ?? [],
    foreground: r.foreground || r.window,
    locked: !!r.locked,
  };
  return { obs, image };
}

export async function prepareWechatMessage(ctx: Ctx, nodeId: string, contact: string, message: string): Promise<string> {
  const who = contact.trim();
  const msg = message.trim();
  if (!who) throw new Error('联系人名称不能为空');
  if (!msg) throw new Error('消息内容不能为空');

  const id = `wx${crypto.randomBytes(3).toString('hex')}`;
  await runJob(nodeId, 'ui', { steps: [{ do: 'banner', text: `智能躯体正在微信里准备给「${who}」发消息…` }] }, 15_000).catch(() => {});
  try {
    // 1. 切到微信窗口 → Ctrl+F 聚焦搜索框 → 粘贴联系人名称
    ctx.progress?.(`切换到微信并搜索「${who}」`);
    const r1 = await runJob(
      nodeId,
      'ui',
      {
        steps: [
          { do: 'focus', window: WECHAT_WIN },
          { do: 'sleep', ms: 300 },
          { do: 'keys', keys: '^f', expect_foreground: WECHAT_WIN },
          { do: 'sleep', ms: 250 },
          { do: 'keys', keys: '^a', expect_foreground: WECHAT_WIN },
          { do: 'type_text', text: who, expect_foreground: WECHAT_WIN },
          { do: 'sleep', ms: 700 },
        ],
      },
      45_000,
    );
    checkStepError(r1, '搜索联系人');

    // 2. 离线 OCR 核对搜索结果中确实包含联系人名字
    const s1 = await captureWechat(nodeId, ctx.sessionId, id, 1);
    if (s1.obs.locked) throw new Error('电脑处于锁屏状态，请先解锁电脑');
    if ((s1.obs.texts?.length ?? 0) > 0 && !screenHasText(s1.obs, who)) {
      throw new Error(`在微信搜索结果里没有认出「${who}」，为防发错人已停止。请确认微信里有这位联系人（或先手动打开微信窗口）。`);
    }

    // 3. 回车进入聊天窗口 → 粘贴消息内容（不发送，等待用户审批）
    ctx.progress?.(`打开与「${who}」的聊天窗口并填入消息内容`, s1.image);
    const r2 = await runJob(
      nodeId,
      'ui',
      {
        steps: [
          { do: 'focus', window: WECHAT_WIN },
          { do: 'keys', keys: '{ENTER}', expect_foreground: WECHAT_WIN },
          { do: 'sleep', ms: 500 },
          { do: 'type_text', text: msg, expect_foreground: WECHAT_WIN },
          { do: 'sleep', ms: 300 },
        ],
      },
      45_000,
    );
    checkStepError(r2, '填入消息');

    // 4. 截取微信窗口作为审批卡片预览图，持久化草稿
    const s2 = await captureWechat(nodeId, ctx.sessionId, id, 2);
    ctx.progress?.('已填好消息，等待你确认发送', s2.image);
    const draft: WechatDraft = { id, sessionId: ctx.sessionId, nodeId, contact: who, message: msg, image: s2.image, updated: Date.now() };
    repo.saveOperatorOp(id, 'wechat', ctx.sessionId, draft, draft.updated);

    return `已在微信里打开「${who}」的聊天窗口并填好消息（准备编号 ${id}，尚未发送）。请直接调用 wechat_send（draft_id: ${id}），系统会把微信窗口截图展示给用户确认，同意后再按回车发送。`;
  } finally {
    await runJob(nodeId, 'ui', { steps: [{ do: 'banner', text: '' }] }, 15_000).catch(() => {});
  }
}

export async function confirmWechatSend(ctx: Ctx, draftId: string): Promise<string> {
  const draft = getWechatDraft(draftId);
  if (!draft) throw new Error('微信发送草稿已过期或不存在，请重新调用 wechat_prepare 准备');

  await runJob(draft.nodeId, 'ui', { steps: [{ do: 'banner', text: `智能躯体正在向「${draft.contact}」发送微信消息…` }] }, 15_000).catch(() => {});
  try {
    // 强制先切回微信窗口，彻底避免浏览器点"同意"抢走焦点
    ctx.progress?.(`切回微信窗口并发送给「${draft.contact}」`);
    const r = await runJob(
      draft.nodeId,
      'ui',
      {
        steps: [
          { do: 'focus', window: WECHAT_WIN },
          { do: 'sleep', ms: 350 },
          { do: 'keys', keys: '{ENTER}', expect_foreground: WECHAT_WIN },
          { do: 'sleep', ms: 600 },
        ],
      },
      45_000,
    );
    checkStepError(r, '发送消息');

    const s = await captureWechat(draft.nodeId, ctx.sessionId, draft.id, 3);
    repo.deleteOperatorOp(draft.id);
    const snippet = draft.message.slice(0, 12);
    const verified = (s.obs.texts?.length ?? 0) > 0 && screenHasText(s.obs, snippet);
    ctx.progress?.(verified ? '已发送并在微信窗口核对到消息内容' : '已按下回车发送', s.image);
    return verified
      ? `已向微信联系人「${draft.contact}」发送消息：「${draft.message}」（系统已在微信窗口核对到该内容，截图：${s.image}）。`
      : `已在微信窗口向「${draft.contact}」按下回车发送消息：「${draft.message}」（截图：${s.image}，建议留意微信窗口确认）。`;
  } finally {
    await runJob(draft.nodeId, 'ui', { steps: [{ do: 'banner', text: '' }] }, 15_000).catch(() => {});
  }
}
