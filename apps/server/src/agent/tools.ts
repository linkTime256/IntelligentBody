// 工具注册表。对 Agent 统一呈现为"名称 + 说明 + 参数 Schema"，与 MCP 工具定义保持一致。
// 风险等级：L0 只读、L1 可撤销的写、L2 正式提交、L3 不可逆 / 对外。L2 及以上需要用户确认。
import fs from 'node:fs';
import path from 'node:path';
import type { PlanItem, RiskLevel } from '../../../../packages/contracts/src/index.ts';
import { config } from '../config.ts';
import { appendEvent } from '../store/events.ts';
import * as repo from '../store/repo.ts';
import { BlockedError, safeFetch } from '../net/safe-fetch.ts';
import { quotaBytes, quotaCheck, sandbox, touch, usage } from '../sandbox/index.ts';
import { integrationTools } from './integration-tools.ts';
import { searchKnowledge } from '../store/knowledge.ts';
import { checkSubmission, recordSubmission } from '../store/dedup.ts';
import { preview, readTable, TableError, toCsv, toRecords, type Table } from '../services/table.ts';

// 交付的文件复制到沙箱之外单独保存，沙箱销毁后依然可以下载
export const deliveriesDir = path.join(config.dataDir, 'deliveries');
fs.mkdirSync(deliveriesDir, { recursive: true });
const CLEANUP = /^\s*(rm|del|rmdir|rd)\b/i;

export type ToolCtx = {
  sessionId: string;
  runId: string;
  signal: AbortSignal;
  toolUseId?: string;
  progress?: (text: string, image?: string) => void; // 长时间的操作边做边报告（显示在步骤下面）
};

export type Tool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  risk: (input: any) => RiskLevel;
  idempotent: boolean;
  title: (input: any) => string; // 给人看的一句话
  summary?: (input: any) => string; // 审批卡片上的说明
  preview?: (input: any) => string | undefined; // 审批卡片上显示的截图（工作区里的路径）
  hidden?: boolean; // 不给模型看（只供系统内部和测试使用）
  run: (ctx: ToolCtx, input: any) => Promise<string>;
  // 需要用户在界面上作答的工具（例如勾选数据）：ask 生成问题，用户回答后 answer 给出结果
  ask?: (ctx: ToolCtx, input: any) => Promise<Question | string>;
  answer?: (ctx: ToolCtx, input: any, answer: Answer) => Promise<string>;
};

export type Question = { title: string; note?: string; source?: string; columns: string[]; rows: string[][]; total: number; multiple: boolean; preselect: 'all' | 'none' };
export type Answer = { rows: number[]; note?: string };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });

// 会影响整台电脑或用户正在用的程序的命令：结束进程、关机、改注册表、删整个目录、改系统服务。每次都要用户确认，不能"本任务不再问"
export const SYSTEM_DANGER =
  /\b(taskkill|tskill|stop-process|kill|pkill|killall|shutdown|restart-computer|stop-computer|logoff|reg\s+(add|delete|import)|remove-item[^|;&]*-recurse|rd\s+\/s|rmdir\s+\/s|del\s+\/[sfq]|format|diskpart|bcdedit|sc(\.exe)?\s+(stop|delete|config)|stop-service|set-service|netsh|schtasks|wmic[^|;&]*(delete|terminate)|set-executionpolicy|set-itemproperty[^|;&]*hk(lm|cu))\b/i;
const DANGEROUS = /\b(rm\s+-rf?|rmdir|del\s+\/|format\b|mkfs|shutdown|reboot|sudo|chmod\s+-R|curl[^|]*\|\s*(ba)?sh|wget[^|]*\|\s*(ba)?sh|git\s+push|npm\s+publish)\b/i;

const MAX_PICK_ROWS = 2000;

