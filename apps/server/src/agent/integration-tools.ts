// 对接外部的工具：发消息、业务系统接口、网页系统、执行节点（内网 / 桌面软件）、定时任务与催办。
// 工具列表按当前配置动态生成：配置了什么，Agent 就能用什么；说明里会列出可用的渠道、系统和节点名称。
import path from 'node:path';
import type { RiskLevel } from '../../../../packages/contracts/src/index.ts';
import { BOT_LABEL, listBots, sendBot } from '../integrations/bots.ts';
import { providers, sendToPerson } from '../integrations/im/gateway.ts';
import { listContacts, listIntegrations, findIntegrationByName, type Integration } from '../store/integrations.ts';
import { callConnector, formatResult, httpConnectors, normalizeOps, opInputSchema, opToCall, riskFor, type HttpCfg } from '../connectors/http.ts';
import { describeSteps, runWeb, STEP_GUIDE, STEP_SCHEMA, webConnectors, webRisk, type WebCfg } from '../connectors/browser.ts';
import { findNode, JOB_LABEL, listNodes, nodeOnline, runJob } from '../nodes/hub.ts';
import { deleteSchedule, describeSchedule, getSchedule, listSchedules, saveSchedule } from '../scheduler/scheduler.ts';
import { createFollowupPlan, getFollowupPlan, listFollowupPlans, markFollowupDone } from '../scheduler/followup.ts';
import { sandbox, touch } from '../sandbox/index.ts';
import { canUseResource } from '../store/permissions.ts';
import { confirmStep, getOp, startTask, type OpTrace } from './operator.ts';
import { confirmWechatSend, getWechatDraft, prepareWechatMessage } from './wechat.ts';
import { extractFields, extractTable, forgetTemplates, type FieldSpec } from './extract.ts';
import { buildSkillFromTrace, buildSkillFromWeb, describeSkillSteps, findSkillByName, listSkills, runSkill, saveSkill, skillRisk, type SkillParam } from './skills.ts';
import * as repo from '../store/repo.ts';
import { SYSTEM_DANGER, type Tool, type ToolCtx } from './tools.ts';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });
const strArr = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 16) || 'sys';

async function saveToWorkspace(ctx: ToolCtx, p: string, data: Buffer) {
  await sandbox.writeFile(ctx.sessionId, p, data);
  return `已保存到工作区 ${p}（${data.length} 字节）`;
}

// ---------- 发消息 ----------
function notifyTool(userId?: string): Tool {
  const bots = listBots().filter((b) => b.enabled && canUseResource(userId, b.config.access));
  const apps = listIntegrations('app.').filter((a) => a.enabled && canUseResource(userId, a.config.access));
  const contacts = listContacts();
  const channelList = bots.map((b) => `「${b.name}」（${BOT_LABEL[b.type]}${b.config.auto_send ? '，免确认' : ''}）`).join('、');
  const desc = [
    '发送消息到企业微信 / 钉钉 / 飞书。',
    bots.length ? `可用的群：${channelList}。用 channel 指定群，用 mention 指定要 @ 的人（填通讯录里的姓名，或"所有人"）。` : '还没有配置群机器人。',
    apps.length ? `也可以不填 channel，用 to 直接私信通讯录里的人（通过${apps.map((a) => providers[a.type]?.label).join('、')}应用）。` : '',
    contacts.length ? `通讯录：${contacts.slice(0, 60).map((c) => c.name).join('、')}${contacts.length > 60 ? ' 等' : ''}。` : '',
    '对外发送不可撤回，平台会按渠道设置决定是否需要用户确认。',
  ]
    .filter(Boolean)
    .join('');
  const resolveBot = (name?: string) => (name ? bots.find((b) => b.name === name) ?? bots.find((b) => b.name.includes(name) || name.includes(b.name)) : bots.length === 1 ? bots[0] : undefined);
  return {
    name: 'notify_send',
    description: desc,
    input_schema: obj(
      {
        message: str('消息内容，写清楚事情、要求和截止时间'),
        channel: str(bots.length ? `群的名称，可选：${bots.map((b) => b.name).join('、')}` : '群的名称'),
        mention: strArr('在群里要 @ 的人（通讯录姓名），或 ["所有人"]'),
        to: strArr('私信给这些人（通讯录姓名）。不填 channel 时使用'),
      },
      ['message'],
    ),
    risk: (i) => {
      const bot = !i.to?.length || i.channel ? resolveBot(i.channel) : undefined;
      return bot?.config.auto_send ? 'L1' : 'L3';
    },
    idempotent: false,
    title: (i) => (i.channel || (!i.to?.length && bots.length === 1) ? `发消息到「${resolveBot(i.channel)?.name ?? i.channel}」` : i.to?.length ? `私信 ${i.to.join('、')}` : '发送消息'),
    summary: (i) => [i.channel || !i.to?.length ? `发到：${resolveBot(i.channel)?.name ?? i.channel ?? '（未指定）'}` : `私信：${(i.to ?? []).join('、')}`, i.mention?.length ? `@：${i.mention.join('、')}` : '', `内容：\n${i.message}`].filter(Boolean).join('\n'),
    async run(ctx, i) {
      const msg = String(i.message ?? '').trim();
      if (!msg) return '消息内容不能为空';
      if (i.to?.length && !i.channel) {
        if (!apps.length) return '还没有配置企业微信 / 钉钉 / 飞书应用，无法私信。可以改为发到群里，或在「连接 → IM 应用」里配置。';
        const lines = [];
        for (const name of i.to) lines.push(await sendToPerson(name, { text: msg }, apps).catch((e) => `${name}：发送失败，${e.message}`));
        return lines.join('\n');
      }
      const bot = resolveBot(i.channel);
      if (!bot) {
        if (!bots.length) {
          const line = `- ${new Date().toLocaleString('zh-CN')} → ${[i.channel, ...(i.mention ?? [])].filter(Boolean).join('、')}：${msg}\n`;
          const old = (await sandbox.readFile(ctx.sessionId, 'outbox.md'))?.toString('utf8') ?? '';
          await sandbox.writeFile(ctx.sessionId, 'outbox.md', old + line);
          return '还没有配置任何消息渠道，消息没有真的发出，只记录到了工作区的 outbox.md。请告诉用户到「连接 → 消息渠道」里添加群机器人。';
        }
        return `没有找到名为「${i.channel ?? ''}」的群。可用的群：${bots.map((b) => b.name).join('、')}`;
      }
      return sendBot(bot, msg, i.mention ?? []);
    },
  };
}

