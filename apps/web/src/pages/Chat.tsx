import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import type { DeliveredFile, SessionSummary } from '../../../../packages/contracts/src/index.ts';
import { api, downloadUrl, fmtBytes, subscribe, type SessionSandbox } from '../lib/api.ts';
import { apply, emptyView, formatMs, formatSize, hhmm, isBusy, type Part, type View } from '../lib/session.ts';
import { Markdown } from '../lib/markdown.tsx';
import { useMe } from '../lib/me.ts';
import { Icon, toolIcon } from '../components/Icon.tsx';
import { go, STATUS } from '../App.tsx';

const EXAMPLES: { icon: string; title: string; text: string }[] = [
  { icon: 'monitor', title: '在电脑软件里办事', text: '在微信里给「文件传输助手」发一句：今天的报表已经做好了' },
  { icon: 'file', title: '整理表格', text: '把附件里的销售数据按区域和月份汇总成表格，标出比上月下降超过 10% 的区域' },
  { icon: 'globe', title: '录数据进系统', text: '把桌面上「本月订单.xlsx」里的订单，让我勾选后录进 ERP 的销售订单里' },
  { icon: 'bell', title: '定时提醒', text: '每个工作日下午 5 点，提醒项目群里还没交日报的人' },
];

// ---------- 输入框：文字 + 附件（点按钮或拖进来） ----------
type Pending = { file: File; id: string };

