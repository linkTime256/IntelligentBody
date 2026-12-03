// 屏幕模板缓存与通用取数工具（desktop_extract）：
// 第一次遇到某个软件界面时用纯文本/看图模型学习字段相对锚点的位置并缓存为模板；
// 以后再遇到同一界面直接套用模板裁剪区域做离线 OCR + 规则校验，基本 0 Token。
import { db, newId, now } from '../store/db.ts';
import * as repo from '../store/repo.ts';
import { runJob } from '../nodes/hub.ts';
import { askText, lookAtImage } from './models.ts';
import { appOf, type TextBox } from './operator.ts';

export type FieldSpec = { name: string; pattern?: string; required?: boolean };
export type TemplateField = {
  name: string;
  anchor: string;
  dx: number;
  dy: number;
  w: number;
  h: number;
  pattern?: string;
};
export type ScreenTemplate = {
  id: string;
  app_key: string;
  name: string;
  anchors: string[];
  fields: TemplateField[];
  version: number;
  hits: number;
  created_at: string;
  updated_at: string;
};

export function appKeyOf(windowTitle: string): string {
  const base = appOf(windowTitle) || windowTitle.trim();
  return base.replace(/[#№]?\d[\d\-_.]*/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || windowTitle.trim().slice(0, 60);
}

const norm = (s: string) => String(s ?? '').replace(/[\s：:]/g, '').toLowerCase();

function boxOverlap(a: { left: number; top: number; width: number; height: number }, b: { left: number; top: number; width: number; height: number }): number {
  const ix = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
  const iy = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  const area = Math.max(1, b.width * b.height);
  return (ix * iy) / area;
}

export type MatchResult = {
  matched: boolean;
  hitRatio: number;
  values: Record<string, string>;
  issues: string[];
};

// 纯函数：检查锚点命中率 >= 60%，按锚点 + 偏移量区域提取 OCR 文字并用正则校验
export function matchTemplate(ocrTexts: TextBox[], tpl: Pick<ScreenTemplate, 'anchors' | 'fields'>, requested: FieldSpec[]): MatchResult {
  if (!tpl.anchors.length || !ocrTexts.length) return { matched: false, hitRatio: 0, values: {}, issues: ['无锚点或无识别文字'] };
  const findAnchor = (anchor: string) => {
    const na = norm(anchor);
    return ocrTexts.find((t) => norm(t.text) === na) ?? ocrTexts.find((t) => norm(t.text).includes(na));
  };
  let hits = 0;
  for (const a of tpl.anchors) if (findAnchor(a)) hits++;
  const hitRatio = hits / tpl.anchors.length;
  if (hitRatio < 0.6) return { matched: false, hitRatio, values: {}, issues: [`锚点命中率不足（${Math.round(hitRatio * 100)}%）`] };

  const values: Record<string, string> = {};
  const issues: string[] = [];
  for (const req of requested) {
    const tf = tpl.fields.find((f) => f.name === req.name);
    if (!tf) {
      issues.push(`模板里缺少字段「${req.name}」`);
      continue;
    }
    const ab = findAnchor(tf.anchor);
    if (!ab) {
      issues.push(`找不到字段「${req.name}」的锚点「${tf.anchor}」`);
      continue;
    }
    const zone = { left: ab.left + tf.dx, top: ab.top + tf.dy, width: Math.max(20, tf.w), height: Math.max(16, tf.h) };
    const picked = ocrTexts
      .filter((t) => boxOverlap(zone, t) >= 0.35 && norm(t.text) !== norm(tf.anchor))
      .sort((x, y) => x.top - y.top || x.left - y.left);
    let val = picked.map((t) => t.text.trim()).join(' ').trim();
    // 兼容“标签：值”落在同一个 OCR 文本框里的情况
    if (!val && norm(ab.text).length > norm(tf.anchor).length) {
      val = ab.text.replace(new RegExp(`^.*${tf.anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[：:\\s]*`), '').trim();
    }
    values[req.name] = val;
    if (req.required !== false && !val) issues.push(`字段「${req.name}」为空`);
    const pat = req.pattern || tf.pattern;
    if (val && pat) {
      try {
        if (!new RegExp(pat).test(val)) issues.push(`字段「${req.name}」的值「${val}」不符合格式 ${pat}`);
      } catch {
        // 忽略非法正则
      }
    }
  }
  return { matched: true, hitRatio, values, issues };
}

export function listTemplates(appKey?: string): ScreenTemplate[] {
  const rows = (appKey
    ? db.prepare('SELECT * FROM screen_templates WHERE app_key = ? ORDER BY hits DESC, updated_at DESC').all(appKey)
    : db.prepare('SELECT * FROM screen_templates ORDER BY hits DESC, updated_at DESC').all()) as any[];
  return rows.map((r) => ({ ...r, anchors: JSON.parse(r.anchors), fields: JSON.parse(r.fields) }));
}

export function saveTemplate(input: { id?: string; app_key: string; name: string; anchors: string[]; fields: TemplateField[] }): ScreenTemplate {
  const t = now();
  if (input.id) {
    db.prepare('UPDATE screen_templates SET name = ?, anchors = ?, fields = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
      input.name,
      JSON.stringify(input.anchors),
      JSON.stringify(input.fields),
      t,
      input.id,
    );
    return listTemplates(input.app_key).find((x) => x.id === input.id)!;
  }
  const id = newId('tpl');
  db.prepare('INSERT INTO screen_templates (id, app_key, name, anchors, fields, version, hits, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)').run(
    id,
    input.app_key,
    input.name,
    JSON.stringify(input.anchors),
    JSON.stringify(input.fields),
    t,
    t,
  );
  return listTemplates(input.app_key).find((x) => x.id === id)!;
}

export function forgetTemplates(windowOrKey: string): number {
  const k = appKeyOf(windowOrKey);
  const r = db.prepare('DELETE FROM screen_templates WHERE app_key = ? OR name LIKE ?').run(k, `%${windowOrKey.trim()}%`);
  return Number(r.changes ?? 0);
}

function parseJsonObject(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? text;
  const s = fenced.indexOf('{');
  const e = fenced.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try {
    return JSON.parse(fenced.slice(s, e + 1));
  } catch {
    return null;
  }
}

async function learnTemplate(
  ctx: { runId?: string; signal?: AbortSignal },
  appKey: string,
  windowTitle: string,
  ocrTexts: TextBox[],
  imageData: string,
  fields: FieldSpec[],
  existingId?: string,
): Promise<{ values: Record<string, string>; template?: ScreenTemplate; mode: string }> {
  const settings = repo.getSettings();
  const list = ocrTexts.map((t, i) => `[${i + 1}] "${t.text}" @(${t.left},${t.top},${t.width}x${t.height})`).join('\n');
  const prompt = `下面是从软件窗口「${windowTitle}」通过 OCR 识别出的全部文字和坐标：
${list}

请从中抽取以下字段：
${fields.map((f) => `- ${f.name}${f.pattern ? `（格式正则：${f.pattern}）` : ''}`).join('\n')}

只返回一个 JSON，不要多余说明：
{
  "values": { "字段名": "抽出来的纯值（去掉标签名）" },
  "mapping": { "字段名": { "anchor_id": 标签文字的编号(数字), "value_id": 值文字的编号(数字) } }
}`;

  const onUsage = (u: { input: number; output: number }) => {
    if (ctx.runId) repo.addRunTokens(ctx.runId, u.input + u.output);
  };
  let parsed: any = null;
  let mode = '新学习（纯文本）';
  try {
    parsed = parseJsonObject(await askText(settings, prompt, ctx.signal, onUsage));
  } catch {
    parsed = null;
  }
  const hasValues = parsed?.values && fields.some((f) => String(parsed.values[f.name] ?? '').trim());
  if (!hasValues && imageData) {
    mode = '新学习（看图兜底）';
    parsed = parseJsonObject(await lookAtImage(settings, { data: imageData, mime: 'image/jpeg' }, prompt, ctx.signal, onUsage));
  }
  if (!parsed?.values) throw new Error('模型未能从界面文字中抽取出有效字段');

  const values: Record<string, string> = {};
  for (const f of fields) values[f.name] = String(parsed.values[f.name] ?? '').trim();

  // 根据模型返回的 anchor_id / value_id 计算相对偏移并生成模板
  const tplFields: TemplateField[] = [];
  const anchors = new Set<string>();
  const mapping = parsed.mapping ?? {};
  for (const f of fields) {
    const m = mapping[f.name];
    const ab = m?.anchor_id ? ocrTexts[Number(m.anchor_id) - 1] : undefined;
    const vb = m?.value_id ? ocrTexts[Number(m.value_id) - 1] : undefined;
    if (ab && vb) {
      const anchorText = ab.text.replace(/[：:\s]+.*$/, '').trim() || ab.text.trim();
      anchors.add(anchorText);
      tplFields.push({
        name: f.name,
        anchor: anchorText,
        dx: vb.left - ab.left - 8,
        dy: vb.top - ab.top - 6,
        w: Math.max(vb.width + 40, 120),
        h: Math.max(vb.height + 16, 28),
        pattern: f.pattern,
      });
    }
  }
  let template: ScreenTemplate | undefined;
  if (tplFields.length > 0 && anchors.size > 0) {
    template = saveTemplate({ id: existingId, app_key: appKey, name: windowTitle.slice(0, 60), anchors: [...anchors], fields: tplFields });
  }
  return { values, template, mode };
}

export async function extractFields(
  ctx: { runId?: string; signal?: AbortSignal },
  nodeId: string,
  window: string,
  fields: FieldSpec[],
): Promise<string> {
  if (!fields.length) throw new Error('fields 不能为空，请指定要抽取的字段名');
  const shot: any = await runJob(nodeId, 'screenshot', { window, ocr: true, max_width: 1200, format: 'jpeg' }, 45_000);
  if (shot.blank) throw new Error(`窗口「${window}」截到的是一片空白，请确认该窗口已打开在桌面上`);
  const texts: TextBox[] = shot.texts ?? [];
  if (!texts.length) throw new Error(`在窗口「${window}」上没有识别出任何文字`);

  const title = shot.window || shot.foreground || window;
  const appKey = appKeyOf(title);
  const existing = listTemplates(appKey);

  // 1. 先尝试套用已有模板（0 Token！）
  for (const tpl of existing) {
    const m = matchTemplate(texts, tpl, fields);
    if (m.matched && m.issues.length === 0) {
      db.prepare('UPDATE screen_templates SET hits = hits + 1, updated_at = ? WHERE id = ?').run(now(), tpl.id);
      return `来源：套用模板（${tpl.app_key} v${tpl.version}，累计命中 ${tpl.hits + 1} 次，本次 0 Token）\n抽取结果：\n${JSON.stringify(m.values, null, 2)}`;
    }
  }

  // 2. 未命中或校验未通过 → 学习/更新模板
  const learned = await learnTemplate(ctx, appKey, title, texts, shot.data ?? '', fields, existing[0]?.id);
  const issues: string[] = [];
  for (const f of fields) {
    const v = learned.values[f.name] ?? '';
    if (f.required !== false && !v) issues.push(`「${f.name}」未抽到`);
    if (v && f.pattern) {
      try {
        if (!new RegExp(f.pattern).test(v)) issues.push(`「${f.name}」的值「${v}」不符合格式 ${f.pattern}`);
      } catch {}
    }
  }
  const tplNote = learned.template ? `，已缓存模板（${learned.template.app_key} v${learned.template.version}，下次同界面自动 0 Token 提取）` : '';
  const warn = issues.length ? `\n校验提醒：${issues.join('；')}` : '';
  return `来源：${learned.mode}${tplNote}\n抽取结果：\n${JSON.stringify(learned.values, null, 2)}${warn}`;
}
