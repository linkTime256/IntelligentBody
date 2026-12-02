import { useEffect, useState } from 'react';
import { api, type ScheduleView } from '../lib/api.ts';
import { Icon } from '../components/Icon.tsx';
import { go } from '../App.tsx';
import { useMe } from '../lib/me.ts';

type Repeat = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'every' | 'once' | 'cron';
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

type Draft = { id?: string; name: string; prompt: string; repeat: Repeat; time: string; weekdays: number[]; monthday: number; every: number; at: string; cron: string };

const blank = (): Draft => ({ name: '', prompt: '', repeat: 'weekdays', time: '09:00', weekdays: [1], monthday: 1, every: 60, at: '', cron: '0 9 * * 1-5' });

function toCron(d: Draft): string | null {
  const [h, m] = d.time.split(':').map(Number);
  switch (d.repeat) {
    case 'daily':
      return `${m} ${h} * * *`;
    case 'weekdays':
      return `${m} ${h} * * 1-5`;
    case 'weekly':
      return `${m} ${h} * * ${(d.weekdays.length ? d.weekdays : [1]).sort().join(',')}`;
    case 'monthly':
      return `${m} ${h} ${d.monthday} * *`;
    case 'cron':
      return d.cron;
    default:
      return null;
  }
}

function fromSchedule(s: ScheduleView): Draft {
  const d = { ...blank(), id: s.id, name: s.name, prompt: s.prompt };
  if (s.every_minutes) return { ...d, repeat: 'every', every: s.every_minutes };
  if (!s.cron) return { ...d, repeat: 'once', at: s.next_at ? toLocalInput(s.next_at) : '' };
  const [mi, h, dom, mon, dow] = s.cron.split(' ');
  const time = /^\d+$/.test(h) && /^\d+$/.test(mi) ? `${h.padStart(2, '0')}:${mi.padStart(2, '0')}` : '09:00';
  if (mon === '*' && dom === '*' && dow === '*' && time) return { ...d, repeat: 'daily', time };
  if (mon === '*' && dom === '*' && dow === '1-5') return { ...d, repeat: 'weekdays', time };
  if (mon === '*' && dom === '*' && /^[\d,]+$/.test(dow)) return { ...d, repeat: 'weekly', time, weekdays: dow.split(',').map(Number) };
  if (mon === '*' && /^\d+$/.test(dom) && dow === '*') return { ...d, repeat: 'monthly', time, monthday: Number(dom) };
  return { ...d, repeat: 'cron', cron: s.cron };
}

const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

const EXAMPLES = [
  { name: '每日晨报', prompt: '汇总昨天新增的工单和未处理的事项，整理成简短的晨报，发到项目群。', repeat: 'weekdays' as Repeat, time: '09:00' },
  { name: '周报提醒', prompt: '在项目群里提醒大家今天下班前提交本周周报，@所有人。', repeat: 'weekly' as Repeat, time: '15:00', weekdays: [5] },
  { name: '月底对账', prompt: '从采购系统导出本月的订单，核对金额，生成对账表交付给我。', repeat: 'monthly' as Repeat, time: '10:00', monthday: 28 },
];