// ---------- 业务系统接口 ----------
function connectorTools(userId?: string): Tool[] {
  const conns = httpConnectors().filter((c) => canUseResource(userId, c.config.access));
  if (!conns.length) return [];
  const find = (name: string) => conns.find((c) => c.name === name) ?? conns.find((c) => c.name.includes(name) || name.includes(c.name));
  const listing = conns.map((c) => `「${c.name}」${c.config.description ? `：${c.config.description}` : ''}（${c.config.base_url}${c.config.read_only ? '，只读' : ''}${c.config.operations?.length ? `，已导入 ${c.config.operations.length} 个接口，优先用 api_${slug(c.name)}_ 开头的工具` : ''}）`).join('\n');
  const out: Tool[] = [
    {
      name: 'connector_call',
      description: `调用已接入的业务系统接口。认证由平台自动处理，不需要也不要尝试提供密码或令牌。查询（GET）直接执行；新增、修改（POST/PUT/PATCH）需要用户确认；删除（DELETE）视为不可逆。\n可用的系统：\n${listing}`,
      input_schema: obj(
        {
          system: str(`系统名称：${conns.map((c) => c.name).join('、')}`),
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: str('接口路径，相对系统地址，如 /api/orders?status=open'),
          query: { type: 'object', description: '查询参数' },
          body: { description: '请求体（JSON 对象或字符串）' },
          save_as: str('可选：把响应保存到工作区这个路径（导出文件、结果很大时使用）'),
          purpose: str('一句话说明要做什么，会展示给用户'),
        },
        ['system', 'method', 'path'],
      ),
      risk: (i) => {
        const c = find(String(i.system ?? ''));
        return c ? riskFor(c, String(i.method ?? 'GET')) : 'L0';
      },
      idempotent: false,
      title: (i) => i.purpose || `${String(i.method).toUpperCase() === 'GET' ? '查询' : '提交到'}「${i.system}」${i.path}`,
      summary: (i) => `系统：${i.system}\n操作：${String(i.method).toUpperCase()} ${i.path}${i.body ? `\n提交内容：\n${JSON.stringify(i.body, null, 2).slice(0, 1500)}` : ''}`,
      async run(ctx, i) {
        const c = find(String(i.system ?? ''));
        if (!c) return `没有找到系统「${i.system}」。可用的系统：${conns.map((x) => x.name).join('、')}`;
        const r = await callConnector(c, { method: String(i.method ?? 'GET'), path: String(i.path ?? '/'), query: i.query, body: i.body }, ctx.signal);
        if (i.save_as) return `HTTP ${r.status}\n${await saveToWorkspace(ctx, String(i.save_as), r.bytes)}`;
        return formatResult(r);
      },
    },
    {
      name: 'connector_upload',
      description: `把工作区里的文件上传到已接入的业务系统（multipart/form-data）。需要用户确认。可用的系统：${conns.map((c) => c.name).join('、')}`,
      input_schema: obj(
        {
          system: str('系统名称'),
          path: str('上传接口路径'),
          file: str('工作区里的文件路径'),
          field: str('文件字段名，默认 file'),
          fields: { type: 'object', description: '一起提交的其他表单字段（字符串）' },
          purpose: str('一句话说明'),
        },
        ['system', 'path', 'file'],
      ),
      risk: () => 'L2',
      idempotent: false,
      title: (i) => i.purpose || `上传 ${path.basename(String(i.file ?? ''))} 到「${i.system}」`,
      summary: (i) => `系统：${i.system}\n接口：POST ${i.path}\n文件：${i.file}${i.fields ? `\n其他字段：${JSON.stringify(i.fields)}` : ''}`,
      async run(ctx, i) {
        const c = find(String(i.system ?? ''));
        if (!c) return `没有找到系统「${i.system}」`;
        const data = await sandbox.readFile(ctx.sessionId, String(i.file));
        if (!data) return `工作区里没有文件 ${i.file}`;
        const r = await callConnector(c, { method: 'POST', path: String(i.path), form: { field: String(i.field || 'file'), filename: path.basename(String(i.file)), data, fields: i.fields } }, ctx.signal);
        return formatResult(r);
      },
    },
  ];
  // OpenAPI 导入的接口：每个接口一个工具
  for (const c of conns) {
    for (const op of normalizeOps(c.config.operations)) {
      out.push({
        name: `api_${slug(c.name)}_${op.id}`.slice(0, 64),
        description: `【${c.name}】${op.summary || op.id}（${op.method} ${op.path}）`,
        input_schema: opInputSchema(op),
        risk: () => riskFor(c, op.method),
        idempotent: op.method === 'GET',
        title: () => `${c.name}：${op.summary || op.id}`,
        summary: (i) => `系统：${c.name}\n接口：${op.summary || op.id}（${op.method} ${op.path}）\n参数：\n${JSON.stringify(i, null, 2).slice(0, 1500)}`,
        async run(ctx, i) {
          const r = await callConnector(c, opToCall(op, i), ctx.signal);
          if (i.save_as) return `HTTP ${r.status}\n${await saveToWorkspace(ctx, String(i.save_as), r.bytes)}`;
          return formatResult(r);
        },
      });
    }
  }
  return out;
}

// ---------- 网页系统 ----------
function webTools(userId?: string): Tool[] {
  const conns = webConnectors().filter((c) => canUseResource(userId, c.config.access));
  if (!conns.length) return [];
  const find = (name: string) => conns.find((c) => c.name === name) ?? conns.find((c) => c.name.includes(name) || name.includes(c.name));
  return [
    {
      name: 'web_operate',
      description: `在没有接口的网页系统上用浏览器自动操作：登录、打开页面、填表、点按钮、上传文件、读取页面内容和表格、截图、下载。
浏览器页面在同一个任务里保持打开：下一次调用接着当前页面继续，不需要重新登录、也不要每次从首页重新导航。想回首页用 goto。
登录：打开页面发现需要登录时平台会自动登录（也可以用 {"do":"login"}）。不要向用户索要密码。
每次调用结束都会返回当前页面的内容、可填写的输入框、可点击的按钮和导航菜单（有弹窗时只列弹窗里的）。直接按这些名字或 selector 写下一步，不要自己编选择器。
尽量在一次调用里连续完成多步（例如：点菜单 → 点新建 → 填表 → 保存）。某一步失败时页面保持在失败的位置，修正后从那一步继续即可。
点击"提交 / 保存 / 删除 / 审批"之类的按钮或上传文件时，平台会先请用户确认。
${STEP_GUIDE}
可用的系统：${conns.map((c) => `「${c.name}」${c.config.description ? `：${c.config.description}` : ''}（${c.config.start_url}）`).join('；')}`,
      input_schema: obj(
        {
          system: str(`系统名称：${conns.map((c) => c.name).join('、')}`),
          steps: { type: 'array', description: '按顺序执行的步骤（对象数组）', items: STEP_SCHEMA },
          purpose: str('一句话说明要做什么'),
        },
        ['system', 'steps'],
      ),
      risk: (i) => {
        const c = find(String(i.system ?? ''));
        return c ? webRisk(c, i.steps) : 'L1';
      },
      idempotent: false,
      title: (i) => i.purpose || `在「${i.system}」上操作`,
      summary: (i) => `系统：${i.system}\n步骤：\n${describeSteps(i.steps ?? [])}`,
      async run(ctx, i) {
        const c = find(String(i.system ?? ''));
        if (!c) return `没有找到系统「${i.system}」。可用的系统：${conns.map((x) => x.name).join('、')}`;
        touch(ctx.sessionId);
        return runWeb(c, i.steps ?? [], {
          sessionId: ctx.sessionId,
          readFile: (p) => sandbox.readFile(ctx.sessionId, p),
          writeFile: (p, b) => sandbox.writeFile(ctx.sessionId, p, b),
        });
      },
    },
  ];
}