async function loadTable(ctx: ToolCtx, i: any): Promise<Table | string> {
  if (Array.isArray(i.rows) && i.rows.length) {
    const recs = i.rows.map((r: any) => (r && typeof r === 'object' && !Array.isArray(r) ? r : { 值: r }));
    const columns = [...new Set(recs.flatMap((r: any) => Object.keys(r)))] as string[];
    return { sheet: '数据', sheets: ['数据'], columns, rows: recs.map((r: any) => columns.map((c) => (r[c] === null || r[c] === undefined ? '' : typeof r[c] === 'object' ? JSON.stringify(r[c]) : String(r[c])))) };
  }
  if (!i.file) return '请提供 file（工作区里的表格文件）或 rows（数据数组）';
  const buf = await sandbox.readFile(ctx.sessionId, String(i.file));
  if (!buf) return `工作区里没有文件 ${i.file}。如果文件在用户电脑上，先用 desktop_fetch_file 取回来。`;
  try {
    return readTable(buf, String(i.file), i.sheet ? String(i.sheet) : undefined);
  } catch (e) {
    if (e instanceof TableError) return e.message;
    return `读取表格失败：${(e as Error).message}`;
  }
}

function pickColumns(t: Table, cols?: unknown): Table {
  if (!Array.isArray(cols) || !cols.length) return t;
  const idx = cols.map((c) => t.columns.indexOf(String(c))).filter((k) => k >= 0);
  if (!idx.length) return t;
  return { ...t, columns: idx.map((k) => t.columns[k]), rows: t.rows.map((r) => idx.map((k) => r[k] ?? '')) };
}

const safeBase = (s: string) => (s.split(/[\\/]/).pop() ?? 'data').replace(/\.[^.]+$/, '').replace(/[^\w一-龥-]+/g, '_').slice(0, 40) || 'data';

