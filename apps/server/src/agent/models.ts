// 模型适配层：统一成"输入中立格式消息，流式输出文本，返回内容块"。
import type { ChatMessage, ContentBlock, Settings, ToolUseBlock } from '../../../../packages/contracts/src/index.ts';
import { newId } from '../store/db.ts';

export type ToolSpec = { name: string; description: string; input_schema: Record<string, unknown> };
export type CompleteArgs = {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
  onDelta: (text: string) => void;
};
export type TokenUsage = { input: number; output: number };
export type CompleteResult = { content: ContentBlock[]; usage?: TokenUsage };

export interface ModelClient {
  readonly label: string;
  complete(args: CompleteArgs): Promise<CompleteResult>;
}

export class ModelError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

// 逐行解析 SSE 流
async function* sseLines(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
}

async function ensureOk(res: Response, who: string) {
  if (res.ok) return;
  const body = await res.text().catch(() => '');
  const hint =
    res.status === 401 || res.status === 403
      ? '（密钥不对或没有权限）'
      : res.status === 404
        ? '（接口地址或模型名不对）'
        : res.status === 429
          ? '（请求太频繁或额度用完了）'
          : '';
  throw new ModelError(`${who} 返回错误 ${res.status}${hint}：${body.slice(0, 300)}`, res.status);
}

// 网络抖动、限流、服务繁忙时自动重试（最多 3 次，指数退避）
async function fetchRetry(url: string, init: RequestInit, who: string): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000 * 2 ** (i - 1) + Math.random() * 300));
    if ((init.signal as AbortSignal | undefined)?.aborted) throw new DOMException('aborted', 'AbortError');
    try {
      const res = await fetch(url, init);
      if ([408, 409, 429, 500, 502, 503, 504, 529].includes(res.status) && i < 3) {
        last = new ModelError(`${who} 暂时不可用（${res.status}）`, res.status);
        await res.body?.cancel().catch(() => {});
        continue;
      }
      return res;
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      last = e;
    }
  }
  throw last instanceof ModelError ? last : new ModelError(`连接 ${who} 失败：${(last as Error)?.message ?? last}`);
}

// 去掉空文本块（Claude 不接受空文本），合并后保证每条消息都有内容
function cleanMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages
    .map((m) => ({ ...m, content: m.content.filter((b) => b.type !== 'text' || (b as any).text.trim() !== '') }))
    .filter((m) => m.content.length > 0);
}

function parseArgs(raw: string, stopReason?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { _invalid_json: raw.slice(0, 2000), _note: stopReason === 'max_tokens' || stopReason === 'length' ? '输出被截断了，请把内容拆小一些再试' : '参数不是合法的 JSON' };
  }
}