function Editor({ init, onDone, onCancel }: { init: Draft; onDone: () => void; onCancel: () => void }) {
  const [d, setD] = useState(init);
  const [err, setErr] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const set = (p: Partial<Draft>) => {
    setD({ ...d, ...p });
    setErrs((o) => {
      const next = { ...o };
      for (const k of Object.keys(p)) delete next[k];
      if ('repeat' in p || 'time' in p || 'weekdays' in p || 'at' in p || 'cron' in p) delete next.when;
      return next;
    });
  };
  const save = async () => {
    const next: Record<string, string> = {};
    if (!d.name.trim()) next.name = '名称不能为空';
    if (!d.prompt.trim()) next.prompt = '请填写到时候要做什么';
    if (['daily', 'weekdays', 'weekly', 'monthly'].includes(d.repeat) && !d.time.trim()) next.when = '请选择执行时间';
    if (d.repeat === 'weekly' && d.weekdays.length === 0) next.when = '请至少选择一个星期';
    if (d.repeat === 'once' && !d.at.trim()) next.when = '请选择一次性执行时间';
    if (d.repeat === 'cron' && !d.cron.trim()) next.when = 'cron 表达式不能为空';
    if (Object.keys(next).length) {
      setErrs(next);
      return;
    }
    setErrs({});
    setErr('');
    try {
      await api.saveSchedule({
        id: d.id,
        name: d.name,
        prompt: d.prompt,
        kind: 'task',
        cron: toCron(d),
        every_minutes: d.repeat === 'every' ? d.every : null,
        at: d.repeat === 'once' && d.at ? new Date(d.at).toISOString() : null,
      });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="ifm">
      <div className="ifm-head">
        <strong>{d.id ? '修改定时任务' : '新建定时任务'}</strong>
        <button className="icon-btn" onClick={onCancel} aria-label="关闭">
          <Icon name="x" size={16} />
        </button>
      </div>
      {!d.id && (
        <div className="presets">
          <span className="muted">可以从例子开始：</span>
          {EXAMPLES.map((e) => (
            <button key={e.name} type="button" className="preset" onClick={() => set({ ...e })}>
              {e.name}
            </button>
          ))}
        </div>
      )}
      <div className="form">
        <label>
          <span>
            名称<span className="req" aria-hidden="true">*</span>
          </span>
          <input className={errs.name ? 'invalid' : ''} value={d.name} placeholder="例如：每日晨报" onChange={(e) => set({ name: e.target.value })} required />
          {errs.name && <small className="field-err" role="alert">{errs.name}</small>}
        </label>
        <label>
          <span>
            到时候做什么<span className="req" aria-hidden="true">*</span>
          </span>
          <textarea className={errs.prompt ? 'invalid' : ''} rows={4} value={d.prompt} placeholder="写清楚要做的事、结果发给谁。例如：汇总昨天的工单，整理成晨报发到项目群。" onChange={(e) => set({ prompt: e.target.value })} required />
          {errs.prompt && <small className="field-err" role="alert">{errs.prompt}</small>}
          <small className="muted">执行时你可能不在旁边。要发消息的话，记得在「连接」里把那个群设为"不用每次确认"，否则会等你点同意。</small>
        </label>
        <div className="when">
          <span className="when-label">
            什么时候<span className="req" aria-hidden="true">*</span>
          </span>
          <select value={d.repeat} onChange={(e) => set({ repeat: e.target.value as Repeat })} aria-label="重复方式">
            <option value="weekdays">每个工作日</option>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="monthly">每月</option>
            <option value="every">每隔一段时间</option>
            <option value="once">只执行一次</option>
            <option value="cron">自定义（cron）</option>
          </select>
          {d.repeat === 'weekly' && (
            <span className="weekdays" role="group" aria-label="星期">
              {[1, 2, 3, 4, 5, 6, 0].map((w) => (
                <button key={w} type="button" className={`preset ${d.weekdays.includes(w) ? 'on' : ''}`} onClick={() => set({ weekdays: d.weekdays.includes(w) ? d.weekdays.filter((x) => x !== w) : [...d.weekdays, w] })}>
                  周{WEEK[w]}
                </button>
              ))}
            </span>
          )}
          {d.repeat === 'monthly' && (
            <select value={d.monthday} onChange={(e) => set({ monthday: Number(e.target.value) })} aria-label="日期">
              {Array.from({ length: 28 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n} 号
                </option>
              ))}
            </select>
          )}
          {['daily', 'weekdays', 'weekly', 'monthly'].includes(d.repeat) && <input className={errs.when ? 'invalid' : ''} type="time" value={d.time} onChange={(e) => set({ time: e.target.value })} aria-label="时间" required />}
          {d.repeat === 'every' && (
            <select value={d.every} onChange={(e) => set({ every: Number(e.target.value) })} aria-label="间隔">
              {[15, 30, 60, 120, 240, 480, 1440].map((n) => (
                <option key={n} value={n}>
                  {n < 60 ? `${n} 分钟` : n === 1440 ? '24 小时' : `${n / 60} 小时`}
                </option>
              ))}
            </select>
          )}
          {d.repeat === 'once' && <input className={errs.when ? 'invalid' : ''} type="datetime-local" value={d.at} onChange={(e) => set({ at: e.target.value })} aria-label="执行时间" required />}
          {d.repeat === 'cron' && <input value={d.cron} onChange={(e) => set({ cron: e.target.value })} placeholder="分 时 日 月 周" aria-label="cron" className={`mono${errs.when ? ' invalid' : ''}`} required />}
        </div>
        {errs.when && <small className="field-err" role="alert">{errs.when}</small>}
      </div>
      {err && <p className="err">{err}</p>}
      <div className="save-row">
        <button className="btn-primary" onClick={save}>
          保存
        </button>
        <button className="btn-quiet" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

export function SchedulesPage() {
  const [list, setList] = useState<ScheduleView[]>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [msg, setMsg] = useState('');
  const [all, setAll] = useState(false);
  const admin = useMe().user.role === 'admin';
  const load = () => api.schedules(all).then(setList);
  useEffect(() => {
    load();
  }, [all]);

  const tasks = list.filter((s) => s.kind === 'task');
  const followups = list.filter((s) => s.kind === 'followup');

  const row = (s: ScheduleView) => (
    <li key={s.id} className={`irow ${s.enabled ? '' : 'off'}`}>
      <div className="irow-main">
        <div className="irow-title">
          <strong>{s.name}</strong>
          <span className="tag">{s.when}</span>
          {s.created_by === 'agent' && <span className="tag">AI 创建</span>}
          {all && s.owner_name && <span className="tag">{s.owner_name}</span>}
          {!s.enabled && <span className="tag">已停用</span>}
        </div>
        <small className="muted clamp">{s.prompt}</small>
        <small className="muted">
          {s.enabled ? `下次：${fmt(s.next_at)}` : '不会再执行'} · 已执行 {s.run_count} 次{s.max_runs ? ` / 最多 ${s.max_runs} 次` : ''}
          {s.last_at ? ` · 上次：${fmt(s.last_at)}` : ''}
          {s.session_title && s.kind === 'followup' ? ` · 来自任务「${s.session_title}」` : ''}
        </small>
        {s.last_error && <small className="bad">上次没执行：{s.last_error}</small>}
      </div>
      <div className="irow-actions">
        {s.last_session_id && (
          <button className="btn-quiet sm" onClick={() => go(`/s/${s.last_session_id}`)}>
            看结果
          </button>
        )}
        <button
          className="btn-quiet sm"
          onClick={async () => {
            const r = await api.runSchedule(s.id);
            setMsg(r.error ? `没能执行：${r.error}` : `「${s.name}」已开始执行`);
            load();
          }}
        >
          <Icon name="play" size={13} />
          立即执行
        </button>
        {s.kind === 'task' && (
          <button className="btn-quiet sm" onClick={() => setEditing(fromSchedule(s))}>
            修改
          </button>
        )}
        <button className="link" onClick={async () => (await api.scheduleEnabled(s.id, !s.enabled), load())}>
          {s.enabled ? '停用' : '启用'}
        </button>
        <button className="link" onClick={async () => confirm(`删除「${s.name}」？`) && (await api.deleteSchedule(s.id), load())}>
          删除
        </button>
      </div>
    </li>
  );

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>定时</h1>
          <p className="lede">让它到点自动做事，比如每天早上汇总数据发到群里。也可以在对话里直接说"每周五下午提醒大家交周报"，它会自己建好。</p>
        </div>
        {admin && (
          <button className={`switch ${all ? 'on' : ''}`} onClick={() => setAll((v) => !v)} aria-pressed={all}>
            <span className="switch-knob" aria-hidden="true" />
            看所有人的
          </button>
        )}
        {!editing && (
          <button className="btn-primary" onClick={() => setEditing(blank())}>
            <Icon name="plus" size={16} />
            新建定时任务
          </button>
        )}
      </header>
      {msg && <p className="muted">{msg}</p>}
      {editing && (
        <Editor
          init={editing}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            load();
          }}
        />
      )}
      <h2 className="sub-h">定时任务</h2>
      {tasks.length ? <ul className="irows">{tasks.map(row)}</ul> : <p className="muted empty-line">还没有定时任务。</p>}
      <h2 className="sub-h">自动催办</h2>
      <p className="muted section-intro">在对话里说"每天提醒张磊交报销单，交了就停"，它会建一个催办：到点先检查是否已经完成，没完成就催，完成了自动结束。</p>
      {followups.length ? <ul className="irows">{followups.map(row)}</ul> : <p className="muted empty-line">还没有催办。</p>}
    </div>
  );
}
