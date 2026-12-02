// 真模型路径测试：用模拟的 Claude / OpenAI 兼容接口跑完整的多轮工具调用。npm run test:model
// 模拟服务器会严格检查请求格式，并在第一次请求时返回 529 来验证自动重试。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

let fail = 0;
const ok = (n: string, c: boolean, d = '') => { if (!c) fail++; console.log(c ? '✅' : '❌', n, d); };
const problems: string[] = [];
let calls = 0;
let firstBusy = true;

// ---------- 校验收到的对话 ----------
function checkAnthropic(body: any) {
  const m = body.messages as any[];
  if (m[0]?.role !== 'user') problems.push('第一条不是 user');
  for (let i = 1; i < m.length; i++) if (m[i].role === m[i - 1].role) problems.push(`第 ${i} 条角色没有交替`);
  for (const msg of m) for (const b of msg.content) if (b.type === 'text' && !b.text.trim()) problems.push('出现空文本块');
  for (let i = 0; i < m.length; i++) {
    const uses = m[i].role === 'assistant' ? m[i].content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id) : [];
    if (uses.length) {
      const next = m[i + 1]?.content ?? [];
      for (const id of uses) if (!next.some((b: any) => b.type === 'tool_result' && b.tool_use_id === id)) problems.push(`工具调用 ${id} 后面没有结果`);
      if (next[0]?.type !== 'tool_result') problems.push('工具结果没有排在最前面');
    }
  }
  if (!body.system?.[0]?.text?.includes('智能躯体')) problems.push('系统提示词缺失');
  if (!body.tools?.some((t: any) => t.name === 'run_command')) problems.push('工具列表缺失');
}
function checkOpenAI(body: any) {
  const m = body.messages as any[];
  if (m[0]?.role !== 'system') problems.push('第一条不是 system');
  for (let i = 0; i < m.length; i++) {
    if (m[i].role === 'assistant' && m[i].tool_calls) {
      for (const tc of m[i].tool_calls) {
        if (!m.slice(i + 1).some((x) => x.role === 'tool' && x.tool_call_id === tc.id)) problems.push(`tool_call ${tc.id} 没有结果`);
        if (typeof tc.function.arguments !== 'string') problems.push('arguments 不是字符串');
      }
    }
  }
  if (!body.tools?.[0]?.function?.parameters) problems.push('工具格式不对');
}

// ---------- 剧本：写文件 → 运行命令 → 汇报 ----------
function step(results: string[]) {
  if (results.length === 0) return { text: '好的，我先写一个文件。', tool: { name: 'write_file', input: { path: 'hello.txt', content: '来自真模型的问候 42' } } };
  if (results.length === 1) return { text: '', tool: { name: 'run_command', input: { command: 'cat hello.txt || type hello.txt', purpose: '查看文件' } } };
  const last = results.at(-1)!;
  return { text: last.includes('42') ? '完成了，文件内容已确认：42。' : '没看到命令结果', tool: null };
}