// ---------- Claude ----------
class AnthropicClient implements ModelClient {
  constructor(private key: string, private model: string, private baseUrl = 'https://api.anthropic.com') {}
  get label() {
    return `Claude（${this.model}）`;
  }
  async complete({ system, messages, tools, signal, onDelta }: CompleteArgs): Promise<CompleteResult> {
    const tl = tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t));
    const res = await fetchRetry(
      this.baseUrl.replace(/\/$/, '').replace(/\/v1$/, '') + '/v1/messages',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': this.key, authorization: `Bearer ${this.key}`, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 16000,
          stream: true,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          tools: tl,
          messages: cleanMessages(messages),
        }),
      },
      'Claude',
    );
    await ensureOk(res, 'Claude');
    const blocks: any[] = [];
    let stop = '';
    let inputTokens = 0;
    let outputTokens = 0;
    for await (const data of sseLines(res)) {
      if (!data) continue;
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        continue;
      }
      if (ev.type === 'message_start' && ev.message?.usage) {
        inputTokens = Number(ev.message.usage.input_tokens ?? 0) + Number(ev.message.usage.cache_read_input_tokens ?? 0) + Number(ev.message.usage.cache_creation_input_tokens ?? 0);
      } else if (ev.type === 'content_block_start') {
        const b = ev.content_block;
        blocks[ev.index] =
          b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: {}, _json: '' } : b.type === 'text' ? { type: 'text', text: b.text ?? '' } : { type: '_skip' };
      } else if (ev.type === 'content_block_delta') {
        const b = blocks[ev.index];
        if (!b) continue;
        if (ev.delta.type === 'text_delta' && b.type === 'text') {
          b.text += ev.delta.text;
          onDelta(ev.delta.text);
        } else if (ev.delta.type === 'input_json_delta' && b.type === 'tool_use') b._json += ev.delta.partial_json;
      } else if (ev.type === 'message_delta') {
        stop = ev.delta?.stop_reason ?? stop;
        if (ev.usage?.output_tokens) outputTokens = Number(ev.usage.output_tokens);
      } else if (ev.type === 'error') throw new ModelError(`Claude 返回错误：${ev.error?.message ?? JSON.stringify(ev.error)}`);
    }
    const content = blocks
      .filter((b) => b && b.type !== '_skip')
      .map((b) => {
        if (b.type !== 'tool_use') return b;
        const { _json, ...rest } = b;
        return { ...rest, input: parseArgs(_json, stop) };
      })
      .filter((b) => b.type !== 'text' || b.text.trim());
    if (!content.length && stop === 'max_tokens') throw new ModelError('模型输出超过长度上限，没有得到完整结果');
    const usage: TokenUsage =
      inputTokens || outputTokens
        ? { input: inputTokens, output: outputTokens }
        : { input: Math.ceil((system.length + JSON.stringify(messages).length) / 3), output: Math.ceil(JSON.stringify(content).length / 3) };
    return { content, usage };
  }
}

// ---------- OpenAI 兼容接口 ----------
class OpenAICompatClient implements ModelClient {
  constructor(private baseUrl: string, private key: string, private model: string) {}
  get label() {
    return `${this.model}（OpenAI 兼容）`;
  }
  private toOpenAI(system: string, messages: ChatMessage[]) {
    const out: any[] = [{ role: 'system', content: system }];
    for (const m of messages) {
      if (m.role === 'assistant') {
        const text = m.content.filter((b) => b.type === 'text').map((b: any) => b.text).join('');
        const calls = m.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
        if (!text && !calls.length) continue;
        out.push({
          role: 'assistant',
          content: text || (calls.length ? null : ''),
          ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
        });
      } else {
        for (const b of m.content) {
          if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.content });
        }
        const text = m.content.filter((b) => b.type === 'text').map((b: any) => b.text).join('\n');
        if (text) out.push({ role: 'user', content: text });
      }
    }
    return out;
  }
  async complete({ system, messages, tools, signal, onDelta }: CompleteArgs): Promise<CompleteResult> {
    const res = await fetchRetry(
      this.baseUrl.replace(/\/$/, '').replace(/\/chat\/completions$/, '') + '/chat/completions',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
        body: JSON.stringify({
          model: this.model,
          stream: true,
          max_tokens: 8192,
          messages: this.toOpenAI(system, cleanMessages(messages)),
          tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
        }),
      },
      '模型接口',
    );
    await ensureOk(res, '模型接口');
    let text = '';
    let stop = '';
    let inputTokens = 0;
    let outputTokens = 0;
    const calls: { id: string; name: string; args: string }[] = [];
    for await (const data of sseLines(res)) {
      if (!data || data === '[DONE]') continue;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new ModelError(`模型接口返回错误：${chunk.error.message ?? JSON.stringify(chunk.error)}`);
      if (chunk.usage) {
        inputTokens = Number(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens ?? inputTokens);
        outputTokens = Number(chunk.usage.completion_tokens ?? chunk.usage.output_tokens ?? outputTokens);
      }
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason) stop = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        onDelta(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const c = (calls[tc.index ?? calls.length] ??= { id: '', name: '', args: '' });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name && !c.name) c.name = tc.function.name; // 有的服务商每个分片都重复带名字
        if (tc.function?.arguments) c.args += tc.function.arguments;
      }
    }
    const content: ContentBlock[] = [];
    if (text) content.push({ type: 'text', text });
    for (const c of calls.filter(Boolean)) {
      content.push({ type: 'tool_use', id: c.id || newId('call'), name: c.name, input: parseArgs(c.args, stop) });
    }
    const usage: TokenUsage =
      inputTokens || outputTokens
        ? { input: inputTokens, output: outputTokens }
        : { input: Math.ceil((system.length + JSON.stringify(messages).length) / 3), output: Math.ceil(JSON.stringify(content).length / 3) };
    return { content, usage };
  }
}

