// Agent 运行时：领取一个 Run，从事件日志恢复上下文，循环"调模型 → 策略检查 → 执行工具 → 写事件"，
// 直到完成、等待审批、失败或被取消。worker 自身不保存状态，任何时候崩溃都能由别的 worker 接着跑。
import type { ChatMessage, ContentBlock, SessionEvent, ToolUseBlock } from '../../../../packages/contracts/src/index.ts';
import { config } from '../config.ts';
import { appendEvent, emitLive, listEvents } from '../store/events.ts';
import * as repo from '../store/repo.ts';
import { createModel, ModelError } from './models.ts';
import { buildSystemPrompt } from './prompt.ts';
import { resetRunVisionSteps } from './operator.ts';
import { distillMemoryAsync } from './memory-distill.ts';
import { allTools, findTool, needsApproval, grantKey } from './tools.ts';
import { checkMonthlyQuota, recordUsage } from '../store/usage.ts';

const controllers = new Map<string, AbortController>();

export function abortRun(runId: string) {
  controllers.get(runId)?.abort();
}

// ---------- 从事件重建给模型的对话 ----------
function clip(s: string, max = config.run.maxToolOutputForModel) {
  return s.length <= max ? s : s.slice(0, max * 0.6) + `\n…（中间省略 ${s.length - max} 个字符）…\n` + s.slice(-max * 0.4);
}

