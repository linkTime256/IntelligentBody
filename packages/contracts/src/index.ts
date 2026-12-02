// 智能躯体 · 前后端共享的类型定义（唯一的类型来源）

export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled';
export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';

// ---------- 对话内容块（与模型无关的中立格式） ----------
export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;
export type ChatMessage = { role: 'user' | 'assistant'; content: ContentBlock[] };

// ---------- 事件（只追加，seq 在会话内递增） ----------
export type PlanItem = { text: string; status: 'pending' | 'in_progress' | 'done' };

export type EventPayloads = {
  'message.user': { text: string; source?: string };
  'message.assistant': { content: ContentBlock[] };
  'tool_call.started': { tool_use_id: string; name: string; input: Record<string, unknown>; risk: RiskLevel; title: string };
  'tool_call.finished': { tool_use_id: string; name: string; ok: boolean; output: string; ms: number };
  'tool_call.progress': { tool_use_id: string; text: string; image?: string };
  'approval.requested': { approval_id: string; tool_use_id: string; name: string; input: Record<string, unknown>; risk: RiskLevel; title: string; summary: string; image?: string };
  'approval.decided': { approval_id: string; tool_use_id: string; decision: 'approve' | 'reject'; actor?: string; scope?: 'once' | 'session'; grant?: string };
  // 让用户从一张表里挑选要处理的数据（预览 + 勾选）
  'question.requested': { approval_id: string; tool_use_id: string; name: string; title: string; note?: string; source?: string; columns: string[]; rows: string[][]; total: number; multiple: boolean; preselect: 'all' | 'none' };
  'question.answered': { approval_id: string; tool_use_id: string; rows: number[]; cancelled?: boolean; note?: string; actor?: string };
  'plan.updated': { items: PlanItem[] };
  'file.delivered': { file_id: string; name: string; path: string; size: number };
  'file.uploaded': { name: string; path: string; size: number };
  'memory.saved': { path: string; summary: string };
  'run.status_changed': { status: RunStatus; reason?: string };
  'summary.compacted': { summary: string };
};
export type EventType = keyof EventPayloads;

export type SessionEvent<T extends EventType = EventType> = {
  seq: number;
  session_id: string;
  run_id: string | null;
  type: T;
  payload: EventPayloads[T];
  created_at: string;
};

// 只走实时通道、不落库的流式增量
export type LiveDelta = { type: 'message.delta'; run_id: string; text: string } | { type: 'message.delta.reset'; run_id: string };

// ---------- 接口数据 ----------
export type SessionSummary = {
  id: string;
  title: string;
  status: RunStatus | 'idle';
  updated_at: string;
  created_at: string;
  user_id?: string;
  owner_name?: string | null;
};

export type MemoryFile = { path: string; content: string; version: number; updated_at: string };

export type ModelProvider = 'demo' | 'anthropic' | 'openai';
export type Settings = {
  model_provider: ModelProvider;
  anthropic_api_key: string;
  anthropic_model: string;
  anthropic_base_url?: string;
  openai_base_url: string;
  openai_api_key: string;
  openai_model: string;
  vision_model?: string; // 看截图用的模型（留空自动选择）
  memory_enabled: boolean;
  sandbox_allowlist?: string[];
};

export type DeliveredFile = { id: string; name: string; path: string; size: number; created_at: string };

// 工具对前端展示用的友好名称
export const TOOL_TITLES: Record<string, string> = {
  run_command: '运行命令',
  read_file: '读取文件',
  write_file: '写入文件',
  list_files: '查看文件',
  deliver_file: '交付文件',
  update_plan: '更新任务清单',
  web_fetch: '读取网页',
  memory_list: '查看记忆',
  memory_read: '读取记忆',
  memory_write: '保存记忆',
  notify_send: '发送消息',
  read_table: '读取表格',
  ask_user_select: '请你选择数据',
  computer_task: '操作电脑',
  computer_confirm: '确认这一步',
};