// ---------- 执行节点：内网电脑 / 桌面软件 ----------
function nodeTools(userId?: string): Tool[] {
  const nodes = listNodes().filter((n) => n.enabled && canUseResource(userId, (n.config as any).access));
  if (!nodes.length) return [];
  const listing = nodes.map((n) => `「${n.name}」${n.config.description ? `：${n.config.description}` : ''}（${nodeOnline(n.id) ? '在线' : '离线'}；允许：${(n.config.allow ?? []).map((k) => JOB_LABEL[k]).join('、')}）`).join('\n');
  const pick = (name: string) => {
    const n = findNode(String(name ?? '')) ?? (nodes.length === 1 ? nodes[0] : undefined);
    if (!n) throw new Error(`没有找到执行节点「${name}」。可用的节点：${nodes.map((x) => x.name).join('、')}`);
    return n;
  };
  const nodeParam = str(`执行节点名称：${nodes.map((n) => n.name).join('、')}`);
  const READ_ONLY_UI = new Set(['windows', 'inspect', 'read', 'wait_window', 'sleep', 'focus']);
  const tools: Tool[] = [
    {
      name: 'desktop_ui',
      description: `操作装在 Windows 电脑上的桌面软件（客户端）：列出窗口、查看窗口里的控件、点击按钮、填写输入框、按快捷键、启动程序。
建议流程：先 windows 找到窗口标题 → inspect 查看控件的名称（name）和编号（id）→ 再 click / set_text。按名称匹配是"包含"关系。
一般情况下请用 computer_task 让操作员看着屏幕操作；desktop_ui 只适合能按控件名称精确操作的场景。
输入中文一律用 type_text（走剪贴板粘贴），不要用 keys 打中文。启动程序不知道路径时用 launch 的 app 参数按名称找，例如 {"do":"launch","app":"微信"}。
某一步失败时后面的步骤不会执行，结果会说明是哪一步、为什么。
点击、填写、按键、启动程序需要用户确认；只查看不需要。
可用的节点：\n${listing}`,
      input_schema: obj(
        {
          node: nodeParam,
          steps: {
            type: 'array',
            description:
              '按顺序执行的步骤（对象数组），参数放在单独的字段里，例如 [{"do":"windows"},{"do":"inspect","window":"用友"},{"do":"click","window":"用友","name":"新增"},{"do":"set_text","window":"用友","name":"摘要","text":"报销"}]',
            items: {
              type: 'object',
              properties: {
                do: { type: 'string', enum: ['windows', 'inspect', 'focus', 'click', 'click_at', 'set_text', 'type_text', 'keys', 'read', 'launch', 'wait_window', 'sleep'] },
                window: { type: 'string', description: '窗口标题（包含即可）' },
                name: { type: 'string', description: '控件名称（包含即可），来自 inspect 的结果' },
                id: { type: 'string', description: '控件编号 AutomationId，来自 inspect 的结果' },
                type: { type: 'string', description: '控件类型，如 Button、Edit' },
                index: { type: 'number', description: '有多个符合条件时选第几个（从 0 开始）' },
                text: { type: 'string', description: 'set_text / type_text 时要输入的内容' },
                x: { type: 'number', description: 'click_at 的横坐标（相对 window 左上角的像素）' },
                y: { type: 'number', description: 'click_at 的纵坐标' },
                double: { type: 'boolean', description: 'click_at 时双击' },
                button: { type: 'string', enum: ['left', 'right'], description: 'click_at 用哪个键，默认左键' },
                app: { type: 'string', description: 'launch 时按名称找程序，例如"微信"' },
                keys: { type: 'string', description: 'keys 时的按键，SendKeys 语法：^s 是 Ctrl+S，{ENTER} 是回车' },
                path: { type: 'string', description: 'launch 时程序的完整路径（不确定就用 app）' },
                args: { type: 'string', description: 'launch 时的参数' },
                wait_sec: { type: 'number' },
                timeout_sec: { type: 'number' },
                ms: { type: 'number', description: 'sleep 的毫秒数' },
              },
              required: ['do'],
            },
          },
          purpose: str('一句话说明'),
        },
        ['node', 'steps'],
      ),
      // 不给模型直接用：桌面上的事一律交给操作员（computer_task），由系统负责确认和核对。
      // 之前模型在操作员出错时改用它自己按回车发了消息，既没确认也没核对。
      hidden: true,
      risk: (i) => {
        const steps = normalizeUiSteps(i.steps);
        return !('error' in steps) && steps.every((s: any) => READ_ONLY_UI.has(s.do)) ? 'L0' : 'L2';
      },
      idempotent: false,
      title: (i) => i.purpose || `操作「${i.node}」上的软件`,
      summary: (i) =>
        `节点：${i.node}\n步骤：\n${(i.steps ?? [])
          .map((s: any, k: number) => `${k + 1}. ${UI_LABEL[s.do] ?? s.do}${s.window ? ` 窗口「${s.window}」` : ''}${s.name ? ` 控件「${s.name}」` : ''}${s.x !== undefined ? ` 位置（${s.x}, ${s.y}）` : ''}${s.text ? ` 输入「${s.text}」` : ''}${s.keys ? ` 按键 ${s.keys}` : ''}${s.app ? ` ${s.app}` : ''}${s.path ? ` ${s.path}` : ''}${s.ms ? ` ${s.ms} 毫秒` : ''}`)
          .join('\n')}`,
      async run(_ctx, i) {
        const n = pick(i.node);
        const steps = normalizeUiSteps(i.steps);
        if ('error' in steps) return `${steps.error}。参数要放在单独的字段里，例如 [{"do":"inspect","window":"记事本"},{"do":"click","window":"记事本","name":"保存"}]`;
        const r = await runJob(n.id, 'ui', { steps }, 120_000);
        return formatUiResult(steps, r);
      },
    },
    {
      name: 'desktop_command',
      description: `在执行节点所在的电脑上执行命令（Windows 上是 PowerShell）。权限很大，每次都需要用户确认。可用的节点：\n${listing}`,
      input_schema: obj({ node: nodeParam, command: str('要执行的命令'), timeout_sec: { type: 'number' }, purpose: str('一句话说明') }, ['node', 'command']),
      risk: (i) => (SYSTEM_DANGER.test(String(i.command ?? '')) ? 'L3' : 'L2'),
      idempotent: false,
      title: (i) => i.purpose || `在「${i.node}」上执行命令`,
      summary: (i) => `节点：${i.node}\n命令：\n${i.command}`,
      async run(_ctx, i) {
        // 不允许用命令去模拟键盘鼠标、操作别的软件的界面：那样会绕开操作员的核对和"收不回的事先问你"
        if (UI_BYPASS.test(String(i.command ?? ''))) {
          throw new Error('不能用命令去模拟键盘鼠标或操作软件界面。要在电脑上点按钮、打字、发消息，只能用 computer_task；它报错时把错误原样告诉用户。');
        }
        const n = pick(i.node);
        const r = await runJob(n.id, 'shell', { command: i.command, timeout_sec: i.timeout_sec }, ((i.timeout_sec ?? 120) + 15) * 1000);
        return `（退出码 ${r.exit_code}）\n${r.output || '（没有输出）'}`;
      },
    },
    {
      name: 'desktop_send_file',
      description: '把工作区里的文件放到执行节点电脑的文件目录里（例如让桌面软件导入）。路径相对节点的文件目录。',
      input_schema: obj({ node: nodeParam, file: str('工作区里的文件'), dest: str('节点上的目标路径（相对文件目录），默认同名') }, ['node', 'file']),
      risk: () => 'L1',
      idempotent: true,
      title: (i) => `把 ${path.basename(String(i.file ?? ''))} 放到「${i.node}」`,
      async run(ctx, i) {
        const n = pick(i.node);
        const data = await sandbox.readFile(ctx.sessionId, String(i.file));
        if (!data) return `工作区里没有文件 ${i.file}`;
        const r = await runJob(n.id, 'file_put', { path: i.dest || path.basename(String(i.file)), data: data.toString('base64') }, 120_000);
        return `已放到 ${r.path}（${r.size} 字节）`;
      },
    },
    {
      name: 'desktop_fetch_file',
      description:
        '从执行节点电脑上取回文件到工作区（例如桌面上的 Excel、桌面软件导出的报表）。path 为空时列出可访问的目录（通常有「桌面」「下载」和节点的文件目录）；path 是目录时按修改时间列出里面的文件；"桌面/订单.xlsx" 这样写就能取桌面上的文件。取回表格后用 read_table 读取、用 ask_user_select 让用户挑选。',
      input_schema: obj({ node: nodeParam, path: str('节点上的路径，例如 "桌面"、"桌面/订单.xlsx"；留空列出可访问的目录'), save_as: str('保存到工作区的路径，默认同名') }, ['node']),
      risk: () => 'L0',
      idempotent: true,
      title: (i) => (i.path ? `从「${i.node}」取回 ${i.path}` : `查看「${i.node}」上可访问的目录`),
      async run(ctx, i) {
        const n = pick(i.node);
        const r = await runJob(n.id, 'file_get', { path: i.path ?? '' }, 120_000);
        if (r.dir) return `目录内容：\n${r.entries.join('\n') || '（空）'}`;
        return saveToWorkspace(ctx, String(i.save_as || r.name), Buffer.from(r.data, 'base64'));
      },
    },
    {
      name: 'desktop_screenshot',
      description: '给执行节点电脑截屏，图片保存到工作区，用来交付给用户看。注意：你自己看不到图片内容，要在电脑上做事请用 computer_task。',
      input_schema: obj({ node: nodeParam, window: str('只截这个窗口（标题包含即可），默认截当前屏幕'), save_as: str('保存路径，默认 screenshots/节点-时间.png') }, ['node']),
      risk: () => 'L0',
      idempotent: true,
      title: (i) => (i.window ? `给「${i.window}」窗口截图` : `给「${i.node}」截屏`),
      async run(ctx, i) {
        const n = pick(i.node);
        const r = await runJob(n.id, 'screenshot', { window: i.window }, 60_000);
        if (r.blank) return '截到的是一片纯色（黑屏或空白），窗口没有真正显示出来，没有保存。';
        return saveToWorkspace(ctx, String(i.save_as || `screenshots/${n.name}-${Date.now()}.png`), Buffer.from(r.data ?? r.png, 'base64'));
      },
    },
    {
      name: 'desktop_extract',
      description: `从任意 Windows 软件窗口的界面上抽取结构化字段（例如工单号、客户名称、数量、金额）。
第一次遇到某个界面时自动学习字段位置并缓存为模板；以后再遇到同一界面直接按模板做离线 OCR 提取，基本 0 Token、极快极准。
要从工单、ERP、财务客户端读取字段时优先用这个工具，不要用 computer_task。`,
      input_schema: obj(
        {
          node: nodeParam,
          window: str('目标软件窗口标题关键字，例如"工单"、"用友"'),
          fields: {
            type: 'array',
            description: '要抽取的字段列表，每项包含 name，可选 pattern（校验正则）和 required（默认 true）',
            items: {
              type: 'object',
              properties: { name: str('字段名，如"工单号"'), pattern: str('可选校验正则，如 ^WO-\\d+$'), required: { type: 'boolean' } },
              required: ['name'],
            },
          },
        },
        ['node', 'window', 'fields'],
      ),
      risk: () => 'L0',
      idempotent: true,
      title: (i) => `从「${i.window}」抽取字段`,
      async run(ctx, i) {
        const n = pick(i.node);
        if (!n.config.allow?.includes('screenshot')) throw new Error(`节点「${n.name}」需要开启「截屏」权限`);
        const fields: FieldSpec[] = Array.isArray(i.fields) ? i.fields.map((f: any) => (typeof f === 'string' ? { name: f } : { name: String(f.name ?? ''), pattern: f.pattern, required: f.required })) : [];
        return extractFields(ctx, n.id, String(i.window ?? ''), fields.filter((f) => f.name));
      },
    },
    {
      name: 'desktop_extract_table',
      description: '从桌面软件窗口里的多行列表/表格中，按表头列名用离线 OCR 网格聚类直接抽取多行记录（0 Token），可选保存为 CSV/JSON 供 ask_user_select 让用户勾选后录入 ERP。',
      input_schema: obj(
        {
          node: nodeParam,
          window: str('目标软件窗口标题关键字，例如"工单"'),
          columns: strArr('表头列名数组，例如 ["工单号","客户名称","数量","金额"]'),
          save_as: str('可选：保存到工作区的路径，例如 extracted/orders.csv'),
        },
        ['node', 'window', 'columns'],
      ),
      risk: () => 'L0',
      idempotent: true,
      title: (i) => `从「${i.window}」抽取表格`,
      async run(ctx, i) {
        const n = pick(i.node);
        if (!n.config.allow?.includes('screenshot')) throw new Error(`节点「${n.name}」需要开启「截屏」权限`);
        const cols = Array.isArray(i.columns) ? i.columns.map(String).filter(Boolean) : [];
        return extractTable(ctx, n.id, String(i.window ?? ''), cols, i.save_as ? String(i.save_as) : undefined);
      },
    },
    {
      name: 'desktop_template_forget',
      description: '软件界面改版导致 desktop_extract 抽取不准时，清除该软件的旧屏幕模板，下次抽取会重新学习。',
      input_schema: obj({ window: str('软件窗口标题或应用名') }, ['window']),
      risk: () => 'L1',
      idempotent: true,
      title: (i) => `清除「${i.window}」的旧屏幕模板`,
      async run(_ctx, i) {
        const n = forgetTemplates(String(i.window ?? ''));
        return n > 0 ? `已清除 ${n} 个旧模板，下次抽取会自动重新学习。` : '没有找到对应的已缓存模板。';
      },
    },
    {
      name: 'wechat_prepare',
      description: `在 Windows 电脑已登录的个人微信里快速搜索联系人并填好消息（不发送）。全程用快捷键和本地文字识别，不消耗看图模型，3~5 秒即可完成。
完成后必须接着调用 wechat_send 请用户看截图确认并发送。如果用户要在个人微信里发消息，优先用这个工具，不要用 computer_task 瞎摸索。`,
      input_schema: obj(
        {
          node: nodeParam,
          contact: str('微信联系人或群聊名称（精确匹配最好，例如"文件传输助手"、"张磊"）'),
          message: str('要发送的完整消息内容'),
        },
        ['node', 'contact', 'message'],
      ),
      risk: () => 'L1',
      idempotent: false,
      title: (i) => `在微信准备给「${i.contact}」发消息`,
      async run(ctx, i) {
        const n = pick(i.node);
        if (!n.config.allow?.includes('ui') || !n.config.allow?.includes('screenshot')) throw new Error(`节点「${n.name}」需要同时开启「操作桌面软件」和「截屏」权限`);
        return prepareWechatMessage(ctx, n.id, String(i.contact ?? ''), String(i.message ?? ''));
      },
    },
    {
      name: 'wechat_send',
      description: '把 wechat_prepare 准备好的微信消息真正按回车发出去。属于不可逆操作，系统会把微信窗口截图展示给用户确认，同意后自动切回微信并发送。',
      input_schema: obj({ draft_id: str('wechat_prepare 返回的准备编号') }, ['draft_id']),
      risk: () => 'L3',
      idempotent: false,
      title: (i) => {
        const d = getWechatDraft(String(i.draft_id));
        return d ? `发送微信消息给「${d.contact}」` : '发送微信消息';
      },
      summary: (i) => {
        const d = getWechatDraft(String(i.draft_id));
        if (!d) return '发送草稿已过期，请重新准备。';
        return `收件人：${d.contact}\n消息内容：\n${d.message}\n\n请核对下方微信窗口截图里的聊天对象和输入框文字，确认无误再点同意。`;
      },
      preview: (i) => getWechatDraft(String(i.draft_id))?.image,
      async run(ctx, i) {
        return confirmWechatSend(ctx, String(i.draft_id));
      },
    },
    {
      name: 'computer_task',
      description: `让操作员在电脑上完成一件事，什么软件都可以（钉钉、用友、Excel、记事本、浏览器……；个人微信发消息优先用 wechat_prepare + wechat_send）。操作员会像人一样看屏幕、点鼠标、打字，一步步做，每步都看结果，直到完成。
goal 要写清楚做到什么程度，例如"在用友里把这 3 张单据录进去：……"。
window 尽量填目标软件的窗口标题关键字（如"记事本"、"用友"），系统会只截该窗口避免被浏览器遮挡误导。
done_when 填做完后屏幕上一定会出现的字（例如保存文件就填文件名），系统会认字核对，没看到就不算完成。
返回有五种情况：
- 完成：告诉用户结果。
- 需要用户确认：下一步要发送 / 提交 / 删除这类收不回的操作，直接调用 computer_confirm，系统会把截图拿给用户确认。
- 需要用户回答：把问题转告用户，用户回答后再调用 computer_task，带上 op_id 和用户的回答（note）。
- 暂停（用户在用电脑、电脑锁屏）：转告用户原因，等用户说继续后带上 op_id 再调用。
- 没能完成：如实告诉用户卡在哪里，不要假装完成，也不要反复重开新的操作流程。`,
      input_schema: obj(
        {
          node: nodeParam,
          goal: str('要完成的事，写清楚具体内容和做到什么程度'),
          window: str('目标软件窗口标题关键字（强烈建议填，例如"记事本"、"微信"、"用友"，只截该窗口更准更省费用）'),
          done_when: str('做完之后屏幕上一定能看到的一段字，系统会自己认字核对。例如发消息就填消息内容，保存文件就填文件名。尽量填'),
          op_id: str('继续之前的操作时填（来自上一次的返回）'),
          note: str('继续时补充给操作员的话，例如用户的回答'),
        },
        ['node', 'goal'],
      ),
      risk: () => 'L2',
      idempotent: false,
      title: (i) => `操作电脑：${String(i.goal ?? '').slice(0, 40)}`,
      summary: (i) => `节点：${i.node}\n要做的事：${i.goal}\n\n操作员会接着电脑上已经打开的软件操作；发送、提交、删除这类收不回的动作会再单独请你确认。`,
      async run(ctx, i) {
        const n = pick(i.node);
        if (!n.config.allow?.includes('ui') || !n.config.allow?.includes('screenshot')) throw new Error(`节点「${n.name}」需要同时开启「操作桌面软件」和「截屏」权限`);
        return startTask(
          ctx,
          n.id,
          String(i.goal ?? ''),
          i.op_id ? String(i.op_id) : undefined,
          i.note ? String(i.note) : undefined,
          i.done_when ? String(i.done_when) : undefined,
          i.window ? String(i.window) : undefined,
        );
      },
    },
    {
      name: 'computer_confirm',
      description: '操作员要做一步收不回的操作（发送、提交、删除等）时，调用这个请用户确认。用户同意后执行这一步并继续完成任务；用户不同意就不会执行。',
      input_schema: obj({ op_id: str('computer_task 返回的操作编号') }, ['op_id']),
      risk: () => 'L3',
      idempotent: false,
      title: (i) => {
        const op = getOp(String(i.op_id));
        const app = op?.pending?.app;
        return `${app ? `在「${app}」里` : ''}${op?.pending?.desc ?? '做下一步'}，做了就收不回`;
      },
      summary: (i) => {
        const op = getOp(String(i.op_id));
        if (!op?.pending) return '这个操作已经结束或过期。';
        return `要完成的事：${op.goal}\n下一步：${op.pending.desc}（截图上框出来的就是要点的地方）\n这一步做了就收不回。看清楚对不对，再点同意。`;
      },
      preview: (i) => getOp(String(i.op_id))?.pending?.image,
      async run(ctx, i) {
        return confirmStep(ctx, String(i.op_id));
      },
    },
  ];
  return tools;
}