// 演示：从工具说明里挑一个群（用户提到了哪个群就用哪个，否则用第一个）
function demoChannel(tools: ToolSpec[], ask: string) {
  const desc = tools.find((t) => t.name === 'notify_send')?.description ?? '';
  const names = [...desc.matchAll(/「([^」]+)」（/g)].map((m) => m[1]);
  const hit = names.find((n) => ask.includes(n.replace(/群$/, ''))) ?? names[0];
  return hit ? { channel: hit } : {};
}

// ---------- 演示模型：不需要密钥，按固定剧本走一遍完整流程 ----------
class DemoClient implements ModelClient {
  readonly label = '演示模式（未连接真实模型）';
  private async say(text: string, onDelta: (t: string) => void, signal: AbortSignal) {
    for (const ch of text.match(/.{1,3}/gsu) ?? []) {
      if (signal.aborted) break;
      onDelta(ch);
      await new Promise((r) => setTimeout(r, 18));
    }
  }
  async complete({ messages, tools, signal, onDelta }: CompleteArgs): Promise<CompleteResult> {
    // 找到最后一条用户原话，以及之后已经调用过的工具
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && messages[i].content.some((b) => b.type === 'text')) {
        lastUserIdx = i;
        break;
      }
    }
    const ask = (messages[lastUserIdx]?.content.find((b) => b.type === 'text') as any)?.text ?? '';
    const used = messages.slice(lastUserIdx + 1).flatMap((m) => m.content.filter((b): b is ToolUseBlock => b.type === 'tool_use').map((b) => b.name));
    const results = messages.slice(lastUserIdx + 1).flatMap((m) => m.content.filter((b) => b.type === 'tool_result')) as any[];
    const lastResult = results.at(-1);
    const call = (name: string, input: Record<string, unknown>): ToolUseBlock => ({ type: 'tool_use', id: newId('call'), name, input });
    const wantsNotify = /发|通知|提醒|催|审批|消息/.test(ask);
    const wantsMemory = /记住|以后都|记一下/.test(ask);

    // 剧本：读取用户上传的表格 → 让用户勾选要录入的行 → 汇报
    const userText = (messages[lastUserIdx]?.content ?? []).filter((b) => b.type === 'text').map((b: any) => b.text).join('\n');
    const table = userText.match(/我上传了文件：(\S+\.(?:xlsx|csv|json|tsv))/)?.[1];
    if (table && /录入|挑|选|导入/.test(userText)) {
      if (!used.includes('read_table')) return { content: [call('read_table', { file: table })] };
      if (!used.includes('ask_user_select')) {
        const t = '表格读好了。请勾选要录入的行，我只处理你选中的数据。';
        await this.say(t, onDelta, signal);
        return { content: [{ type: 'text', text: t }, call('ask_user_select', { file: table, title: '选择要录入的数据' })] };
      }
      const r = String(lastResult?.content ?? '');
      const n = r.match(/选中了 (\d+) 行/)?.[1];
      const t = lastResult?.is_error || !n ? '好的，这次不录入。需要的时候再告诉我。' : `收到，你选了 ${n} 行，已整理好待录入的数据。\n\n> 当前是演示模式，不会真正录入系统。接入真实模型并配置好业务系统后，会逐条录入并汇报结果。`;
      await this.say(t, onDelta, signal);
      return { content: [{ type: 'text', text: t }] };
    }

    if (wantsMemory) {
      if (!used.includes('memory_read')) {
        await this.say('好的，我先看看已有的偏好记录。', onDelta, signal);
        return { content: [{ type: 'text', text: '好的，我先看看已有的偏好记录。' }, call('memory_read', { path: '/preferences.md' })] };
      }
      if (!used.includes('memory_write')) {
        const m = String(lastResult?.content ?? '').match(/版本 (\d+)\n([\s\S]*)/);
        const ver = m ? Number(m[1]) : 0;
        const old = m ? m[2].trim() + '\n' : '';
        const fact = ask.replace(/^.*?(记住|以后都|记一下)[：:，,\s]*/, '').trim() || ask;
        return { content: [call('memory_write', { path: '/preferences.md', content: `${old}- ${fact}`, if_version: ver, summary: fact.slice(0, 40) })] };
      }
      const t = '记好了。以后遇到相关的任务，我会按这个习惯来做。你可以在左侧「记忆」里随时查看或修改。';
      await this.say(t, onDelta, signal);
      return { content: [{ type: 'text', text: t }] };
    }

    if (!used.includes('update_plan')) {
      const t = `收到。我会在云端电脑里完成这件事，你可以关掉页面，做完会通知你。\n\n先列一下步骤：`;
      await this.say(t, onDelta, signal);
      const items = [
        { text: '理解需求并准备工作区', status: 'in_progress' },
        { text: '整理资料、生成报告', status: 'pending' },
        { text: '运行检查', status: 'pending' },
        { text: '交付文件', status: 'pending' },
        ...(wantsNotify ? [{ text: '发送通知（需要你确认）', status: 'pending' }] : []),
      ];
      return { content: [{ type: 'text', text: t }, call('update_plan', { items })] };
    }
    if (!used.includes('write_file')) {
      const report = `# 任务报告\n\n**你的需求：** ${ask}\n\n## 完成情况\n\n- 已在云端工作区准备好文件\n- 已运行检查命令\n- 这是演示模式生成的示例报告。接入真实模型后，这里会是按你的需求完成的真实内容。\n\n生成时间：${new Date().toLocaleString('zh-CN')}\n`;
      return { content: [call('write_file', { path: 'report.md', content: report })] };
    }
    if (!used.includes('run_command')) {
      return { content: [call('run_command', { command: 'node -e "const fs=require(\'fs\');const t=fs.readFileSync(\'report.md\',\'utf8\');console.log(\'报告共\',t.length,\'字，检查通过\')"', purpose: '检查报告内容' })] };
    }
    if (!used.includes('deliver_file')) {
      return { content: [call('deliver_file', { path: 'report.md', name: '任务报告.md' })] };
    }
    if (wantsNotify && !used.includes('notify_send')) {
      const t = '报告已经交付。接下来要把结果通知相关同事，这一步会对外发送消息，需要你确认。';
      await this.say(t, onDelta, signal);
      return { content: [{ type: 'text', text: t }, call('notify_send', { message: `【任务通知】${ask.slice(0, 40)} 已处理完成，报告请查收。`, mention: ['张磊', '李娜', '王强'], ...demoChannel(tools, ask) })] };
    }
    if (used.filter((n) => n === 'update_plan').length < 2) {
      const items = [
        { text: '理解需求并准备工作区', status: 'done' },
        { text: '整理资料、生成报告', status: 'done' },
        { text: '运行检查', status: 'done' },
        { text: '交付文件', status: 'done' },
        ...(wantsNotify ? [{ text: '发送通知（需要你确认）', status: lastResult?.is_error ? 'pending' : 'done' }] : []),
      ];
      return { content: [call('update_plan', { items })] };
    }
    const rejected = results.some((r) => r.is_error && /拒绝/.test(r.content));
    const t = rejected
      ? '好的，通知没有发出。报告已经交付在上面，需要调整消息内容或收件人的话，直接告诉我。'
      : `都办好了：\n\n1. **报告**已生成并交付，点上面的文件卡片就能下载\n2. 检查命令运行通过${wantsNotify ? '\n3. 通知已发送（如果还没有配置消息渠道，只会记录到工作区的 outbox.md）' : ''}\n\n> 现在是演示模式，上面只是示范。点左边「开始使用」配好 AI 和电脑，它就能真正干活。`;
    await this.say(t, onDelta, signal);
    return { content: [{ type: 'text', text: t }] };
  }
}