export const tools: Tool[] = [
  {
    name: 'read_table',
    description:
      '读取工作区里的表格文件（Excel .xlsx、CSV、TSV、JSON），返回列名、行数和前几行预览，自动处理中文编码和 Excel 日期。可以选工作表，也可以另存为 UTF-8 的 CSV / JSON 方便后续用脚本处理。',
    input_schema: obj(
      {
        file: str('工作区里的文件路径'),
        sheet: str('工作表名称，默认第一个'),
        limit: { type: 'number', description: '预览多少行，默认 30' },
        save_as: str('另存为的路径，扩展名 .csv 或 .json（可选）'),
      },
      ['file'],
    ),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `读取表格 ${path.basename(String(i.file ?? ''))}`,
    async run(ctx, i) {
      touch(ctx.sessionId);
      const t = await loadTable(ctx, i);
      if (typeof t === 'string') return t;
      let saved = '';
      if (i.save_as) {
        const out = String(i.save_as);
        const content = out.endsWith('.json') ? JSON.stringify(toRecords(t.columns, t.rows), null, 1) : toCsv(t.columns, t.rows);
        await sandbox.writeFile(ctx.sessionId, out, content);
        saved = `\n\n已另存为 ${out}`;
      }
      return preview(t, Math.min(Number(i.limit ?? 30), 200)) + saved;
    },
  },
  {
    name: 'ask_user_select',
    description: `把一张表格展示给用户预览，让用户勾选要处理的行（例如要录入系统的记录），等用户选好后返回选中的数据。
数据来源二选一：file（工作区里的 xlsx / csv / json）或 rows（对象数组）。最多展示 ${MAX_PICK_ROWS} 行，更多时先筛选。
用户选好后，选中的数据会保存成 CSV 和 JSON 文件，并在结果里列出来。在把数据录入业务系统或桌面软件之前，用它让用户确认要处理哪些数据。`,
    input_schema: obj(
      {
        title: str('卡片标题，说明选来做什么，例如"选择要录入 ERP 的订单"'),
        file: str('工作区里的表格文件'),
        sheet: str('工作表名称，默认第一个'),
        rows: { type: 'array', description: '直接给数据（对象数组），和 file 二选一', items: { type: 'object' } },
        columns: { type: 'array', items: { type: 'string' }, description: '只展示这些列（默认全部）' },
        multiple: { type: 'boolean', description: '是否可以多选，默认 true' },
        preselect: { type: 'string', enum: ['all', 'none'], description: '默认全部选中还是都不选，默认 all' },
        note: str('给用户的补充说明（可选）'),
      },
      ['title'],
    ),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => i.title || '请选择数据',
    async run() {
      return '这个工具需要用户在界面上作答';
    },
    async ask(ctx, i) {
      const t = await loadTable(ctx, i);
      if (typeof t === 'string') return t;
      if (!t.rows.length) return '表格里没有数据行，不需要用户选择。';
      const shown = pickColumns(t, i.columns);
      return {
        title: String(i.title || '请选择要处理的数据'),
        note: i.note ? String(i.note) : undefined,
        source: i.file ? `${path.basename(String(i.file))}${t.sheets.length > 1 ? ` · ${t.sheet}` : ''}` : undefined,
        columns: shown.columns,
        rows: shown.rows.slice(0, MAX_PICK_ROWS),
        total: t.rows.length,
        multiple: i.multiple !== false,
        preselect: i.preselect === 'none' ? 'none' : 'all',
      };
    },
    async answer(ctx, i, a) {
      const t = await loadTable(ctx, i);
      if (typeof t === 'string') return `用户已选择，但重新读取数据失败：${t}`;
      const idx = [...new Set(a.rows)].filter((k) => Number.isInteger(k) && k >= 0 && k < Math.min(t.rows.length, MAX_PICK_ROWS)).sort((x, y) => x - y);
      const note = a.note?.trim() ? `\n用户补充：${a.note.trim()}` : '';
      if (!idx.length) return `用户一行都没有选。${note}\n请问用户接下来怎么做，不要自行处理任何数据。`;
      const rows = idx.map((k) => t.rows[k]);
      const base = `selected/${safeBase(String(i.file ?? i.title ?? 'data'))}-${Date.now().toString(36)}`;
      const recs = toRecords(t.columns, rows).map((r, k) => ({ 行号: idx[k] + 1, ...r }));
      await sandbox.writeFile(ctx.sessionId, `${base}.csv`, toCsv(t.columns, rows));
      await sandbox.writeFile(ctx.sessionId, `${base}.json`, JSON.stringify(recs, null, 1));
      const show = recs.slice(0, 50);
      return `用户选中了 ${idx.length} 行（共 ${t.rows.length} 行），行号：${idx.map((k) => k + 1).join(', ').slice(0, 400)}${note}
已保存：${base}.csv、${base}.json
${JSON.stringify(show, null, 1)}${recs.length > 50 ? `\n…（还有 ${recs.length - 50} 行，见 ${base}.json）` : ''}
只处理这些选中的行，逐条处理并在最后说明每条的结果（成功 / 失败及原因）。`;
    },
  },
  {
    name: 'run_command',
    description: '在云端电脑的工作区里执行一条命令（安装依赖、运行脚本、处理数据等）。返回合并后的标准输出和错误输出。单条命令最长运行 120 秒。',
    input_schema: obj({ command: str('要执行的命令'), purpose: str('用一句话说明这条命令要做什么，会展示给用户') }, ['command']),
    risk: (i) => (SYSTEM_DANGER.test(String(i.command)) ? 'L3' : DANGEROUS.test(String(i.command)) ? 'L2' : 'L1'),
    idempotent: false,
    title: (i) => i.purpose || `运行 ${String(i.command).slice(0, 60)}`,
    summary: (i) => `将在云端电脑执行可能有破坏性的命令：\n${i.command}`,
    async run(ctx, i) {
      touch(ctx.sessionId);
      const cmd = String(i.command);
      // 严重超出配额时只允许清理类命令
      if ((await usage(ctx.sessionId)) > quotaBytes() * 1.5 && !CLEANUP.test(cmd)) return (await quotaCheck(ctx.sessionId)) ?? '';
      const r = await sandbox.exec(ctx.sessionId, cmd, ctx.signal);
      const head = r.timedOut ? '（命令超时被终止）\n' : `（退出码 ${r.exitCode}）\n`;
      await usage(ctx.sessionId, true);
      const warn = await quotaCheck(ctx.sessionId);
      return head + (r.output || '（没有输出）') + (warn ? `\n\n注意：${warn}` : '');
    },
  },
  {
    name: 'write_file',
    description: '在工作区里新建或覆盖一个文本文件。',
    input_schema: obj({ path: str('相对工作区的路径，如 report/summary.md'), content: str('文件完整内容') }, ['path', 'content']),
    risk: () => 'L1',
    idempotent: true,
    title: (i) => `写入 ${i.path}`,
    async run(ctx, i) {
      touch(ctx.sessionId);
      const bytes = Buffer.byteLength(String(i.content));
      const over = await quotaCheck(ctx.sessionId, bytes);
      if (over) return over;
      await sandbox.writeFile(ctx.sessionId, String(i.path), String(i.content));
      return `已写入 ${i.path}（${bytes} 字节）`;
    },
  },
  {
    name: 'read_file',
    description: '读取工作区里的文本文件。大文件可用 offset / limit 按行分段读取。',
    input_schema: obj({ path: str('相对工作区的路径'), offset: { type: 'number', description: '起始行（从 1 开始）' }, limit: { type: 'number', description: '读取行数' } }, ['path']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `读取 ${i.path}`,
    async run(ctx, i) {
      touch(ctx.sessionId);
      const buf = await sandbox.readFile(ctx.sessionId, String(i.path));
      if (!buf) return `文件不存在：${i.path}`;
      const lines = buf.toString('utf8').split('\n');
      const start = Math.max(1, Number(i.offset ?? 1));
      const end = i.limit ? start - 1 + Number(i.limit) : lines.length;
      return lines.slice(start - 1, end).map((l, k) => `${start + k}\t${l}`).join('\n') + (end < lines.length ? `\n…（共 ${lines.length} 行）` : '');
    },
  },
  {
    name: 'list_files',
    description: '列出工作区里的文件和文件夹。',
    input_schema: obj({ path: str('相对工作区的路径，默认根目录') }),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `查看 ${i.path || '工作区'}`,
    async run(ctx, i) {
      touch(ctx.sessionId);
      const entries = await sandbox.list(ctx.sessionId, String(i.path || '.'));
      return entries.map((e) => (e.dir ? `${e.path}/` : `${e.path}  (${e.size} 字节)`)).join('\n') || '（空）';
    },
  },
  {
    name: 'deliver_file',
    description: '把工作区里的文件交付给用户。用户会在对话里看到可下载的文件卡片。最终成果（报告、表格、程序等）一定要用这个工具交付。',
    input_schema: obj({ path: str('相对工作区的路径'), name: str('展示给用户的文件名，默认用原文件名') }, ['path']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `交付 ${i.name || path.basename(String(i.path))}`,
    async run(ctx, i) {
      const buf = await sandbox.readFile(ctx.sessionId, String(i.path));
      if (!buf) return `文件不存在：${i.path}`;
      if (buf.length > 200 * 1024 * 1024) return '文件超过 200 MB，无法交付';
      const name = String(i.name || path.basename(String(i.path))).replace(/[\\/:*?"<>|]/g, '_');
      const size = buf.length;
      const f = repo.addFile(ctx.sessionId, name, String(i.path), size);
      fs.writeFileSync(path.join(deliveriesDir, f.id), buf);
      appendEvent(ctx.sessionId, ctx.runId, 'file.delivered', { file_id: f.id, name, path: String(i.path), size });
      return `已交付给用户：${name}`;
    },
  },
  {
    name: 'update_plan',
    description: '更新任务清单，让离开的用户回来一眼看到进度。多步骤任务开始时先列清单，每完成一步就更新一次。',
    input_schema: obj(
      {
        items: {
          type: 'array',
          items: obj({ text: str('步骤'), status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } }, ['text', 'status']),
        },
      },
      ['items'],
    ),
    risk: () => 'L0',
    idempotent: true,
    title: () => '更新任务清单',
    async run(ctx, i) {
      const items = (Array.isArray(i.items) ? i.items : []) as PlanItem[];
      appendEvent(ctx.sessionId, ctx.runId, 'plan.updated', { items });
      return `任务清单已更新（${items.filter((x) => x.status === 'done').length}/${items.length} 完成）`;
    },
  },
  {
    name: 'web_fetch',
    description: '读取一个网页或接口的文本内容（只读）。',
    input_schema: obj({ url: str('完整网址，以 http:// 或 https:// 开头') }, ['url']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `读取 ${String(i.url).replace(/^https?:\/\//, '').slice(0, 50)}`,
    async run(ctx, i) {
      let r;
      try {
        r = await safeFetch(String(i.url), { signal: ctx.signal });
      } catch (e) {
        if (e instanceof BlockedError) return `已拦截：${e.message}`;
        throw e;
      }
      const plain = r.text
        .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      return `HTTP ${r.status}${r.truncated ? '（内容过大，已截断）' : ''}\n${plain.slice(0, 15000)}`;
    },
  },
  {
    name: 'memory_list',
    description: '列出用户的记忆文件（路径与首行）。',
    input_schema: obj({}),
    risk: () => 'L0',
    idempotent: true,
    title: () => '查看记忆',
    async run(ctx) {
      const files = repo.listMemory(repo.sessionOwner(ctx.sessionId));
      return files.length ? files.map((f) => `${f.path}（版本 ${f.version}）：${f.content.split('\n').find((l) => l.trim()) ?? ''}`).join('\n') : '还没有记忆文件';
    },
  },
  {
    name: 'memory_read',
    description: '读取一个记忆文件的完整内容和版本号。',
    input_schema: obj({ path: str('如 /preferences.md') }, ['path']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `读取记忆 ${i.path}`,
    async run(ctx, i) {
      const f = repo.readMemory(repo.sessionOwner(ctx.sessionId), String(i.path));
      return f ? `版本 ${f.version}\n${f.content}` : '该记忆文件不存在（新建时 if_version 传 0）';
    },
  },
  {
    name: 'memory_write',
    description:
      '保存用户明确要求记住的内容（只记用户亲口说的，不记推测；不记密码、证件号、健康等敏感信息）。写入前先 memory_read 拿到版本号，用 if_version 防止覆盖；新建文件 if_version 传 0。偏好写入 /preferences.md，身份写入 /profile.md，长期事项写入 /areas/<主题>.md。',
    input_schema: obj(
      { path: str('记忆文件路径'), content: str('文件完整内容，每条事实一行，以 "- " 开头'), if_version: { type: 'number' }, summary: str('一句话说明这次记住了什么，会展示给用户') },
      ['path', 'content', 'if_version', 'summary'],
    ),
    risk: () => 'L1',
    idempotent: true,
    title: (i) => `保存记忆：${i.summary ?? i.path}`,
    async run(ctx, i) {
      if (!repo.memoryEnabled(repo.sessionOwner(ctx.sessionId))) return '用户已关闭记忆功能，未保存';
      if (/(密码|password|身份证|银行卡|\b\d{15,19}\b)/i.test(String(i.content))) return '内容疑似包含敏感信息（密码、证件号或卡号），按规则不保存';
      try {
        const f = repo.writeMemory(repo.sessionOwner(ctx.sessionId), String(i.path), String(i.content), Number(i.if_version), 'agent');
        appendEvent(ctx.sessionId, ctx.runId, 'memory.saved', { path: f.path, summary: String(i.summary ?? '') });
        return `已保存（版本 ${f.version}）`;
      } catch (e) {
        if (e instanceof repo.VersionConflict) return `版本冲突：当前版本是 ${e.current?.version ?? 0}，内容如下，请合并后重试：\n${e.current?.content ?? ''}`;
        throw e;
      }
    },
  },
  {
    name: 'knowledge_search',
    description: '检索公司共享知识库（制度、流程手册、报销标准、产品目录等）。遇到组织规则、业务制度、操作规范相关问题时优先检索。',
    input_schema: obj({ query: str('检索关键词或问题'), top_k: { type: 'number', description: '返回条数，默认 5' } }, ['query']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `检索知识库：${String(i.query ?? '').slice(0, 30)}`,
    async run(ctx, i) {
      const hits = searchKnowledge(repo.sessionOwner(ctx.sessionId), String(i.query ?? ''), Number(i.top_k ?? 5));
      if (!hits.length) return '知识库里没有找到相关内容。';
      return hits.map((h, idx) => `【${idx + 1}. ${h.title}（${h.category}）】\n${h.content}`).join('\n\n');
    },
  },
  {
    name: 'submission_check',
    description: '往 ERP / 业务系统录入工单、订单、发票前先查重，检查同一单号是否已经被录入过，防止重复提交。',
    input_schema: obj({ system: str('目标系统名称，如"采购ERP"'), biz_id: str('唯一业务编号，如工单号、发票号') }, ['system', 'biz_id']),
    risk: () => 'L0',
    idempotent: true,
    title: (i) => `查重：${i.system} · ${i.biz_id}`,
    async run(_ctx, i) {
      const hit = checkSubmission(String(i.system ?? ''), String(i.biz_id ?? ''));
      if (!hit) return `未发现重复记录：${i.system} 中尚未登记「${i.biz_id}」，可以继续录入。`;
      return `⚠️ 发现重复记录：「${i.biz_id}」已于 ${hit.created_at} 录入过「${hit.system}」（${hit.summary}${hit.ref_no ? `，系统单号：${hit.ref_no}` : ''}）。请向用户确认后再决定是否重复提交。`;
    },
  },
  {
    name: 'submission_record',
    description: '确认已成功提交到 ERP / 业务系统并回读单号后，登记到查重台账，防止后续重复录入。',
    input_schema: obj(
      { system: str('目标系统名称'), biz_id: str('唯一业务编号（如工单号）'), summary: str('简短摘要'), ref_no: str('目标系统返回的单号（可选）') },
      ['system', 'biz_id', 'summary'],
    ),
    risk: () => 'L1',
    idempotent: true,
    title: (i) => `登记已录入台账：${i.biz_id}`,
    async run(ctx, i) {
      const rec = recordSubmission({ system: String(i.system ?? ''), bizId: String(i.biz_id ?? ''), summary: String(i.summary ?? ''), refNo: i.ref_no ? String(i.ref_no) : undefined, sessionId: ctx.sessionId });
      return `已登记查重台账（${rec.system} · ${i.biz_id}${rec.ref_no ? ` → ${rec.ref_no}` : ''}）。`;
    },
  },
];

export const toolMap = new Map(tools.map((t) => [t.name, t]));

// 核心工具 + 按当前配置生成的对接工具（按用户权限过滤；渠道、系统、节点变化后，下一步就能用上）
export function allTools(userId?: string): Tool[] {
  const extra = integrationTools(userId).filter((t) => !toolMap.has(t.name));
  return [...tools, ...extra];
}
export function findTool(name: string, userId?: string): Tool | undefined {
  return toolMap.get(name) ?? integrationTools(userId).find((t) => t.name === name);
}

// 同一个任务里"不再询问"的范围：同一个工具 + 同一台电脑 / 同一个系统
export function grantKey(name: string, input: any) {
  return `${name}:${input?.node ?? input?.system ?? input?.bot ?? input?.channel ?? ''}`;
}

export function needsApproval(risk: RiskLevel) {
  return risk === 'L2' || risk === 'L3';
}