export function buildMessages(events: SessionEvent[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const pushUser = (b: ContentBlock) => {
    const last = out.at(-1);
    if (last?.role === 'user') last.content.push(b);
    else out.push({ role: 'user', content: [b] });
  };
  for (const e of events) {
    if (e.type === 'message.user') pushUser({ type: 'text', text: (e.payload as any).text });
    else if (e.type === 'message.assistant') {
      const content = (e.payload as any).content as ContentBlock[];
      if (content.length) out.push({ role: 'assistant', content });
    } else if (e.type === 'file.uploaded') {
      const p = e.payload as any;
      pushUser({ type: 'text', text: `（我上传了文件：${p.path}，${p.size < 1024 * 1024 ? Math.ceil(p.size / 1024) + ' KB' : (p.size / 1024 / 1024).toFixed(1) + ' MB'}，在工作区里）` });
    } else if (e.type === 'tool_call.finished') {
      const p = e.payload as any;
      pushUser({ type: 'tool_result', tool_use_id: p.tool_use_id, content: clip(p.output), is_error: !p.ok });
    }
  }
  // 同一个用户轮次里，工具结果必须排在文字前面
  for (const m of out) if (m.role === 'user') m.content.sort((a, b) => (a.type === 'tool_result' ? 0 : 1) - (b.type === 'tool_result' ? 0 : 1));
  // 简单的上下文预算：过长时从最早的完整用户发言处截断
  let total = JSON.stringify(out).length;
  while (total > 400_000 && out.length > 4) {
    const cut = out.findIndex((m, i) => i > 0 && m.role === 'user' && m.content.every((b) => b.type === 'text'));
    if (cut <= 0) break;
    out.splice(0, cut);
    total = JSON.stringify(out).length;
  }
  return out;
}

// 最后一条 assistant 消息里还没有结果的工具调用
function pendingToolUses(events: SessionEvent[]) {
  let lastAssistant: SessionEvent | undefined;
  for (const e of events) if (e.type === 'message.assistant') lastAssistant = e;
  if (!lastAssistant) return [];
  const calls = ((lastAssistant.payload as any).content as ContentBlock[]).filter((b): b is ToolUseBlock => b.type === 'tool_use');
  const after = events.filter((e) => e.seq > lastAssistant!.seq);
  const finished = new Set(after.filter((e) => e.type === 'tool_call.finished').map((e) => (e.payload as any).tool_use_id));
  const started = new Set(after.filter((e) => e.type === 'tool_call.started').map((e) => (e.payload as any).tool_use_id));
  return calls.filter((c) => !finished.has(c.id)).map((c) => ({ call: c, started: started.has(c.id) }));
}

type ToolOutcome = 'done' | 'paused';

async function handleTool(sessionId: string, runId: string, call: ToolUseBlock, wasStarted: boolean, signal: AbortSignal): Promise<ToolOutcome> {
  const finish = (ok: boolean, output: string, ms = 0) => appendEvent(sessionId, runId, 'tool_call.finished', { tool_use_id: call.id, name: call.name, ok, output, ms });
  const ownerId = repo.sessionOwner(sessionId);
  const tool = findTool(call.name, ownerId);
  if (!tool) {
    finish(false, `没有名为 ${call.name} 的工具`);
    return 'done';
  }
  // 隐藏的工具不给模型用：模型可能照着历史记录里的旧调用去点界面，绕开操作员的检查和确认
  if (tool.hidden) {
    finish(false, `「${call.name}」已停用，不能再用。要在电脑上做事，只能用 computer_task；它报错时把错误原样告诉用户，不要换别的办法去点界面。`);
    return 'done';
  }
  const risk = tool.risk(call.input);
  const title = tool.title(call.input);

  // 中断恢复：开始了但没有结束
  if (wasStarted && !tool.idempotent) {
    finish(false, '上次执行时被中断，结果未知。请先检查实际状态，再决定是否需要重试。');
    return 'done';
  }

  // 需要用户作答（例如勾选数据）：先提问并挂起，回答后再给出结果
  if (tool.ask && tool.answer) {
    const ctx = { sessionId, runId, signal };
    const apr = repo.approvalForTool(runId, call.id);
    if (!apr) {
      let q: Awaited<ReturnType<NonNullable<typeof tool.ask>>>;
      try {
        q = await tool.ask(ctx, call.input);
      } catch (e: any) {
        q = `准备问题时出错：${e?.message ?? e}`;
      }
      if (typeof q === 'string') {
        finish(false, q);
        return 'done';
      }
      const approvalId = repo.createApproval(runId, sessionId, call.id);
      appendEvent(sessionId, runId, 'question.requested', { approval_id: approvalId, tool_use_id: call.id, name: call.name, ...q });
      return 'paused';
    }
    if (apr.status === 'pending') return 'paused';
    if (apr.status === 'rejected') {
      finish(false, '用户取消了选择。请问用户接下来怎么做，不要自行处理任何数据。');
      return 'done';
    }
    const t0 = Date.now();
    try {
      finish(true, await tool.answer(ctx, call.input, JSON.parse(apr.answer ?? '{"rows":[]}')), Date.now() - t0);
    } catch (e: any) {
      finish(false, `处理用户的选择时出错：${e?.message ?? e}`, Date.now() - t0);
    }
    repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: 'answered', ok: true, ms: Date.now() - t0 });
    return 'done';
  }

  // 策略检查：需要审批的操作先挂起
  // 用户在这个任务里选过"不再询问"的同类操作，直接放行（对外发送等 L3 操作每次都问）
  const granted =
    needsApproval(risk) &&
    risk !== 'L3' &&
    !repo.approvalForTool(runId, call.id) &&
    listEvents(sessionId).some((e) => e.type === 'approval.decided' && (e.payload as any).grant === grantKey(call.name, call.input));
  if (granted) repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: 'approved_in_session' });
  if (needsApproval(risk) && !granted) {
    const apr = repo.approvalForTool(runId, call.id);
    if (!apr) {
      const approvalId = repo.createApproval(runId, sessionId, call.id);
      appendEvent(sessionId, runId, 'approval.requested', {
        approval_id: approvalId,
        tool_use_id: call.id,
        name: call.name,
        input: call.input,
        risk,
        title,
        summary: tool.summary?.(call.input) ?? title,
        image: tool.preview?.(call.input),
      });
      repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: 'approval_requested' });
      return 'paused';
    }
    if (apr.status === 'pending') return 'paused';
    if (apr.status === 'rejected') {
      repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: 'rejected' });
      finish(false, '用户拒绝了这个操作，没有执行。请询问用户想怎么调整，不要再次尝试同样的操作。');
      return 'done';
    }
  }

  appendEvent(sessionId, runId, 'tool_call.started', { tool_use_id: call.id, name: call.name, input: call.input, risk, title });
  const t0 = Date.now();
  try {
    const progress = (text: string, image?: string) => appendEvent(sessionId, runId, 'tool_call.progress', { tool_use_id: call.id, text: text.slice(0, 500), image });
    const output = await tool.run({ sessionId, runId, signal, toolUseId: call.id, progress }, call.input);
    const ms = Date.now() - t0;
    finish(true, output, ms);
    repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: needsApproval(risk) ? 'approved' : 'auto', ok: true, ms });
  } catch (e: any) {
    const ms = Date.now() - t0;
    finish(false, `执行出错：${e?.message ?? e}`, ms);
    repo.audit({ session_id: sessionId, run_id: runId, tool: call.name, input: call.input, decision: 'auto', ok: false, ms });
  }
  return 'done';
}