// ---------- 纯文本决策（用于感知分层与模板抽取，比看图模型便宜一个数量级） ----------
export async function askText(s: Settings, prompt: string, signal?: AbortSignal, onUsage?: (u: TokenUsage) => void): Promise<string> {
  if (s.model_provider === 'anthropic') {
    if (!s.anthropic_api_key) throw new ModelError('还没有配置模型');
    const model = s.anthropic_model || 'claude-sonnet-5-5';
    const res = await fetchRetry(
      (s.anthropic_base_url || 'https://api.anthropic.com').replace(/\/$/, '').replace(/\/v1$/, '') + '/v1/messages',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': s.anthropic_api_key, authorization: `Bearer ${s.anthropic_api_key}`, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 2000, messages: [{ role: 'user', content: prompt }] }),
      },
      '文本模型',
    );
    await ensureOk(res, '文本模型');
    const j: any = await res.json();
    const reply = (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    onUsage?.(
      j.usage
        ? { input: Number(j.usage.input_tokens ?? 0), output: Number(j.usage.output_tokens ?? 0) }
        : { input: Math.ceil(prompt.length / 3), output: Math.ceil(reply.length / 3) },
    );
    return reply;
  }
  if (s.model_provider === 'openai') {
    if (!s.openai_api_key || !s.openai_model) throw new ModelError('还没有配置模型');
    const res = await fetchRetry(
      s.openai_base_url.replace(/\/$/, '') + '/chat/completions',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${s.openai_api_key}` },
        body: JSON.stringify({ model: s.openai_model, max_tokens: 2000, messages: [{ role: 'user', content: prompt }] }),
      },
      `文本模型 ${s.openai_model}`,
    );
    await ensureOk(res, `文本模型 ${s.openai_model}`);
    const j: any = await res.json();
    const c = j.choices?.[0]?.message?.content;
    const reply = Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('') : String(c ?? '');
    onUsage?.(
      j.usage
        ? { input: Number(j.usage.prompt_tokens ?? j.usage.input_tokens ?? 0), output: Number(j.usage.completion_tokens ?? j.usage.output_tokens ?? 0) }
        : { input: Math.ceil(prompt.length / 3), output: Math.ceil(reply.length / 3) },
    );
    return reply;
  }
  throw new ModelError('演示模式下不能执行文本决策，请先在「设置」里配置真实模型');
}

// ---------- 看图：让模型看截图并回答问题 ----------
// 主模型不一定能看图（例如 qwen-max），所以单独配置一个看图模型；留空时：Claude 用同一个模型，通义千问用 qwen3-vl-plus
export function visionModelName(s: Settings) {
  if (s.vision_model?.trim()) return s.vision_model.trim();
  if (s.model_provider === 'anthropic') return s.anthropic_model || 'claude-sonnet-5-5';
  if (/dashscope|aliyuncs/i.test(s.openai_base_url ?? '')) return 'qwen3-vl-plus';
  return s.openai_model;
}

export async function lookAtImage(s: Settings, image: { data: string; mime: string }, prompt: string, signal?: AbortSignal, onUsage?: (u: TokenUsage) => void): Promise<string> {
  const model = visionModelName(s);
  if (s.model_provider === 'anthropic') {
    if (!s.anthropic_api_key) throw new ModelError('还没有配置模型，没法看截图');
    const res = await fetchRetry(
      (s.anthropic_base_url || 'https://api.anthropic.com').replace(/\/$/, '').replace(/\/v1$/, '') + '/v1/messages',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': s.anthropic_api_key, authorization: `Bearer ${s.anthropic_api_key}`, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 2000, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: image.mime, data: image.data } }, { type: 'text', text: prompt }] }] }),
      },
      '看图模型',
    );
    await ensureOk(res, '看图模型');
    const j: any = await res.json();
    const reply = (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    onUsage?.(
      j.usage
        ? { input: Number(j.usage.input_tokens ?? 0), output: Number(j.usage.output_tokens ?? 0) }
        : { input: 1200 + Math.ceil(prompt.length / 3), output: Math.ceil(reply.length / 3) },
    );
    return reply;
  }
  if (s.model_provider === 'openai') {
    if (!s.openai_api_key) throw new ModelError('还没有配置模型，没法看截图');
    const res = await fetchRetry(
      s.openai_base_url.replace(/\/$/, '') + '/chat/completions',
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${s.openai_api_key}` },
        body: JSON.stringify({ model, max_tokens: 2000, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } }, { type: 'text', text: prompt }] }] }),
      },
      `看图模型 ${model}`,
    );
    await ensureOk(res, `看图模型 ${model}`);
    const j: any = await res.json();
    const c = j.choices?.[0]?.message?.content;
    const reply = Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('') : String(c ?? '');
    onUsage?.(
      j.usage
        ? { input: Number(j.usage.prompt_tokens ?? j.usage.input_tokens ?? 0), output: Number(j.usage.completion_tokens ?? j.usage.output_tokens ?? 0) }
        : { input: 1200 + Math.ceil(prompt.length / 3), output: Math.ceil(reply.length / 3) },
    );
    return reply;
  }
  throw new ModelError('演示模式下不能看截图，请先在「设置」里配置真实模型');
}