const UI_LABEL: Record<string, string> = { windows: '列出窗口', inspect: '查看控件', focus: '切换到窗口', click: '点击', click_at: '点击位置', set_text: '填写', type_text: '输入文字', keys: '按键', read: '读取', launch: '启动程序', wait_window: '等待窗口', sleep: '等待' };

// 把节点返回的结果整理成好读的文字；某一步失败时整个调用算失败，并说清楚前面做到哪了
export function formatUiResult(steps: any[], r: any): string {
  if (!r || !Array.isArray(r.steps)) throw new Error(`界面操作没有正常返回：${String(r?.error || r?.raw || '').slice(0, 800)}`);
  const lines: string[] = [];
  for (const [k, res] of r.steps.entries()) {
    const st = steps[k] ?? {};
    const label = `${k + 1}. ${UI_LABEL[st.do] ?? st.do}`;
    if (res && typeof res === 'object' && !Array.isArray(res) && 'error' in res) {
      const done = lines.length ? `前 ${lines.length} 步已完成：\n${lines.join('\n')}\n` : '';
      const left = steps.length - k - 1;
      throw new Error(`${done}第 ${k + 1} 步（${UI_LABEL[st.do] ?? st.do}）失败：${String(res.error).trim()}${left > 0 ? `\n后面 ${left} 步没有执行。` : ''}`);
    }
    if (typeof res === 'string') lines.push(`${label}：${res}`);
    else if (Array.isArray(res)) lines.push(`${label}：\n${res.map((w: any) => `  - ${w.title ?? JSON.stringify(w)}`).join('\n')}`);
    else if (res?.controls) {
      const cs = res.controls as any[];
      const hint = cs.length <= 3 ? '\n  （能识别的控件很少，这个软件的界面多半是自己画的：请改用 computer_task 让操作员看着屏幕操作）' : '';
      lines.push(`${label}「${res.window}」，共 ${cs.length} 个控件：\n${cs.slice(0, 120).map((c) => `  - ${c.type}「${c.name}」${c.id ? ` id=${c.id}` : ''}${c.value ? ` 值=${String(c.value).slice(0, 40)}` : ''}${c.enabled === false ? ' （不可用）' : ''}`).join('\n')}${hint}`);
    } else lines.push(`${label}：${JSON.stringify(res).slice(0, 500)}`);
  }
  return lines.join('\n').slice(0, 15000);
}