export async function executeRun(run: repo.RunRow, workerId: string) {
  const ac = new AbortController();
  controllers.set(run.id, ac);
  const lease = setInterval(() => repo.renewLease(run.id, workerId), config.run.leaseMs / 3);
  const sid = run.session_id;
  try {
    const settings = repo.getSettings();
    const model = createModel(settings);

    for (;;) {
      if (repo.getRun(run.id)?.status !== 'running') return; // 被取消
      const events = listEvents(sid);

      // 先处理上一轮未完成的工具调用（包括审批通过后的恢复）
      const pending = pendingToolUses(events);
      if (pending.length) {
        for (const p of pending) {
          if (ac.signal.aborted) return;
          const r = await handleTool(sid, run.id, p.call, p.started, ac.signal);
          if (r === 'paused') {
            repo.setRunStatus(run.id, 'waiting_approval');
            return;
          }
        }
        continue;
      }

      const steps = repo.bumpSteps(run.id);
      if (steps > config.run.maxSteps) {
        appendEvent(sid, run.id, 'message.assistant', { content: [{ type: 'text', text: `已经连续执行了 ${config.run.maxSteps} 步，先停一下。需要继续的话，回复"继续"即可。` }] });
        repo.setRunStatus(run.id, 'completed', '达到步数上限');
        return;
      }
      if (config.run.maxTokensPerRun > 0) {
        const used = repo.getRunTokens(run.id);
        if (used >= config.run.maxTokensPerRun) {
          appendEvent(sid, run.id, 'message.assistant', {
            content: [{ type: 'text', text: `本次任务已消耗约 ${used.toLocaleString('zh-CN')} Token，达到单任务预算上限（${config.run.maxTokensPerRun.toLocaleString('zh-CN')}），已自动暂停以防继续消耗费用。需要继续的话，回复"继续"开启新一轮。` }],
          });
          repo.setRunStatus(run.id, 'completed', '达到 Token 预算上限');
          return;
        }
      }

      const ownerId = repo.sessionOwner(sid);
      const quotaErr = checkMonthlyQuota(ownerId);
      if (quotaErr) {
        appendEvent(sid, run.id, 'message.assistant', { content: [{ type: 'text', text: quotaErr }] });
        repo.setRunStatus(run.id, 'completed', '达到月度 Token 配额');
        return;
      }

      emitLive(sid, { type: 'message.delta.reset', run_id: run.id });
      const result = await model.complete({
        system: buildSystemPrompt(sid, model.label),
        messages: buildMessages(events),
        tools: allTools(ownerId).filter((t) => !t.hidden).map(({ name, description, input_schema }) => ({ name, description, input_schema })),
        signal: ac.signal,
        onDelta: (text) => emitLive(sid, { type: 'message.delta', run_id: run.id, text }),
      });
      if (result.usage) {
        recordUsage({ userId: ownerId, sessionId: sid, runId: run.id, model: model.label, kind: 'chat', input: result.usage.input, output: result.usage.output });
      }
      if (ac.signal.aborted) return;
      appendEvent(sid, run.id, 'message.assistant', { content: result.content });
      if (!result.content.some((b) => b.type === 'tool_use')) {
        repo.setRunStatus(run.id, 'completed');
        void distillMemoryAsync(sid, run.id).catch(() => {});
        return;
      }
    }
  } catch (e: any) {
    if (ac.signal.aborted) return;
    const msg = e instanceof ModelError ? e.message : `运行出错：${e?.message ?? e}`;
    console.error('[run]', run.id, e);
    appendEvent(sid, run.id, 'message.assistant', { content: [{ type: 'text', text: `出错了：${msg}` }] });
    repo.setRunStatus(run.id, 'failed', msg);
  } finally {
    clearInterval(lease);
    controllers.delete(run.id);
    resetRunVisionSteps(run.id);
  }
}