export function createModel(s: Settings): ModelClient {
  if (s.model_provider === 'anthropic') {
    if (!s.anthropic_api_key) throw new ModelError('还没有填写 Claude 的 API 密钥，请到「设置」里配置');
    return new AnthropicClient(s.anthropic_api_key, s.anthropic_model || 'claude-sonnet-5-5', s.anthropic_base_url || 'https://api.anthropic.com');
  }
  if (s.model_provider === 'openai') {
    if (!s.openai_api_key || !s.openai_model) throw new ModelError('还没有填写模型接口的密钥或模型名，请到「设置」里配置');
    return new OpenAICompatClient(s.openai_base_url, s.openai_api_key, s.openai_model);
  }
  return new DemoClient();
}

// 设置页「测试连接」：发一个最小请求，并要求调用一次工具，确认工具调用也可用
export async function testModel(s: Settings): Promise<{ ok: boolean; message: string; ms: number }> {
  const t0 = Date.now();
  try {
    const m = createModel(s);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30_000);
    const r = await m
      .complete({
        system: '你是连接测试助手。请调用 ping 工具，参数 word 填"你好"。',
        messages: [{ role: 'user', content: [{ type: 'text', text: '请调用 ping 工具。' }] }],
        tools: [{ name: 'ping', description: '连接测试', input_schema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } }],
        signal: ctl.signal,
        onDelta: () => {},
      })
      .finally(() => clearTimeout(timer));
    const used = r.content.some((b) => b.type === 'tool_use' && b.name === 'ping');
    return {
      ok: true,
      ms: Date.now() - t0,
      message: used ? `连接成功，${m.label} 可以正常调用工具` : `连接成功，但 ${m.label} 这次没有调用工具。如果它不支持工具调用（function calling），将无法完成任务，建议换一个模型`,
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, message: (e as Error).name === 'AbortError' ? '30 秒内没有响应，请检查网络或接口地址' : (e as Error).message };
  }
}