// 兼容 "click 保存" 这类写法：把 do 里的参数拆出来
const UI_ALIAS: Record<string, string> = { list: 'windows', windows: 'windows', inspect: 'inspect', tree: 'inspect', focus: 'focus', activate: 'focus', click: 'click', tap: 'click', click_at: 'click_at', click_xy: 'click_at', set_text: 'set_text', fill: 'set_text', input: 'set_text', type: 'set_text', type_text: 'type_text', paste: 'type_text', keys: 'keys', press: 'keys', send_keys: 'keys', read: 'read', get: 'read', launch: 'launch', open: 'launch', start: 'launch', wait_window: 'wait_window', wait: 'sleep', sleep: 'sleep' };
const SENDKEYS_SPECIAL = /[{}^%+~()[\]]/;
// 用命令模拟按键、点鼠标、驱动界面的写法
const UI_BYPASS = /SendKeys|SendWait|keybd_event|mouse_event|SendInput|SetCursorPos|WScript\.Shell[\s\S]*AppActivate|AppActivate|UIAutomation|AutomationElement|pyautogui|autohotkey|\bAHK\b|nircmd|xdotool|PostMessage|SendMessage/i;

export function normalizeUiSteps(raw: unknown): any[] | { error: string } {
  const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: any[] = [];
  for (const [i, r] of arr.entries()) {
    const o: any = typeof r === 'string' ? { do: r } : { ...(r as object) };
    const m = String(o.do ?? o.action ?? '').trim().match(/^([A-Za-z_]+)\s*([\s\S]*)$/);
    const kind = m && UI_ALIAS[m[1].toLowerCase()];
    if (!kind) return { error: `第 ${i + 1} 步的动作「${o.do ?? ''}」不认识` };
    o.do = kind;
    const rest = (m![2] ?? '').replace(/^[{(]|[})]$/g, '').split(/\s*[,，]\s*/).map((x: string) => x.trim()).filter(Boolean);
    if (rest.length) {
      if (kind === 'keys') o.keys ??= rest.join(',');
      else if (kind === 'launch') o.path ??= rest[0];
      else if (kind === 'sleep') o.ms ??= Number(rest[0]) || 1000;
      else if (['inspect', 'focus', 'wait_window'].includes(kind)) o.window ??= rest[0];
      else {
        if (rest.length > 1 && !o.window) o.window = rest.shift();
        if (kind === 'set_text') {
          o.name ??= rest[0];
          o.text ??= rest.slice(1).join(',');
        } else o.name ??= rest[0];
      }
    }
    // 没指定控件的"填写"就是在当前光标处输入；用按键打中文不可靠，改成粘贴
    if (o.do === 'set_text' && !o.name && !o.id && !o.type) o.do = 'type_text';
    if (o.do === 'keys' && typeof o.keys === 'string' && /[^\x00-\x7f]/.test(o.keys)) {
      if (!SENDKEYS_SPECIAL.test(o.keys)) {
        o.do = 'type_text';
        o.text = o.keys;
        delete o.keys;
      } else {
        // 例如 "K&K小能手{ENTER}"：文字部分粘贴，{ENTER} 这类按键照常按
        for (const part of o.keys.split(/(\{[A-Za-z0-9 ]+\})/).filter(Boolean)) {
          if (/^\{[A-Za-z0-9 ]+\}$/.test(part) || !/[^\x00-\x7f]/.test(part)) out.push({ do: 'keys', keys: part, ...(o.window ? { window: o.window } : {}) });
          else out.push({ do: 'type_text', text: part, ...(o.window ? { window: o.window } : {}) });
        }
        continue;
      }
    }
    if (o.do === 'type_text' && o.text === undefined && o.keys !== undefined) o.text = o.keys;
    if (o.do === 'launch' && o.path && !/[\\/:]/.test(String(o.path))) {
      o.app = o.path;
      delete o.path;
    }
    out.push(o);
  }
  return out;
}