const sse = (res: http.ServerResponse, events: [string | null, unknown][]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [ev, data] of events) res.write((ev ? `event: ${ev}\n` : '') + `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (firstBusy) {
    firstBusy = false;
    res.writeHead(529).end('{"type":"error","error":{"type":"overloaded_error"}}');
    return;
  }
  calls++;
  if (req.url === '/v1/messages') {
    if (req.headers['x-api-key'] !== 'sk-test') return res.writeHead(401).end('bad key');
    checkAnthropic(body);
    const results = body.messages.flatMap((m: any) => m.content.filter((b: any) => b.type === 'tool_result').map((b: any) => b.content));
    if (body.tools.length === 1) {
      // 测试连接
      return sse(res, [
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ping', name: 'ping', input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"word":"你好"}' } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    }
    const s = step(results);
    const ev: [string, unknown][] = [['message_start', { type: 'message_start', message: { id: 'm' } }]];
    let i = 0;
    if (s.text) {
      ev.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }]);
      for (const part of s.text.match(/.{1,4}/gsu)!) ev.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: part } }]);
      ev.push(['content_block_stop', { type: 'content_block_stop', index: i }]);
      i++;
    } else {
      // 故意发一个空文本块，检查不会被回传
      ev.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }]);
      i++;
    }
    if (s.tool) {
      const json = JSON.stringify(s.tool.input);
      ev.push(['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `toolu_${calls}`, name: s.tool.name, input: {} } }]);
      for (let k = 0; k < json.length; k += 7) ev.push(['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: json.slice(k, k + 7) } }]);
    }
    ev.push(['message_delta', { type: 'message_delta', delta: { stop_reason: s.tool ? 'tool_use' : 'end_turn' } }], ['message_stop', { type: 'message_stop' }]);
    return sse(res, ev);
  }
  if (req.url === '/v1/chat/completions') {
    if (req.headers.authorization !== 'Bearer sk-test') return res.writeHead(401).end('bad key');
    checkOpenAI(body);
    const results = body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    if (body.tools.length === 1) return sse(res, [[null, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ping', arguments: '{"word":"你好"}' } }] } }] }], [null, '[DONE]']]);
    const s = step(results);
    const ev: [null, unknown][] = [];
    if (s.text) for (const part of s.text.match(/.{1,4}/gsu)!) ev.push([null, { choices: [{ delta: { content: part } }] }]);
    if (s.tool) {
      const json = JSON.stringify(s.tool.input);
      // 模拟部分国内服务商：每个分片都重复带 id 和 name
      for (let k = 0; k < json.length; k += 9) ev.push([null, { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: { name: s.tool.name, arguments: json.slice(k, k + 9) } }] } }] }]);
    }
    ev.push([null, { choices: [{ delta: {}, finish_reason: s.tool ? 'tool_calls' : 'stop' }] }], [null, '[DONE]']);
    return sse(res, ev);
  }
  res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(38999, '127.0.0.1', r));

async function runCase(provider: 'anthropic' | 'openai') {
  problems.length = 0;
  calls = 0;
  firstBusy = true;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-model-'));
  const port = provider === 'anthropic' ? 38811 : 38812;
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: data,
    MODEL_PROVIDER: provider,
    ANTHROPIC_API_KEY: 'sk-test',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:38999',
    OPENAI_BASE_URL: 'http://127.0.0.1:38999/v1',
    OPENAI_API_KEY: 'sk-test',
    OPENAI_MODEL: 'mock-model',
    SANDBOX_NETWORK: 'none',
    SANDBOX_PROXY_PORT: String(port + 100),
  };
  const srv = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50 && !log.includes('已启动'); i++) await new Promise((r) => setTimeout(r, 200));
  let cookie = '';
  const j = async (method: string, url: string, b?: unknown) => (await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie }, body: b ? JSON.stringify(b) : undefined })).json();
  try {
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-pass-123' }) });
    cookie = String(setup.headers.get('set-cookie')).split(';')[0];
    const s = await j('POST', '/api/sessions', {});
    await j('POST', `/api/sessions/${s.id}/messages`, { text: '写个文件并检查' });
    let status = '';
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await j('GET', `/api/sessions/${s.id}`)).status;
      if (['completed', 'failed'].includes(status)) break;
    }
    const events = await j('GET', `/api/sessions/${s.id}/events?since=0`);
    const finalText = events.filter((e: any) => e.type === 'message.assistant').flatMap((e: any) => e.payload.content).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('|');
    const tools = events.filter((e: any) => e.type === 'tool_call.finished').map((e: any) => `${e.payload.name}:${e.payload.ok ? 'ok' : 'err'}`);
    ok(`${provider}：任务完成`, status === 'completed', `状态 ${status}`);
    ok(`${provider}：工具依次成功执行`, tools.join(',') === 'write_file:ok,run_command:ok', tools.join(','));
    ok(`${provider}：模型拿到了命令结果并据此回答`, finalText.includes('42'), finalText.slice(-30));
    ok(`${provider}：请求格式全部合规`, problems.length === 0, problems.slice(0, 3).join('；'));
    ok(`${provider}：遇到 529 自动重试`, calls >= 3);
    const t = await j('POST', '/api/settings/test', {});
    ok(`${provider}：测试连接`, t.ok && /可以正常调用工具/.test(t.message), t.message);
    if (status !== 'completed') console.log(log.slice(-1500));
  } finally {
    srv.kill();
    fs.rmSync(data, { recursive: true, force: true });
  }
}

await runCase('anthropic');
await runCase('openai');
server.close();
console.log(fail ? `\n${fail} 项未通过` : '\n全部通过');
process.exit(fail ? 1 : 0);