function Composer({ onSend, busy, autoFocus, big, placeholder, initial }: { onSend: (t: string, files: File[]) => Promise<void> | void; busy?: boolean; autoFocus?: boolean; big?: boolean; placeholder?: string; initial?: string }) {
  const [text, setText] = useState(initial ?? '');
  const [files, setFiles] = useState<Pending[]>([]);
  const [sending, setSending] = useState(false);
  const [drag, setDrag] = useState(false);
  const [err, setErr] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 260) + 'px';
  }, [text]);
  useEffect(() => {
    if (initial && ref.current) ref.current.setSelectionRange(initial.length, initial.length);
  }, [initial]);
  const add = (list: FileList | null) => {
    if (!list) return;
    const arr = [...list].filter((f) => f.size <= 100 * 1024 * 1024);
    if (arr.length < list.length) setErr('单个文件不能超过 100 MB，超过的已跳过');
    setFiles((old) => [...old, ...arr.map((file) => ({ file, id: `${file.name}-${file.size}-${Math.random()}` }))]);
  };
  const submit = async () => {
    const t = text.trim();
    if ((!t && !files.length) || sending) return;
    setSending(true);
    setErr('');
    try {
      await onSend(t || '请看一下我上传的文件', files.map((f) => f.file));
      setText('');
      setFiles([]);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    add(e.dataTransfer.files);
  };
  return (
    <div
      className={`composer ${big ? 'big' : ''} ${drag ? 'drag' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={onDrop}
    >
      {files.length > 0 && (
        <ul className="attach-list">
          {files.map((f) => (
            <li key={f.id}>
              <Icon name="file" size={14} />
              <span>{f.file.name}</span>
              <small>{formatSize(f.file.size)}</small>
              <button onClick={() => setFiles((l) => l.filter((x) => x.id !== f.id))} aria-label={`移除 ${f.file.name}`}>
                <Icon name="x" size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <label htmlFor={big ? 'composer-big' : 'composer-input'} className="sr-only">
        给智能躯体交代任务
      </label>
      <textarea
        id={big ? 'composer-big' : 'composer-input'}
        ref={ref}
        rows={big ? 3 : 1}
        value={text}
        autoFocus={autoFocus}
        placeholder={placeholder ?? (busy ? '还可以继续补充要求，它会在下一步带上…' : '说清楚想要什么结果')}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        onPaste={(e) => e.clipboardData.files.length && add(e.clipboardData.files)}
      />
      <div className="composer-bar">
        <button type="button" className="composer-attach" onClick={() => picker.current?.click()} aria-label="添加附件">
          <Icon name="clip" size={17} />
          <span>附件</span>
        </button>
        <input ref={picker} type="file" multiple hidden onChange={(e) => (add(e.target.files), (e.target.value = ''))} />
        <span className="hint">{drag ? '松开就能添加文件' : 'Enter 发送 · Shift + Enter 换行'}</span>
        <button className="btn-send" onClick={submit} disabled={(!text.trim() && !files.length) || sending} aria-label="发送">
          <span>{sending ? (files.length ? '上传中…' : '发送中…') : busy ? '补充' : '交给它'}</span>
          <Icon name="send" size={17} />
        </button>
      </div>
      {err && <p className="composer-err">{err}</p>}
    </div>
  );
}

async function sendWithFiles(sid: string, text: string, files: File[]) {
  for (const f of files) await api.upload(sid, f);
  await api.send(sid, text);
}

// ---------- 首页 ----------
function Welcome({ sessions, onChanged }: { sessions: SessionSummary[]; onChanged: () => void }) {
  const { user } = useMe();
  const start = async (text: string, files: File[] = []) => {
    const s = await api.createSession();
    await sendWithFiles(s.id, text, files);
    onChanged();
    go(`/s/${s.id}`);
  };
  const [draft, setDraft] = useState<string | null>(null);
  const hour = new Date().getHours();
  const hello = hour < 6 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  const waiting = sessions.filter((s) => s.status === 'waiting_approval');
  const running = sessions.filter((s) => s.status === 'running' || s.status === 'queued');
  const today = new Date().toDateString();
  const doneToday = sessions.filter((s) => s.status === 'completed' && new Date(s.updated_at).toDateString() === today);
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <p className="welcome-hello">
          {hello}，{user.display_name}
        </p>
        <h1>今天交给我什么事？</h1>
        <p className="lede">像交代同事一样说清楚要什么结果。它会在你的电脑上一步步做，每一步都能看到；发送、提交、删除这类收不回的事，会先问你同意。</p>
        <Composer key={draft ?? ''} initial={draft ?? ''} onSend={start} autoFocus big placeholder="例如：在微信里给张三发：明天上午十点开会" />

        {(waiting.length > 0 || running.length > 0 || doneToday.length > 0) && (
          <section className="today" aria-label="当前情况">
            {waiting.length > 0 && (
              <a className="today-item wait" href={`#/s/${waiting[0].id}`}>
                <strong>{waiting.length}</strong>
                <span>件等你处理</span>
                <small>{waiting[0].title}</small>
              </a>
            )}
            {running.length > 0 && (
              <a className="today-item busy" href={`#/s/${running[0].id}`}>
                <strong>{running.length}</strong>
                <span>件正在做</span>
                <small>{running[0].title}</small>
              </a>
            )}
            {doneToday.length > 0 && (
              <a className="today-item done" href={`#/s/${doneToday[0].id}`}>
                <strong>{doneToday.length}</strong>
                <span>件今天做完</span>
                <small>{doneToday[0].title}</small>
              </a>
            )}
          </section>
        )}

        <section className="examples" aria-label="可以这样交代">
          <h2>可以这样交代</h2>
          <div className="example-grid">
            {EXAMPLES.map((e) => (
              <button key={e.title} className="example" onClick={() => setDraft(e.text)}>
                <span className="example-icon">
                  <Icon name={e.icon} size={16} />
                </span>
                <span>
                  <strong>{e.title}</strong>
                  <small>{e.text}</small>
                </span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------- 工作日志 ----------
type StepPart = Extract<Part, { kind: 'step' }>;
const STEP_LABEL: Record<string, string> = { queued: '准备中', running: '进行中', ok: '', error: '没成功', waiting: '等你确认', rejected: '已取消' };

// 当前任务的截图地址（电脑操作员每一步的截图）
const screenUrl = (image: string) => {
  const sid = location.hash.match(/#\/s\/([\w-]+)/)?.[1] ?? '';
  return `/api/sessions/${sid}/screens?path=${encodeURIComponent(image)}`;
};

// 电脑操作员边做边报告：最新截图 + 最近几步
function StepProgress({ items, live }: { items: NonNullable<StepPart['progress']>; live: boolean }) {
  const [all, setAll] = useState(false);
  const shot = [...items].reverse().find((x) => x.image)?.image;
  const shown = all ? items : items.slice(-4);
  return (
    <div className="step-progress">
      {shot && (
        <a className="step-shot" href={screenUrl(shot)} target="_blank" rel="noreferrer" title="打开大图">
          <img src={screenUrl(shot)} alt="电脑屏幕的最新截图" loading="lazy" />
          {live && <span className="step-shot-live">实时</span>}
        </a>
      )}
      <ol className="step-trail" aria-live="polite">
        {items.length > shown.length && (
          <li>
            <button className="link" onClick={() => setAll(true)}>
              显示前面 {items.length - shown.length} 步
            </button>
          </li>
        )}
        {shown.map((x, k) => (
          <li key={k}>
            <time>{hhmm(x.at)}</time> {x.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

function StepLine({ s }: { s: StepPart }) {
  const [open, setOpen] = useState(false);
  const cmd = s.name === 'run_command' ? String(s.input.command ?? '') : '';
  return (
    <li className={`step ${s.status}`}>
      <time className="step-at">{hhmm(s.at)}</time>
      <span className="step-node" aria-hidden="true">
        {s.status === 'ok' ? <Icon name="check" size={11} /> : s.status === 'error' || s.status === 'rejected' ? <Icon name="x" size={11} /> : <Icon name={toolIcon(s.name)} size={11} />}
      </span>
      <div className="step-body">
        <button className="step-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <span className="step-title">{s.title}</span>
          {STEP_LABEL[s.status] && <span className="step-state">{s.status === 'waiting' && s.name === 'ask_user_select' ? '等你选择' : STEP_LABEL[s.status]}</span>}
          {s.status === 'ok' && s.ms !== undefined && <span className="step-time">{formatMs(s.ms)}</span>}
          <Icon name="chevron" size={14} />
        </button>
        {s.progress && s.progress.length > 0 && <StepProgress items={s.progress} live={s.status === 'running'} />}
        {open && (
          <div className="step-detail">
            {cmd && <pre className="cmd">$ {cmd}</pre>}
            {!cmd && Object.keys(s.input).length > 0 && s.name !== 'write_file' && <pre className="kv">{JSON.stringify(s.input, null, 2)}</pre>}
            {s.name === 'write_file' && <pre className="kv">{String(s.input.content ?? '').slice(0, 3000)}</pre>}
            {s.output && <pre className="out">{s.output}</pre>}
          </div>
        )}
      </div>
    </li>
  );
}

function ApprovalSlip({ p }: { p: Extract<Part, { kind: 'approval' }> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const decide = async (d: 'approve' | 'reject', scope: 'once' | 'session' = 'once') => {
    setBusy(true);
    setErr('');
    try {
      await api.decide(p.id, d, scope);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (p.decision !== 'pending')
    return (
      <div className={`slip-done ${p.decision}`}>
        <Icon name={p.decision === 'approve' ? 'check' : 'x'} size={14} />
        {p.decision === 'approve' ? `已同意：${p.title}${p.scope === 'session' ? '（这个任务里同类操作不再询问）' : ''}` : `没有同意：${p.title}`}
      </div>
    );
  return (
    <section className="slip" aria-label="需要你确认">
      <header>
        <span className="slip-mark" aria-hidden="true">
          <Icon name="shield" size={16} />
        </span>
        <div>
          <strong>需要你确认</strong>
          <small>{p.risk === 'L3' ? '对外发送或不可撤回的操作' : '这一步会做正式修改'}</small>
        </div>
      </header>
      <p className="slip-title">{p.title}</p>
      {p.image && (
        <a className="slip-shot" href={screenUrl(p.image)} target="_blank" rel="noreferrer" title="打开大图">
          <img src={screenUrl(p.image)} alt="要确认的那一步的电脑截图" />
        </a>
      )}
      <pre className="slip-summary">{p.summary}</pre>
      <div className="slip-actions">
        <button className="btn-primary" disabled={busy} onClick={() => decide('approve')}>
          同意，继续
        </button>
        {p.risk !== 'L3' && (
          <button className="btn-quiet" disabled={busy} onClick={() => decide('approve', 'session')} title="这个任务里，同一个工具对同一台电脑或系统的操作都直接执行">
            同意，本任务不再问
          </button>
        )}
        <button className="btn-quiet" disabled={busy} onClick={() => decide('reject')}>
          不同意
        </button>
      </div>
      {err && <p className="err">{err}</p>}
    </section>
  );
}

// 让用户预览并勾选数据（例如要录入 ERP 的行）
function PickSlip({ p }: { p: Extract<Part, { kind: 'pick' }> }) {
  const [sel, setSel] = useState<Set<number>>(() => new Set(p.preselect === 'all' && p.multiple ? p.rows.map((_, i) => i) : []));
  const [q, setQ] = useState('');
  const [note, setNote] = useState('');
  const [showNote, setShowNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [limit, setLimit] = useState(300);
  if (p.state !== 'pending')
    return (
      <div className={`slip-done ${p.state === 'cancelled' ? 'reject' : 'approve'}`}>
        <Icon name={p.state === 'cancelled' ? 'x' : 'check'} size={14} />
        {p.state === 'cancelled' ? `已取消：${p.title}` : `已选择 ${p.chosen.length} 行：${p.title}`}
      </div>
    );
  const kw = q.trim().toLowerCase();
  const visible = p.rows.map((r, i) => i).filter((i) => !kw || p.rows[i].some((c) => c.toLowerCase().includes(kw)));
  const allOn = visible.length > 0 && visible.every((i) => sel.has(i));
  const toggle = (i: number) =>
    setSel((old) => {
      if (!p.multiple) return new Set([i]);
      const n = new Set(old);
      n.has(i) ? n.delete(i) : n.add(i);
      return n;
    });
  const toggleAll = () =>
    setSel((old) => {
      const n = new Set(old);
      visible.forEach((i) => (allOn ? n.delete(i) : n.add(i)));
      return n;
    });
  const send = async (cancelled = false) => {
    setBusy(true);
    setErr('');
    try {
      await api.answer(p.id, cancelled ? { cancelled: true } : { rows: [...sel].sort((a, b) => a - b), note: note.trim() || undefined });
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <section className="slip pick" aria-label={p.title}>
      <header>
        <span className="slip-mark" aria-hidden="true">
          <Icon name="file" size={16} />
        </span>
        <div>
          <strong>{p.title}</strong>
          <small>
            {p.source ? `${p.source} · ` : ''}共 {p.total} 行{p.total > p.rows.length ? `，这里列出前 ${p.rows.length} 行` : ''}
          </small>
        </div>
      </header>
      {p.note && <p className="pick-note">{p.note}</p>}
      <div className="pick-tools">
        <input className="pick-search" placeholder="搜索，只显示包含这些字的行" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索数据" />
        <span className="pick-count" aria-live="polite">
          已选 <b>{sel.size}</b> 行
        </span>
      </div>
      <div className="pick-table" role="region" aria-label="数据预览" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th className="pick-chk">
                {p.multiple && <input type="checkbox" checked={allOn} onChange={toggleAll} aria-label={kw ? '选中搜索到的全部行' : '全选'} />}
              </th>
              <th className="pick-no">行</th>
              {p.columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.slice(0, limit).map((i) => (
              <tr key={i} className={sel.has(i) ? 'on' : ''} onClick={() => toggle(i)}>
                <td className="pick-chk">
                  <input type={p.multiple ? 'checkbox' : 'radio'} name={`pick-${p.id}`} checked={sel.has(i)} onChange={() => toggle(i)} onClick={(e) => e.stopPropagation()} aria-label={`第 ${i + 1} 行`} />
                </td>
                <td className="pick-no">{i + 1}</td>
                {p.columns.map((_, k) => (
                  <td key={k} title={p.rows[i][k]}>
                    {p.rows[i][k]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!visible.length && <p className="pick-empty">没有包含「{q}」的行</p>}
        {visible.length > limit && (
          <button className="btn-quiet sm pick-more" onClick={() => setLimit((l) => l + 500)}>
            再显示 {Math.min(500, visible.length - limit)} 行（还有 {visible.length - limit} 行）
          </button>
        )}
      </div>
      {showNote ? (
        <textarea className="pick-notebox" rows={2} placeholder="例如：金额统一保留两位小数；客户名称用简称" value={note} onChange={(e) => setNote(e.target.value)} autoFocus />
      ) : (
        <button className="pick-addnote" onClick={() => setShowNote(true)}>
          + 补充要求
        </button>
      )}
      <div className="slip-actions">
        <button className="btn-primary" disabled={busy || !sel.size} onClick={() => send()}>
          {sel.size ? `用选中的 ${sel.size} 行继续` : '先勾选要处理的行'}
        </button>
        <button className="btn-quiet" disabled={busy} onClick={() => send(true)}>
          取消
        </button>
      </div>
      {err && <p className="err">{err}</p>}
    </section>
  );
}

function FileChip({ id, name, size, onPreview }: { id: string; name: string; size: number; onPreview: (id: string, name: string) => void }) {
  const ext = (name.split('.').pop() ?? '').slice(0, 4).toUpperCase();
  return (
    <div className="filechip">
      <span className="filechip-ext" data-ext={ext}>
        {ext || '文件'}
      </span>
      <span className="filechip-name">
        <strong>{name}</strong>
        <small>{formatSize(size)} · 已交付</small>
      </span>
      <button className="btn-quiet sm" onClick={() => onPreview(id, name)}>
        预览
      </button>
      <a className="btn-primary sm" href={downloadUrl(id)}>
        <Icon name="download" size={15} />
        下载
      </a>
    </div>
  );
}

function AgentTurn({ parts, streaming, onPreview }: { parts: Part[]; streaming?: string; onPreview: (id: string, name: string) => void }) {
  const groups: (Part | StepPart[])[] = [];
  for (const p of parts) {
    const last = groups.at(-1);
    if (p.kind === 'step') Array.isArray(last) ? last.push(p) : groups.push([p]);
    else groups.push(p);
  }
  return (
    <div className="turn agent">
      {groups.map((g, i) =>
        Array.isArray(g) ? (
          <ol key={i} className="log">
            {g.map((s) => (
              <StepLine key={s.id} s={s} />
            ))}
          </ol>
        ) : g.kind === 'text' ? (
          g.text.startsWith('出错了：') ? (
            <div key={i} className="say error" role="alert">
              <Icon name="x" size={15} />
              <Markdown text={g.text.replace(/^出错了：/, '')} />
            </div>
          ) : (
            <div key={i} className="say">
              <Markdown text={g.text} />
            </div>
          )
        ) : g.kind === 'approval' ? (
          <ApprovalSlip key={g.id} p={g} />
        ) : g.kind === 'pick' ? (
          <PickSlip key={g.id} p={g} />
        ) : g.kind === 'file' ? (
          <FileChip key={g.id} {...g} onPreview={onPreview} />
        ) : g.kind === 'memory' ? (
          <div key={i} className="memchip">
            <Icon name="brain" size={14} />
            已记住：{g.summary}
            <a href="#/memory">查看</a>
          </div>
        ) : null,
      )}
      {streaming && (
        <div className="say streaming">
          <Markdown text={streaming} />
        </div>
      )}
    </div>
  );
}

// ---------- 右侧任务面板 ----------
function TaskPanel({ sessionId, view, files, onPreview, onClose }: { sessionId: string; view: View; files: DeliveredFile[]; onPreview: (id: string, name: string) => void; onClose: () => void }) {
  const done = view.plan.filter((p) => p.status === 'done').length;
  return (
    <aside className="panel" aria-label="任务详情">
      <button className="panel-close icon-btn" onClick={onClose} aria-label="关闭任务详情">
        <Icon name="x" size={16} />
      </button>
      <section>
        <h2>
          进度
          {view.plan.length > 0 && (
            <span className="panel-count">
              {done}/{view.plan.length}
            </span>
          )}
        </h2>
        {view.plan.length === 0 ? (
          <p className="muted">多步骤的任务会在这里列出清单，回来一眼就知道做到哪了。</p>
        ) : (
          <>
            <div className="progress" aria-hidden="true">
              <span style={{ width: `${(done / view.plan.length) * 100}%` }} />
            </div>
            <ul className="plan">
              {view.plan.map((p, i) => (
                <li key={i} className={p.status}>
                  <span className="plan-mark" aria-hidden="true">
                    {p.status === 'done' && <Icon name="check" size={11} />}
                  </span>
                  {p.text}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section>
        <h2>交付的文件</h2>
        {files.length === 0 ? (
          <p className="muted">做好的文件会放在这里。</p>
        ) : (
          <ul className="files">
            {files.map((f) => (
              <li key={f.id}>
                <Icon name="file" size={15} />
                <button className="link" onClick={() => onPreview(f.id, f.name)}>
                  {f.name}
                </button>
                <a href={downloadUrl(f.id)} aria-label={`下载 ${f.name}`} className="icon-btn sm">
                  <Icon name="download" size={15} />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="panel-note">
        <Icon name="cloud" size={15} />
        关掉这个页面，任务也会接着做。回来或换手机打开，都能看到进度。
      </p>
    </aside>
  );
}

const STATE_LABEL = { running: '开着', hibernated: '休眠中，用到时自动唤醒', absent: '还没用过' } as const;

function ComputerBox({ sessionId, busy }: { sessionId: string; busy: boolean }) {
  const [info, setInfo] = useState<SessionSandbox | null>(null);
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState(false);
  const load = useCallback(() => api.sessionSandbox(sessionId).then(setInfo).catch(() => {}), [sessionId]);
  useEffect(() => {
    load();
  }, [load, busy]);
  if (!info) return null;
  const pct = Math.min(100, Math.round((info.usage_bytes / info.quota_bytes) * 100));
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setMsg('');
    try {
      await fn();
      setMsg(done);
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <section>
      <h2>云端电脑</h2>
      <p className="muted">{STATE_LABEL[info.state as keyof typeof STATE_LABEL] ?? info.state}</p>
      <div className="meter" role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="空间占用">
        <span style={{ width: `${Math.max(pct, 1)}%` }} className={pct > 90 ? 'hot' : ''} />
      </div>
      <p className="muted meter-text">
        已用 {fmtBytes(info.usage_bytes)} / {fmtBytes(info.quota_bytes)}
      </p>
      {info.snapshots && (
        <div className="snap">
          <button className="btn-quiet sm" disabled={busy} onClick={() => act(() => api.snapshot(sessionId), '已保存快照')}>
            保存快照
          </button>
          {info.snapshots.length > 0 && (
            <button className="link" onClick={() => setOpen(!open)}>
              {open ? '收起' : `恢复到之前（${info.snapshots.length}）`}
            </button>
          )}
          {open && (
            <ul className="snap-list">
              {info.snapshots.map((s) => (
                <li key={s.name}>
                  <span>{new Date(s.created_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                  <button className="link" disabled={busy} onClick={() => confirm('把工作区恢复到这个时间点？当前状态会先自动保存一份。') && act(() => api.restore(sessionId, s.name), '已恢复')}>
                    恢复
                  </button>
                </li>
              ))}
            </ul>
          )}
          {msg && <p className="muted small">{msg}</p>}
        </div>
      )}
    </section>
  );
}

function Preview({ file, onClose }: { file: { id: string; name: string }; onClose: () => void }) {
  const [state, setState] = useState<{ previewable: boolean; content?: string } | null>(null);
  useEffect(() => {
    api.preview(file.id).then(setState).catch(() => setState({ previewable: false }));
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [file.id, onClose]);
  const md = /\.md$/i.test(file.name);
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label={`预览 ${file.name}`} onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <header>
          <Icon name="file" size={16} />
          <strong>{file.name}</strong>
          <a className="btn-primary sm" href={downloadUrl(file.id)}>
            <Icon name="download" size={15} />
            下载
          </a>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={16} />
          </button>
        </header>
        <div className="modal-body">
          {!state ? (
            <p className="muted">正在打开…</p>
          ) : state.previewable ? (
            md ? (
              <Markdown text={state.content ?? ''} />
            ) : (
              <pre>{state.content}</pre>
            )
          ) : (
            <div className="empty-state compact">
              <Icon name="file" size={24} />
              <p>这种文件不能在网页里预览，请下载后打开。</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- 会话页 ----------
export function ChatPage({ sessionId, sessions, onChanged }: { sessionId?: string; sessions: SessionSummary[]; onChanged: () => void }) {
  if (!sessionId) return <Welcome sessions={sessions} onChanged={onChanged} />;
  return <Session id={sessionId} onChanged={onChanged} />;
}

function Session({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [view, setView] = useState<View>(emptyView);
  const [meta, setMeta] = useState<SessionSummary | null>(null);
  const [missing, setMissing] = useState(false);
  const [files, setFiles] = useState<DeliveredFile[]>([]);
  const [online, setOnline] = useState(true);
  const [panel, setPanel] = useState(() => window.innerWidth > 1180);
  const [preview, setPreview] = useState<{ id: string; name: string } | null>(null);
  const [dropping, setDropping] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const { user } = useMe();

  useEffect(() => {
    const loadMeta = () =>
      api
        .session(id)
        .then(setMeta)
        .catch(() => setMissing(true));
    loadMeta();
    api.files(id).then(setFiles).catch(() => {});
    let runId = '';
    return subscribe(id, 0, {
      onEvent: (e) => {
        setView((v) => apply(v, e));
        if (e.type === 'file.delivered') api.files(id).then(setFiles);
        if (e.type === 'message.user') loadMeta();
      },
      onLive: (d) => {
        if (d.type === 'message.delta.reset') {
          runId = d.run_id;
          setView((v) => ({ ...v, streaming: '' }));
        } else if (d.type === 'message.delta' && (!runId || d.run_id === runId)) setView((v) => ({ ...v, streaming: v.streaming + (d.text ?? '') }));
      },
      onConnection: setOnline,
    });
  }, [id]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [view]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  const busy = isBusy(view.status);
  const send = async (text: string, fs: File[]) => {
    stick.current = true;
    await sendWithFiles(id, text, fs);
    onChanged();
  };
  const dropUpload = async (e: DragEvent) => {
    e.preventDefault();
    setDropping(false);
    for (const f of [...e.dataTransfer.files]) await api.upload(id, f).catch((x) => alert((x as Error).message));
  };
  const lastAgentIdx = view.items.map((it) => it.kind).lastIndexOf('agent');
  const lastIsUser = view.items.at(-1)?.kind === 'user' || view.items.at(-1)?.kind === 'upload';
  const st = STATUS[view.status] ?? STATUS.idle;
  const othersTask = meta && meta.user_id && meta.user_id !== user.id;

  if (missing)
    return (
      <div className="page">
        <div className="empty-state">
          <Icon name="file" size={28} />
          <h2>找不到这个任务</h2>
          <p>它可能已经被删除，或者不属于你。</p>
          <button className="btn-primary" onClick={() => go('/')}>
            回到首页
          </button>
        </div>
      </div>
    );

  return (
    <div className={`session ${panel ? 'with-panel' : ''}`}>
      <div
        className={`session-main ${dropping ? 'dropping' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDropping(true);
          }
        }}
        onDragLeave={(e) => e.currentTarget === e.target && setDropping(false)}
        onDrop={dropUpload}
      >
        <header className="session-head">
          <div className="session-title">
            <h1 title={meta?.title}>{meta?.title ?? ' '}</h1>
            <div className="session-meta">
              {st.label && <span className={`pill ${st.tone}`}>{st.label}</span>}
              {othersTask && <span className="pill idle">{meta?.owner_name} 的任务</span>}
              {!online && <span className="offline">正在重新连接…</span>}
            </div>
          </div>
          {(busy || view.status === 'waiting_approval') && (
            <button className="btn-quiet sm" onClick={() => api.cancel(id)}>
              <Icon name="stop" size={13} />
              停止
            </button>
          )}
          <button className="icon-btn" onClick={() => setPanel((v) => !v)} aria-label={panel ? '收起任务详情' : '展开任务详情'} aria-pressed={panel}>
            <Icon name="panel" />
          </button>
        </header>

        <div className="scroll" ref={scroller} onScroll={onScroll}>
          <div className="thread">
            {view.items.map((it, i) =>
              it.kind === 'user' ? (
                <div key={it.seq} className="turn user">
                  <div className="order">
                    <div className="order-head">
                      <span>{it.source ? `来自${it.source}` : '你交代'}</span>
                      <time>{hhmm(it.at)}</time>
                    </div>
                    <p className="order-text">{it.text}</p>
                    {it.files.length > 0 && (
                      <ul className="order-files">
                        {it.files.map((f) => (
                          <li key={f.path}>
                            <Icon name="clip" size={13} />
                            {f.name}
                            <small>{formatSize(f.size)}</small>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : it.kind === 'upload' ? (
                <div key={it.seq} className="turn user">
                  <div className="order upload-only">
                    <Icon name="clip" size={13} />
                    已上传 {it.name} <small>{formatSize(it.size)}</small>
                  </div>
                </div>
              ) : (
                <AgentTurn key={it.seq} parts={it.parts} streaming={i === lastAgentIdx && !lastIsUser ? view.streaming : undefined} onPreview={(fid, name) => setPreview({ id: fid, name })} />
              ),
            )}
            {lastIsUser && busy && (
              <div className="turn agent">
                {view.streaming ? (
                  <div className="say streaming">
                    <Markdown text={view.streaming} />
                  </div>
                ) : (
                  <Thinking status={view.status} />
                )}
              </div>
            )}
            {!lastIsUser && busy && !view.streaming && <Thinking status={view.status} />}
          </div>
        </div>

        <div className="dock">
          {busy && <p className="away">可以放心离开，做完了会在这里等你。</p>}
          <Composer onSend={send} busy={busy} />
        </div>
        {dropping && (
          <div className="drop-hint" aria-hidden="true">
            <Icon name="clip" size={22} />
            松开就把文件放进这个任务
          </div>
        )}
      </div>
      {panel && <TaskPanel sessionId={id} view={view} files={files} onPreview={(fid, name) => setPreview({ id: fid, name })} onClose={() => setPanel(false)} />}
      {preview && <Preview file={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

function Thinking({ status }: { status: View['status'] }) {
  return (
    <div className="thinking" role="status">
      <span className="pulse" aria-hidden="true" />
      {status === 'queued' ? '准备开始…' : '正在处理…'}
    </div>
  );
}

void ComputerBox; // 工作区空间/快照：技术细节，普通用户看不懂，先不在任务页显示
