// 技能固化、回放与单步视觉自愈：
// - 探索成功一次后通过 skill_propose 经用户确认保存为参数化技能
// - 日常通过 skill_run 直接回放（桌面：UIA → 离线 OCR → 相对坐标 → 非写操作单步视觉自愈；网页：DOM 步骤回放）
import type { RiskLevel } from '../../../../packages/contracts/src/index.ts';
import { db, newId, now } from '../store/db.ts';
import * as repo from '../store/repo.ts';
import { canUseResource, normalizeAccess, type ResourceAccess } from '../store/permissions.ts';
import { listEvents } from '../store/events.ts';
import { runJob } from '../nodes/hub.ts';
import { lookAtImage } from './models.ts';
import { parseDecision, screenHasText, toSendKeys, type Observation, type OpTrace, type TraceEntry } from './operator.ts';
import { normalizeSteps, runWeb, webConnectors, webRisk, type WebStep } from '../connectors/browser.ts';
import { sandbox } from '../sandbox/index.ts';

export type SkillParam = { name: string; sample: string };
export type DesktopSkillStep = TraceEntry;
export type Skill = {
  id: string;
  name: string;
  description: string;
  kind: 'desktop' | 'web';
  target: string;
  params: SkillParam[];
  steps: (DesktopSkillStep | WebStep)[];
  done_when: string | null;
  version: number;
  enabled: boolean;
  access: ResourceAccess;
  runs: number;
  fails: number;
  heals: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

const IRREVERSIBLE_RE = /发送|提交|确认支付|付款|支付|删除|移除|确定删除|下单|购买|保存|发布|转账|send|submit|delete|remove|pay|purchase|publish|confirm/i;

function rowToSkill(r: any): Skill {
  let acc: ResourceAccess = 'all';
  try {
    acc = normalizeAccess(r.access ? JSON.parse(r.access) : 'all');
  } catch {}
  return {
    ...r,
    params: JSON.parse(r.params),
    steps: JSON.parse(r.steps),
    enabled: !!r.enabled,
    access: acc,
  };
}

export function listSkills(onlyEnabled = false, userId?: string): Skill[] {
  const sql = onlyEnabled ? 'SELECT * FROM skills WHERE enabled = 1 ORDER BY runs DESC, updated_at DESC' : 'SELECT * FROM skills ORDER BY enabled DESC, runs DESC, updated_at DESC';
  const all = (db.prepare(sql).all() as any[]).map(rowToSkill);
  return userId ? all.filter((s) => canUseResource(userId, s.access)) : all;
}

export function getSkill(id: string): Skill | undefined {
  const r = db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as any;
  return r ? rowToSkill(r) : undefined;
}

export function findSkillByName(nameOrId: string, userId?: string): Skill | undefined {
  const all = listSkills(true, userId);
  return all.find((s) => s.id === nameOrId || s.name === nameOrId) ?? all.find((s) => s.name.includes(nameOrId) || nameOrId.includes(s.name));
}

export function saveSkill(input: {
  id?: string;
  name: string;
  description: string;
  kind: 'desktop' | 'web';
  target: string;
  params: SkillParam[];
  steps: (DesktopSkillStep | WebStep)[];
  done_when?: string | null;
  created_by?: string;
}): Skill {
  const t = now();
  const existing = input.id ? getSkill(input.id) : (db.prepare('SELECT * FROM skills WHERE name = ?').get(input.name.trim()) as any);
  if (existing) {
    db.prepare('UPDATE skills SET name = ?, description = ?, kind = ?, target = ?, params = ?, steps = ?, done_when = ?, version = version + 1, updated_at = ? WHERE id = ?').run(
      input.name.trim(),
      input.description.trim(),
      input.kind,
      input.target.trim(),
      JSON.stringify(input.params),
      JSON.stringify(input.steps),
      input.done_when?.trim() || null,
      t,
      existing.id,
    );
    return getSkill(existing.id)!;
  }
  const id = newId('skl');
  db.prepare(
    'INSERT INTO skills (id, name, description, kind, target, params, steps, done_when, version, enabled, runs, fails, heals, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 0, 0, ?, ?, ?)',
  ).run(
    id,
    input.name.trim(),
    input.description.trim(),
    input.kind,
    input.target.trim(),
    JSON.stringify(input.params),
    JSON.stringify(input.steps),
    input.done_when?.trim() || null,
    input.created_by ?? 'agent',
    t,
    t,
  );
  return getSkill(id)!;
}

export function setSkillEnabled(id: string, enabled: boolean): Skill {
  const s = getSkill(id);
  if (!s) throw new Error('技能不存在');
  db.prepare('UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, now(), id);
  return getSkill(id)!;
}

export function setSkillAccess(id: string, access: unknown): Skill {
  const s = getSkill(id);
  if (!s) throw new Error('技能不存在');
  db.prepare('UPDATE skills SET access = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(normalizeAccess(access)), now(), id);
  return getSkill(id)!;
}

export function deleteSkill(id: string) {
  db.prepare('DELETE FROM skills WHERE id = ?').run(id);
}

function replaceSamples(text: string | undefined, params: SkillParam[]): string | undefined {
  if (!text) return text;
  let out = text;
  for (const p of params) {
    if (p.name && p.sample) out = out.split(p.sample).join(`{{${p.name}}}`);
  }
  return out;
}

export function applyParams(text: string | undefined, values: Record<string, string>): string {
  return String(text ?? '').replace(/\{\{(\w+)\}\}/g, (_, k) => values[k] ?? '');
}

// 纯函数：把桌面操作轨迹参数化、去重并标记不可逆步骤
export function buildSkillFromTrace(trace: Pick<OpTrace, 'steps' | 'targetWindow' | 'doneWhen'>, params: SkillParam[]): DesktopSkillStep[] {
  const out: DesktopSkillStep[] = [];
  for (const raw of trace.steps) {
    const s: DesktopSkillStep = {
      ...raw,
      text: replaceSamples(raw.text, params),
      desc: replaceSamples(raw.desc, params) ?? raw.desc,
      loc: raw.loc ? { ...raw.loc, ocr: replaceSamples(raw.loc.ocr, params), uia: raw.loc.uia ? { ...raw.loc.uia, name: replaceSamples(raw.loc.uia.name, params) ?? raw.loc.uia.name } : undefined } : undefined,
      irreversible: raw.irreversible || IRREVERSIBLE_RE.test(`${raw.desc} ${raw.loc?.uia?.name ?? ''} ${raw.loc?.ocr ?? ''}`),
    };
    const prev = out.at(-1);
    if (prev && s.act !== 'wait' && JSON.stringify(prev) === JSON.stringify(s)) continue;
    out.push(s);
  }
  return out;
}

// 从当前会话的成功 web_operate 调用中提取网页技能步骤并参数化
export function buildSkillFromWeb(sessionId: string, connectorName: string, params: SkillParam[]): WebStep[] {
  const events = listEvents(sessionId);
  const okIds = new Set(events.filter((e) => e.type === 'tool_call.finished' && (e.payload as any).name === 'web_operate' && (e.payload as any).ok).map((e) => (e.payload as any).tool_use_id));
  const rawSteps: WebStep[] = [];
  for (const e of events) {
    if (e.type !== 'tool_call.started') continue;
    const p = e.payload as any;
    if (p.name !== 'web_operate' || !okIds.has(p.tool_use_id)) continue;
    const sys = String(p.input?.system ?? '');
    if (connectorName && sys && sys !== connectorName && !sys.includes(connectorName) && !connectorName.includes(sys)) continue;
    const { steps } = normalizeSteps(p.input?.steps ?? []);
    for (const st of steps) {
      if (st.do === 'screenshot') continue;
      rawSteps.push({
        ...st,
        value: replaceSamples(st.value, params),
        option: replaceSamples(st.option, params),
        text: replaceSamples(st.text, params),
        url: replaceSamples(st.url, params),
      });
    }
  }
  return rawSteps;
}

export function skillRisk(s: Skill): RiskLevel {
  if (s.kind === 'desktop') {
    return (s.steps as DesktopSkillStep[]).some((st) => st.irreversible) ? 'L2' : 'L1';
  }
  const c = webConnectors().find((x) => x.name === s.target);
  return c ? webRisk(c, s.steps) : 'L2';
}

export function describeSkillSteps(s: Pick<Skill, 'kind' | 'steps'>, values: Record<string, string> = {}): string {
  if (s.kind === 'desktop') {
    return (s.steps as DesktopSkillStep[]).map((st, i) => `${i + 1}. ${applyParams(st.desc, values)}${st.irreversible ? '（不可撤销）' : ''}`).join('\n');
  }
  return (s.steps as WebStep[]).map((st, i) => `${i + 1}. ${st.do} ${applyParams(st.label || st.text || st.selector || st.url || '', values)} ${st.value ? `= ${applyParams(st.value, values)}` : ''}`.trim()).join('\n');
}

function normText(s: string) {
  return String(s ?? '').replace(/[\s：:]/g, '').toLowerCase();
}

async function runDesktopSkill(
  ctx: { sessionId: string; runId?: string; signal?: AbortSignal; progress?: (t: string, img?: string) => void },
  skill: Skill,
  nodeId: string,
  values: Record<string, string>,
): Promise<string> {
  const steps = skill.steps as DesktopSkillStep[];
  const log: string[] = [];
  let healed = false;
  await runJob(nodeId, 'ui', { steps: [{ do: 'banner', text: `智能躯体正在回放技能「${skill.name}」…` }] }, 15_000).catch(() => {});
  try {
    for (let i = 0; i < steps.length; i++) {
      if (ctx.signal?.aborted) throw new Error('任务已停止');
      const st = steps[i];
      const win = st.window || skill.target;
      const desc = applyParams(st.desc, values);
      ctx.progress?.(`[技能 ${i + 1}/${steps.length}] ${desc}`);

      if (st.act === 'focus') {
        await runJob(nodeId, 'ui', { steps: [{ do: 'focus', window: win }, { do: 'sleep', ms: 250 }] }, 30_000);
        log.push(`${i + 1}. 切换到「${win}」`);
      } else if (st.act === 'launch') {
        await runJob(nodeId, 'ui', { steps: [{ do: 'launch', app: applyParams(st.text, values) }] }, 45_000);
        log.push(`${i + 1}. 启动「${applyParams(st.text, values)}」`);
      } else if (st.act === 'wait') {
        await new Promise((r) => setTimeout(r, Math.min(st.ms ?? 800, 10_000)));
        log.push(`${i + 1}. 等待`);
      } else if (st.act === 'type') {
        const text = applyParams(st.text, values);
        const r = await runJob(nodeId, 'ui', { steps: [{ do: 'focus', window: win }, { do: 'type_text', text, expect_foreground: win }, { do: 'sleep', ms: 250 }] }, 30_000);
        const err = (r?.steps ?? []).find((x: any) => x?.error);
        if (err) throw new Error(`第 ${i + 1} 步（${desc}）失败：${err.error}`);
        log.push(`${i + 1}. 输入「${text}」`);
      } else if (st.act === 'key') {
        const keys = toSendKeys(st.keys || 'enter');
        const r = await runJob(nodeId, 'ui', { steps: [{ do: 'focus', window: win }, { do: 'keys', keys, expect_foreground: win }, { do: 'sleep', ms: 300 }] }, 30_000);
        const err = (r?.steps ?? []).find((x: any) => x?.error);
        if (err) throw new Error(`第 ${i + 1} 步（${desc}）失败：${err.error}`);
        log.push(`${i + 1}. 按键 ${st.keys}`);
      } else if (st.act === 'click') {
        let done = false;
        // 1. 控件树（UIA）
        if (!done && st.loc?.uia?.name) {
          const r = await runJob(nodeId, 'ui', { steps: [{ do: 'click', window: win, name: applyParams(st.loc.uia.name, values), type: st.loc.uia.type }] }, 30_000).catch(() => null);
          if (r && !(r.steps ?? []).some((x: any) => x?.error)) done = true;
        }
        // 2. 离线 OCR 文字定位
        let shot: any = null;
        if (!done && st.loc?.ocr) {
          shot = await runJob(nodeId, 'screenshot', { window: win, marks: true, ocr: true, max_width: 1100, format: 'jpeg' }, 45_000).catch(() => null);
          const want = normText(applyParams(st.loc.ocr, values));
          const hit = (shot?.texts ?? []).find((t: any) => normText(t.text) === want) ?? (shot?.texts ?? []).find((t: any) => normText(t.text).includes(want));
          if (hit) {
            const r = await runJob(nodeId, 'ui', { steps: [{ do: 'click_at', x: Math.round(hit.left + hit.width / 2), y: Math.round(hit.top + hit.height / 2) }] }, 30_000).catch(() => null);
            if (r && !(r.steps ?? []).some((x: any) => x?.error)) done = true;
          }
        }
        // 3. 相对窗口坐标
        if (!done && st.loc?.rel) {
          if (!shot) shot = await runJob(nodeId, 'screenshot', { window: win, marks: true, ocr: true, max_width: 1100, format: 'jpeg' }, 45_000).catch(() => null);
          if (shot && !shot.blank && shot.width > 0) {
            const x = Math.round(shot.left + (st.loc.rel[0] / 1000) * shot.width);
            const y = Math.round(shot.top + (st.loc.rel[1] / 1000) * shot.height);
            const r = await runJob(nodeId, 'ui', { steps: [{ do: 'click_at', x, y }] }, 30_000).catch(() => null);
            if (r && !(r.steps ?? []).some((x: any) => x?.error)) done = true;
          }
        }
        // 4. 单步视觉自愈（仅允许非不可撤销步骤！）
        if (!done) {
          if (st.irreversible) {
            throw new Error(`第 ${i + 1} 步（${desc}）是不可撤销操作，所有定位方式均失败；为保证安全不做自动视觉自愈，请改用 computer_task 重新探索并确认。`);
          }
          if (!shot) shot = await runJob(nodeId, 'screenshot', { window: win, marks: true, ocr: true, max_width: 1100, format: 'jpeg' }, 45_000);
          if (!shot?.data) throw new Error(`第 ${i + 1} 步（${desc}）定位失败且无法截图自愈`);
          const marksList = (shot.marks ?? []).map((m: any) => `[${m.id}] ${m.type}「${m.name}」`).join('\n');
          const healPrompt = `界面可能发生了变化，请在这张窗口截图里找到需要点击的目标：「${desc}」。\n编号元素：\n${marksList}\n只返回一个 JSON：{"action":{"type":"click","mark":编号或"x":0~1000,"y":0~1000},"thought":"理由"}`;
          const d = parseDecision(
            await lookAtImage(repo.getSettings(), { data: shot.data, mime: 'image/jpeg' }, healPrompt, ctx.signal, (u) => {
              if (ctx.runId) repo.addRunTokens(ctx.runId, u.input + u.output);
            }),
          );
          const act = d.action;
          if (act.type !== 'click') throw new Error(`第 ${i + 1} 步（${desc}）视觉自愈未能给出点击位置`);
          const m = act.mark ? (shot.marks ?? []).find((k: any) => k.id === act.mark) : undefined;
          const x = m ? Math.round(m.left + m.width / 2) : Math.round(shot.left + (Number(act.x ?? 500) / 1000) * shot.width);
          const y = m ? Math.round(m.top + m.height / 2) : Math.round(shot.top + (Number(act.y ?? 500) / 1000) * shot.height);
          const r = await runJob(nodeId, 'ui', { steps: [{ do: 'click_at', x, y }] }, 30_000);
          const err = (r?.steps ?? []).find((x: any) => x?.error);
          if (err) throw new Error(`第 ${i + 1} 步（${desc}）视觉自愈后点击仍失败：${err.error}`);
          // 把自愈后的新定位写回技能
          st.loc = {
            uia: m && m.type !== 'Text' && m.name ? { name: m.name, type: m.type } : st.loc?.uia,
            ocr: m?.name || st.loc?.ocr,
            rel: [Math.round(((x - shot.left) / Math.max(1, shot.width)) * 1000), Math.round(((y - shot.top) / Math.max(1, shot.height)) * 1000)],
          };
          healed = true;
          log.push(`${i + 1}. ${desc}（视觉自愈成功，已更新技能定位）`);
        } else {
          log.push(`${i + 1}. ${desc}`);
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    // 完成后若有 done_when，用离线 OCR 核对
    let verifyNote = '';
    if (skill.done_when) {
      const want = applyParams(skill.done_when, values);
      const s = await runJob(nodeId, 'screenshot', { window: skill.target, ocr: true, max_width: 1100, format: 'jpeg' }, 45_000).catch(() => null);
      if (s && (s.texts?.length ?? 0) > 0) {
        const obs: Observation = { data: '', left: s.left, top: s.top, width: s.width, height: s.height, texts: s.texts };
        verifyNote = screenHasText(obs, want) ? `\n系统核对：已在屏幕上看到「${want}」。` : `\n提醒：屏幕上没有认出「${want}」，请人工确认一眼。`;
      }
    }

    db.prepare('UPDATE skills SET runs = runs + 1, heals = heals + ?, version = version + ?, steps = ?, updated_at = ? WHERE id = ?').run(
      healed ? 1 : 0,
      healed ? 1 : 0,
      JSON.stringify(steps),
      now(),
      skill.id,
    );
    return `技能「${skill.name}」回放完成（共 ${steps.length} 步${healed ? '，含单步视觉自愈并已更新版本' : '，本次 0 视觉模型调用'}）：\n${log.join('\n')}${verifyNote}`;
  } catch (e) {
    db.prepare('UPDATE skills SET runs = runs + 1, fails = fails + 1, updated_at = ? WHERE id = ?').run(now(), skill.id);
    throw e;
  } finally {
    await runJob(nodeId, 'ui', { steps: [{ do: 'banner', text: '' }] }, 15_000).catch(() => {});
  }
}

export async function runSkill(
  ctx: { sessionId: string; runId?: string; signal?: AbortSignal; progress?: (t: string, img?: string) => void },
  skill: Skill,
  values: Record<string, string>,
  nodeId?: string,
): Promise<string> {
  if (!skill.enabled) throw new Error(`技能「${skill.name}」已被停用`);
  if (skill.kind === 'desktop') {
    if (!nodeId) throw new Error('执行桌面技能需要指定执行节点（node）');
    return runDesktopSkill(ctx, skill, nodeId, values);
  }
  const c = webConnectors().find((x) => x.name === skill.target || x.id === skill.target);
  if (!c) throw new Error(`找不到网页系统「${skill.target}」，请检查「连接 → 业务系统」`);
  const substituted = (skill.steps as WebStep[]).map((st) => ({
    ...st,
    value: st.value !== undefined ? applyParams(st.value, values) : undefined,
    option: st.option !== undefined ? applyParams(st.option, values) : undefined,
    text: st.text !== undefined ? applyParams(st.text, values) : undefined,
    url: st.url !== undefined ? applyParams(st.url, values) : undefined,
  }));
  try {
    const out = await runWeb(c, substituted, {
      sessionId: ctx.sessionId,
      readFile: (p) => sandbox.readFile(ctx.sessionId, p),
      writeFile: (p, b) => sandbox.writeFile(ctx.sessionId, p, b),
    });
    const failed = /第 \d+ 步.*失败/.test(out);
    db.prepare('UPDATE skills SET runs = runs + 1, fails = fails + ?, updated_at = ? WHERE id = ?').run(failed ? 1 : 0, now(), skill.id);
    return `技能「${skill.name}」${failed ? '执行中遇到失败（可用 web_operate 从失败步继续）' : '回放完成'}：\n${out}`;
  } catch (e) {
    db.prepare('UPDATE skills SET runs = runs + 1, fails = fails + 1, updated_at = ? WHERE id = ?').run(now(), skill.id);
    throw e;
  }
}
