import { Fragment, useEffect, useState } from 'react';
import { api, type AuditRow } from '../lib/api.ts';
import { Icon } from '../components/Icon.tsx';

const TOOL: Record<string, string> = {
  run_command: '运行命令',
  write_file: '写文件',
  read_file: '读文件',
  list_files: '查看文件',
  deliver_file: '交付文件',
  web_fetch: '读取网页',
  update_plan: '更新进度',
  memory_list: '查看记忆',
  memory_read: '读取记忆',
  memory_write: '保存记忆',
  notify_send: '发送消息',
  connector_call: '调用业务系统',
  connector_upload: '上传到业务系统',
  web_operate: '操作网页系统',
  desktop_ui: '操作桌面软件',
  desktop_command: '在节点上执行命令',
  desktop_send_file: '把文件放到节点',
  desktop_fetch_file: '从节点取文件',
  desktop_screenshot: '节点截屏',
  schedule_create: '创建定时任务',
  schedule_list: '查看定时任务',
  schedule_cancel: '结束定时任务',
};
const DECISION: Record<string, [string, string]> = {
  auto: ['自动执行', 'idle'],
  approval_requested: ['请求确认', 'wait'],
  approved: ['确认后执行', 'done'],
  rejected: ['被拒绝', 'fail'],
};

export function AuditPage() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [q, setQ] = useState('');
  const [decision, setDecision] = useState('');
  const [more, setMore] = useState(true);
  const [open, setOpen] = useState<number | null>(null);

  const load = (reset = true) =>
    api.audit({ q, decision, before: reset ? undefined : rows.at(-1)?.id }).then((r) => {
      setRows(reset ? r : [...rows, ...r]);
      setMore(r.length >= 60);
    });
  useEffect(() => {
    const t = setTimeout(() => load(true), 200);
    return () => clearTimeout(t);
  }, [q, decision]);

  return (
    <div className="page wide">
      <header className="page-head">
        <div>
          <h1>操作记录</h1>
          <p className="lede">AI 做过的每一步都记在这里：调用了什么、是自动执行还是有人确认过、成功没有。记录只能追加，不能修改。</p>
        </div>
      </header>
      <div className="toolbar">
        <label className="search-box">
          <Icon name="search" size={15} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索任务名、操作或内容" aria-label="搜索" />
        </label>
        <div className="seg" role="group" aria-label="筛选">
          {[
            ['', '全部'],
            ['approved', '确认后执行'],
            ['rejected', '被拒绝'],
            ['auto', '自动执行'],
          ].map(([k, l]) => (
            <button key={k} className={decision === k ? 'on' : ''} onClick={() => setDecision(k)}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="table-card">
        <table className="data-table audit">
          <thead>
            <tr>
              <th>时间</th>
              <th>任务</th>
              <th>操作</th>
              <th>方式</th>
              <th>结果</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const d = DECISION[r.decision] ?? [r.decision, 'idle'];
              return (
                <Fragment key={r.id}>
                  <tr className="clickable" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    <td className="mono muted">{new Date(r.created_at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</td>
                    <td>
                      <a href={`#/s/${r.session_id}`} onClick={(e) => e.stopPropagation()}>
                        {r.session_title ?? '（已删除的任务）'}
                      </a>
                      {r.owner_name && <small className="muted"> · {r.owner_name}</small>}
                    </td>
                    <td>{TOOL[r.tool] ?? (r.tool.startsWith('api_') ? `接口：${r.tool.slice(4)}` : r.tool)}</td>
                    <td>
                      <span className={`pill ${d[1]}`}>{d[0]}</span>
                    </td>
                    <td>{r.ok === null ? <span className="muted">—</span> : r.ok ? <span className="good">成功{r.ms !== null ? ` · ${r.ms < 100 ? '不到 0.1' : (r.ms / 1000).toFixed(1)} 秒` : ''}</span> : <span className="bad">失败</span>}</td>
                  </tr>
                  {open === r.id && (
                    <tr className="detail-row">
                      <td colSpan={5}>
                        <pre>{pretty(r.input)}</pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <p className="empty-line pad">还没有记录。</p>}
      </div>
      {more && rows.length > 0 && (
        <button className="btn-quiet load-more" onClick={() => load(false)}>
          加载更早的记录
        </button>
      )}
    </div>
  );
}

const pretty = (s: string) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
};