// ---------- 定时任务与催办 ----------
function scheduleTools(): Tool[] {
  return [
    {
      name: 'schedule_create',
      description: `创建定时任务或催办。
- 定时任务（kind=task）：到点自动做一件事，例如"每个工作日 9 点汇总昨天的数据发到群里"。每次在新会话里执行。
- 催办（kind=followup）：在当前会话里定期检查某件事是否完成，没完成就发消息催，完成后用 schedule_cancel 结束。建议同时设置 max_runs。
时间三选一：cron（5 段：分 时 日 月 周，按服务器本地时间，例如 "0 9 * * 1-5"）、every_minutes（最少 5）、at（一次性，ISO 时间如 2026-12-01T09:00:00+08:00）。
prompt 要写清楚到时候具体做什么、发给谁，因为执行时可能没有人在旁边。`,
      input_schema: obj(
        {
          name: str('简短的名称'),
          kind: { type: 'string', enum: ['task', 'followup'] },
          cron: str('cron 表达式'),
          every_minutes: { type: 'number' },
          at: str('一次性执行时间（ISO 格式）'),
          prompt: str('到时候要做的事，写完整'),
          max_runs: { type: 'number', description: '最多执行几次（催办建议 3~5 次）' },
          until: str('截止时间（ISO 格式），过了就不再执行'),
        },
        ['name', 'prompt'],
      ),
      risk: () => 'L1',
      idempotent: false,
      title: (i) => `${i.kind === 'followup' ? '设置催办' : '创建定时任务'}「${i.name}」`,
      async run(ctx, i) {
        const s = saveSchedule({
          name: i.name,
          kind: i.kind === 'followup' ? 'followup' : 'task',
          cron: i.cron,
          every_minutes: i.every_minutes,
          at: i.at,
          prompt: i.prompt,
          max_runs: i.max_runs,
          until_at: i.until ? new Date(i.until).toISOString() : null,
          session_mode: i.kind === 'followup' ? 'same' : 'new',
          session_id: ctx.sessionId,
          created_by: 'agent',
          owner_id: repo.sessionOwner(ctx.sessionId),
        });
        return `已创建（编号 ${s.id}）：${describeSchedule(s)}，下次执行 ${s.next_at ? new Date(s.next_at).toLocaleString('zh-CN') : '—'}${s.max_runs ? `，最多 ${s.max_runs} 次` : ''}。用户可以在左侧「定时」里查看和停用。`;
      },
    },
    {
      name: 'schedule_list',
      description: '列出已有的定时任务和催办。',
      input_schema: obj({}),
      risk: () => 'L0',
      idempotent: true,
      title: () => '查看定时任务',
      async run(ctx) {
        const all = listSchedules(repo.sessionOwner(ctx.sessionId));
        if (!all.length) return '还没有定时任务。';
        return all
          .map((s) => `${s.id} | ${s.enabled ? '启用' : '已停'} | ${s.kind === 'followup' ? '催办' : '定时'} | ${s.name} | ${describeSchedule(s)} | 已执行 ${s.run_count} 次 | 下次 ${s.enabled && s.next_at ? new Date(s.next_at).toLocaleString('zh-CN') : '—'}`)
          .join('\n');
      },
    },
    {
      name: 'schedule_cancel',
      description: '停止并删除一个定时任务或催办（例如催办的事情已经完成）。',
      input_schema: obj({ id: str('定时任务编号'), reason: str('原因') }, ['id']),
      risk: () => 'L1',
      idempotent: true,
      title: (i) => `结束定时任务${i.reason ? `：${i.reason}` : ''}`,
      async run(_ctx, i) {
        const s = getSchedule(String(i.id));
        if (!s) return '没有这个定时任务（可能已经结束了）';
        deleteSchedule(s.id);
        return `已结束「${s.name}」`;
      },
    },
    {
      name: 'followup_plan_create',
      description: '创建结构化跟进计划（高级催办）：支持多人对象列表、逐级升级话术、超时升级主管、免打扰时段和同人每日防骚扰上限。用户在一张审批卡片上确认整个计划后生效。',
      input_schema: obj(
        {
          name: str('计划名称，如"本周周报催交"'),
          targets: strArr('跟进对象姓名列表，如 ["张磊","李明"]'),
          channel: str('发送提醒的群名称（可选，不填则私信）'),
          every_minutes: { type: 'number', description: '检查间隔分钟数（最少 15，默认 120）' },
          max_rounds: { type: 'number', description: '每人最多催办轮数（默认 3）' },
          templates: strArr('逐级话术模板数组，可用 {{target}} 表示对象姓名'),
          escalate_to: str('超过最大轮数仍未完成时的升级对象（如主管姓名，可选）'),
          quiet_start: { type: 'number', description: '免打扰开始小时 0-23（默认 21）' },
          quiet_end: { type: 'number', description: '免打扰结束小时 0-23（默认 9）' },
          daily_limit: { type: 'number', description: '同一人每天最多提醒次数（默认 2）' },
        },
        ['name', 'targets'],
      ),
      risk: () => 'L2',
      idempotent: false,
      title: (i) => `创建跟进计划「${i.name}」`,
      summary: (i) =>
        `计划：${i.name}\n对象：${(i.targets ?? []).join('、')}\n频率：每 ${i.every_minutes ?? 120} 分钟，最多 ${i.max_rounds ?? 3} 轮（免打扰 ${i.quiet_start ?? 21}:00-${i.quiet_end ?? 9}:00）${i.escalate_to ? `\n超时升级：${i.escalate_to}` : ''}`,
      async run(ctx, i) {
        const plan = createFollowupPlan({
          sessionId: ctx.sessionId,
          ownerId: repo.sessionOwner(ctx.sessionId),
          name: String(i.name ?? ''),
          targets: Array.isArray(i.targets) ? i.targets.map(String) : [],
          definition: {
            channel: i.channel ? String(i.channel) : undefined,
            every_minutes: i.every_minutes,
            max_rounds: i.max_rounds,
            templates: Array.isArray(i.templates) ? i.templates.map(String) : undefined,
            escalate_to: i.escalate_to ? String(i.escalate_to) : undefined,
            quiet_hours: [Number(i.quiet_start ?? 21), Number(i.quiet_end ?? 9)],
            daily_limit_per_target: i.daily_limit,
          },
        });
        return `已创建跟进计划「${plan.name}」（编号 ${plan.id}），共 ${plan.targets.length} 位对象，下次检查：${plan.next_check_at ? new Date(plan.next_check_at).toLocaleString('zh-CN') : '—'}。`;
      },
    },
    {
      name: 'followup_plan_status',
      description: '查看跟进计划的执行进度（谁已完成、谁已催几次）。',
      input_schema: obj({ plan_id: str('可选：指定计划编号，不填列出全部') }),
      risk: () => 'L0',
      idempotent: true,
      title: () => '查看跟进计划进度',
      async run(ctx, i) {
        const plans = i.plan_id ? [getFollowupPlan(String(i.plan_id))].filter(Boolean) : listFollowupPlans(repo.sessionOwner(ctx.sessionId));
        if (!plans.length) return '还没有跟进计划。';
        return plans
          .map(
            (p) =>
              `【${p!.name}（${p!.id}，${p!.status}）】\n` +
              p!.targets.map((t) => `  - ${t.target}：${t.done_at ? `已完成（${t.done_reason}）` : `已催 ${t.level}/${p!.definition.max_rounds} 次`}`).join('\n'),
          )
          .join('\n\n');
      },
    },
    {
      name: 'followup_mark_done',
      description: '标记跟进计划中某位对象已完成；当全部对象都完成时自动结束计划。',
      input_schema: obj({ plan_id: str('计划编号'), target: str('对象姓名'), reason: str('完成说明（如"已在群里提交"）') }, ['plan_id', 'target']),
      risk: () => 'L1',
      idempotent: true,
      title: (i) => `标记「${i.target}」已完成跟进`,
      async run(_ctx, i) {
        const p = markFollowupDone(String(i.plan_id ?? ''), String(i.target ?? ''), i.reason ? String(i.reason) : '已完成');
        return `已标记「${i.target}」为完成。计划当前状态：${p.status === 'completed' ? '全部完成，计划已自动结束' : '进行中'}。`;
      },
    },
  ];
}

// ---------- 技能固化与回放 ----------
function skillTools(userId?: string): Tool[] {
  const enabled = listSkills(true, userId);
  const nodes = listNodes().filter((n) => n.enabled && canUseResource(userId, (n.config as any).access));
  const out: Tool[] = [
    {
      name: 'skill_propose',
      description: `把刚刚成功完成的一次桌面操作（computer_task 返回的 trace_id）或网页操作（web_operate）固化成可复用的参数化技能。
保存前系统会请用户确认步骤和参数；保存后下次同类任务直接调用 skill_run 回放，不再消耗看图费用。`,
      input_schema: obj(
        {
          source: { type: 'string', enum: ['desktop', 'web'], description: '技能来源：desktop 或 web' },
          trace_id: str('桌面技能必填：computer_task 成功返回的操作轨迹编号（tr_...）'),
          system: str('网页技能必填：已配置的网页系统名称'),
          name: str('技能名称，简短好记，如"工单录入ERP"'),
          description: str('一句话说明适用场景'),
          params: {
            type: 'array',
            description: '每次执行会变的参数列表，sample 是本次操作里实际填过的值，系统会自动替换成 {{参数名}}',
            items: {
              type: 'object',
              properties: { name: str('参数名，如 customer'), sample: str('本次实际用过的值，如 华东一中') },
              required: ['name', 'sample'],
            },
          },
          done_when: str('可选：执行完成后屏幕上应出现的核对文字（可用 {{参数名}}）'),
        },
        ['source', 'name', 'description'],
      ),
      risk: () => 'L2',
      idempotent: false,
      title: (i) => `保存技能「${i.name}」`,
      summary: (i) => {
        const ps: SkillParam[] = Array.isArray(i.params) ? i.params : [];
        return `技能名称：${i.name}\n类型：${i.source === 'desktop' ? '桌面技能' : '网页技能'}\n适用场景：${i.description}\n参数：${ps.map((p) => `${p.name}（示例：${p.sample}）`).join('、') || '无'}\n\n保存后，以后同类任务可以直接按固定步骤回放，大幅减少 Token 消耗。`;
      },
      async run(ctx, i) {
        const params: SkillParam[] = Array.isArray(i.params)
          ? i.params.map((p: any) => ({ name: String(p.name ?? '').trim(), sample: String(p.sample ?? '') })).filter((p: SkillParam) => p.name)
          : [];
        if (i.source === 'desktop') {
          const tr = repo.loadOperatorOp<OpTrace>(String(i.trace_id ?? ''), 'trace');
          if (!tr) throw new Error('找不到对应的操作轨迹（可能已过期），请先用 computer_task 成功完成一次后再保存');
          const steps = buildSkillFromTrace(tr, params);
          if (!steps.length) throw new Error('操作轨迹里没有可固化的步骤');
          const sk = saveSkill({
            name: String(i.name),
            description: String(i.description),
            kind: 'desktop',
            target: tr.targetWindow || '',
            params,
            steps,
            done_when: i.done_when ? String(i.done_when) : tr.doneWhen,
            created_by: repo.sessionOwner(ctx.sessionId),
          });
          return `已保存桌面技能「${sk.name}」（v${sk.version}，共 ${sk.steps.length} 步）。以后同类任务可直接调用 skill_run 回放。\n步骤：\n${describeSkillSteps(sk)}`;
        }
        const sys = String(i.system ?? '').trim();
        if (!sys) throw new Error('网页技能需要指定 system（网页系统名称）');
        const steps = buildSkillFromWeb(ctx.sessionId, sys, params);
        if (!steps.length) throw new Error(`本会话里还没有对「${sys}」成功执行过的 web_operate 步骤`);
        const sk = saveSkill({
          name: String(i.name),
          description: String(i.description),
          kind: 'web',
          target: sys,
          params,
          steps,
          done_when: i.done_when ? String(i.done_when) : null,
          created_by: repo.sessionOwner(ctx.sessionId),
        });
        return `已保存网页技能「${sk.name}」（v${sk.version}，共 ${sk.steps.length} 步）。以后同类任务可直接调用 skill_run 回放。\n步骤：\n${describeSkillSteps(sk)}`;
      },
    },
  ];
  if (enabled.length) {
    const listing = enabled
      .map((s) => `- 「${s.name}」（${s.kind === 'desktop' ? '桌面' : '网页'} · ${s.target || '通用'}）：${s.description}${s.params.length ? `；参数：${s.params.map((p) => p.name).join('、')}` : ''}`)
      .join('\n');
    out.push({
      name: 'skill_run',
      description: `回放已固化的技能（不消耗看图模型，快且稳定）。遇到与下列技能匹配的任务时，优先调用它，不要再用 computer_task 从头摸索。\n可用技能：\n${listing}`,
      input_schema: obj(
        {
          skill: str(`技能名称：${enabled.map((s) => s.name).join('、')}`),
          params: { type: 'object', description: '参数值对象，例如 {"customer":"华东一中","qty":"100"}' },
          node: str(nodes.length ? `执行节点名称（桌面技能需要，默认第一个在线节点）：${nodes.map((n) => n.name).join('、')}` : '执行节点名称'),
        },
        ['skill'],
      ),
      risk: (i) => {
        const sk = findSkillByName(String(i.skill ?? ''));
        return sk ? skillRisk(sk) : 'L2';
      },
      idempotent: false,
      title: (i) => `执行技能「${i.skill}」`,
      summary: (i) => {
        const sk = findSkillByName(String(i.skill ?? ''));
        if (!sk) return `技能：${i.skill}`;
        const vals = Object.fromEntries(Object.entries(i.params ?? {}).map(([k, v]) => [k, String(v ?? '')]));
        return `技能：${sk.name}（v${sk.version}）\n参数：${Object.entries(vals).map(([k, v]) => `${k}=${v}`).join('，') || '无'}\n步骤：\n${describeSkillSteps(sk, vals)}`;
      },
      async run(ctx, i) {
        const sk = findSkillByName(String(i.skill ?? ''));
        if (!sk) throw new Error(`没有找到已启用的技能「${i.skill}」`);
        const vals = Object.fromEntries(Object.entries(i.params ?? {}).map(([k, v]) => [k, String(v ?? '')]));
        let nodeId: string | undefined;
        if (sk.kind === 'desktop') {
          const n = i.node ? findNode(String(i.node)) : nodes.find((x) => nodeOnline(x.id)) ?? nodes[0];
          if (!n) throw new Error('没有可用的执行节点，请先在「连接 → 电脑」连上电脑');
          nodeId = n.id;
        }
        return runSkill(ctx, sk, vals, nodeId);
      },
    });
  }
  return out;
}

// 每一类单独生成：某一类配置有问题时只跳过那一类，不影响任务运行
export function integrationTools(userId?: string): Tool[] {
  const out: Tool[] = [];
  for (const [name, make] of [
    ['消息', () => [notifyTool(userId)]],
    ['业务系统接口', () => connectorTools(userId)],
    ['网页系统', () => webTools(userId)],
    ['执行节点', () => nodeTools(userId)],
    ['技能', () => skillTools(userId)],
    ['定时任务', scheduleTools],
  ] as [string, () => Tool[]][]) {
    try {
      out.push(...make());
    } catch (e) {
      console.error(`[tools] 生成「${name}」工具失败，已跳过：`, (e as Error).message);
    }
  }
  const seen = new Set<string>();
  return out.filter((t) => !seen.has(t.name) && seen.add(t.name));
}

// 系统提示词里的"可用能力"摘要
export function capabilitySummary(userId?: string): string {
  const bots = listBots().filter((b) => b.enabled && canUseResource(userId, b.config.access));
  const http = httpConnectors().filter((c) => canUseResource(userId, c.config.access));
  const web = webConnectors().filter((c) => canUseResource(userId, c.config.access));
  const nodes = listNodes().filter((n) => n.enabled && canUseResource(userId, (n.config as any).access));
  const skills = listSkills(true, userId);
  const lines = [
    bots.length ? `- 消息群：${bots.map((b) => b.name).join('、')}（notify_send）` : '- 还没有配置消息群；需要发消息时告诉用户到「连接」页添加群机器人',
    http.length ? `- 业务系统（接口）：${http.map((c) => c.name).join('、')}（connector_call / connector_upload）` : '',
    web.length ? `- 业务系统（网页）：${web.map((c) => c.name).join('、')}（web_operate）` : '',
    nodes.length ? `- 执行节点：${nodes.map((n) => `${n.name}${nodeOnline(n.id) ? '' : '（离线）'}`).join('、')}（desktop_extract / wechat_prepare / computer_task）` : '',
    skills.length ? `- 已固化技能（优先用 skill_run 回放，0 视觉费用）：${skills.map((s) => `「${s.name}」（${s.description}）`).join('；')}` : '',
    '- 定时任务与催办：schedule_create / schedule_list / schedule_cancel',
  ];
  return lines.filter(Boolean).join('\n');
}

export type { Integration, HttpCfg, WebCfg, RiskLevel };
export { findIntegrationByName };
