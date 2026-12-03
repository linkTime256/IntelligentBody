import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '../../../packages/contracts/src/index.ts';
import { api, type UserView } from './lib/api.ts';
import { MeContext, notify, notifyOn, setNotify, useMe } from './lib/me.ts';
import { Icon } from './components/Icon.tsx';
import { ChatPage } from './pages/Chat.tsx';
import { MemoryPage } from './pages/Memory.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { ConnectPage } from './pages/Connect.tsx';
import { SchedulesPage } from './pages/Schedules.tsx';
import { AuthPage } from './pages/Login.tsx';
import { UsersPage } from './pages/Users.tsx';
import { AuditPage } from './pages/Audit.tsx';
import { AccountPage } from './pages/Account.tsx';
import { SetupPage } from './pages/Setup.tsx';
import { UsagePage } from './pages/Usage.tsx';
import { KnowledgePage } from './pages/Knowledge.tsx';
import { GuidePage } from './pages/Guide.tsx';

type Page = 'chat' | 'memory' | 'settings' | 'connect' | 'schedules' | 'users' | 'audit' | 'account' | 'setup' | 'usage' | 'knowledge' | 'guide';
type Route = { page: Page; id?: string };

function parseHash(): Route {
  const h = location.hash.replace(/^#\/?/, '');
  if (h.startsWith('s/')) return { page: 'chat', id: h.slice(2) };
  const p = h.split('?')[0] as Page;
  if (['memory', 'settings', 'connect', 'schedules', 'users', 'audit', 'account', 'setup', 'usage', 'knowledge', 'guide'].includes(p)) return { page: p };
  return { page: 'chat' };
}

export const go = (hash: string) => {
  location.hash = hash;
};

export const STATUS: Record<string, { label: string; tone: string }> = {
  queued: { label: '排队中', tone: 'busy' },
  running: { label: '进行中', tone: 'busy' },
  waiting_approval: { label: '等你处理', tone: 'wait' },
  completed: { label: '已完成', tone: 'done' },
  failed: { label: '出错', tone: 'fail' },
  cancelled: { label: '已停止', tone: 'idle' },
  idle: { label: '', tone: 'idle' },
};

export function App() {
  const [state, setState] = useState<{ phase: 'checking' | 'setup' | 'login' | 'ok'; user?: UserView }>({ phase: 'checking' });
  const check = useCallback(() => {
    api
      .authStatus()
      .then((a) => setState(a.setup ? { phase: 'setup' } : a.user ? { phase: 'ok', user: a.user } : { phase: 'login' }))
      .catch(() => setState({ phase: 'login' }));
  }, []);
  useEffect(() => {
    check();
    window.addEventListener('zq:login', check);
    return () => window.removeEventListener('zq:login', check);
  }, [check]);
  if (state.phase === 'checking') return <div className="boot" aria-busy="true" />;
  if (state.phase !== 'ok') return <AuthPage mode={state.phase} onDone={(u) => setState({ phase: 'ok', user: u })} />;
  return (
    <MeContext.Provider value={{ user: state.user!, setUser: (u) => setState({ phase: 'ok', user: u }) }}>
      <Shell />
    </MeContext.Provider>
  );
}

function Shell() {
  const { user } = useMe();
  const admin = user.role === 'admin';
  const [route, setRoute] = useState<Route>(parseHash);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [navOpen, setNavOpen] = useState(false);
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const prev = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const on = () => {
      setRoute(parseHash());
      setNavOpen(false);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // 状态变化时发桌面通知（页面在后台时）
  const track = useCallback((list: SessionSummary[]) => {
    for (const s of list) {
      const before = prev.current.get(s.id);
      if (before && before !== s.status) {
        if (s.status === 'waiting_approval') notify('需要你处理', s.title, `#/s/${s.id}`);
        if (s.status === 'completed' && (before === 'running' || before === 'queued')) notify('任务完成', s.title, `#/s/${s.id}`);
        if (s.status === 'failed') notify('任务出错了', s.title, `#/s/${s.id}`);
      }
      prev.current.set(s.id, s.status);
    }
  }, []);

  const refresh = useCallback(
    () =>
      api
        .sessions({ all, q })
        .then((l) => {
          track(l);
          setSessions(l);
        })
        .catch(() => {}),
    [all, q, track],
  );
  useEffect(() => {
    const t = setTimeout(refresh, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [refresh, q]);
  useEffect(() => {
    const es = new EventSource(`/api/stream/sessions?${all ? 'all=1&' : ''}${q ? `q=${encodeURIComponent(q)}` : ''}`);
    es.addEventListener('sessions', (m) => {
      const l = JSON.parse((m as MessageEvent).data);
      track(l);
      setSessions(l);
    });
    return () => es.close();
  }, [all, q, track]);

  const waiting = sessions.filter((s) => s.status === 'waiting_approval').length;
  useEffect(() => {
    document.title = waiting ? `（${waiting}）等你确认 · 智能躯体` : '智能躯体';
  }, [waiting]);

  const activeId = route.page === 'chat' ? route.id : undefined;
  const [needSetup, setNeedSetup] = useState(false);
  const [pcs, setPcs] = useState<{ name: string; online: boolean }[] | null>(null);
  useEffect(() => {
    if (!admin) return;
    const load = () => api.nodes().then((ns) => setPcs(Array.isArray(ns) ? ns.map((n) => ({ name: n.name, online: n.online })) : [])).catch(() => {});
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [admin]);
  useEffect(() => {
    if (!admin) return;
    // 还没配好（没选 AI 或没连电脑）：显示「开始使用」；第一次打开时直接带过去
    Promise.all([api.settings(), api.nodes().catch(() => [])]).then(([s, ns]) => {
      const need = s.model_provider === 'demo' || !ns.some((n) => n.online);
      setNeedSetup(need);
      if (need && !localStorage.getItem('zq-setup-shown') && (location.hash === '' || location.hash === '#/')) {
        localStorage.setItem('zq-setup-shown', '1');
        go('#/setup');
      }
    }).catch(() => {});
  }, [admin, route.page]);

  const nav = (page: Page, label: string, icon: string) => (
    <a href={`#/${page}`} className={route.page === page ? 'on' : ''} aria-current={route.page === page ? 'page' : undefined}>
      <Icon name={icon} size={18} />
      <span>{label}</span>
    </a>
  );

  return (
    <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
      <aside className="rail" aria-label="导航">
        <div className="brand">
          <BrandMark />
          <span className="brand-name">智能躯体</span>
        </div>

        <button className="btn-new" onClick={() => go('/')}>
          <Icon name="plus" size={18} />
          交代新任务
        </button>

        <nav className="rail-nav">
          {admin && needSetup && nav('setup', '开始使用', 'play')}
          {admin && nav('connect', '连接', 'plug')}
          {nav('schedules', '定时', 'clock')}
          {nav('memory', '记忆', 'brain')}
          {nav('knowledge', '知识库', 'file')}
          {nav('usage', '用量', 'chart')}
          {nav('guide', '使用说明', 'book')}
          {admin && nav('settings', '设置', 'gear')}
        </nav>

        {pcs && (() => {
          const on = pcs.filter((p) => p.online);
          return on.length > 0 ? (
            <a className="rail-pc on" href="#/connect?tab=nodes" title="点开可以管理电脑">
              <span className="dot" />
              <span>{on.length === 1 ? `电脑已连上：${on[0].name}` : `${on.length} 台电脑已连上`}</span>
            </a>
          ) : (
            <a className="rail-pc off" href={needSetup ? '#/setup' : '#/connect?tab=nodes'}>
              <span className="dot" />
              <span>电脑没连上，AI 现在不能操作电脑。点这里连接</span>
            </a>
          );
        })()}

        <div className="rail-tasks">
          <div className="rail-heading">
            <span>{all ? '所有人的任务' : '我的任务'}</span>
            {admin && (
              <button className="rail-switch" onClick={() => setAll((v) => !v)} aria-pressed={all}>
                {all ? '只看我的' : '看全部'}
              </button>
            )}
          </div>
          <label className="rail-search">
            <Icon name="search" size={15} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索任务" aria-label="搜索任务" />
            {q && (
              <button onClick={() => setQ('')} aria-label="清除搜索">
                <Icon name="x" size={13} />
              </button>
            )}
          </label>
          <div className="rail-list">
            {sessions.length === 0 && <p className="rail-empty">{q ? '没有找到相关的任务。' : '还没有任务。交代的事会出现在这里，关掉页面也会继续做。'}</p>}
            {sessions.map((s) => (
              <TaskItem key={s.id} s={s} active={s.id === activeId} showOwner={all} onChanged={refresh} />
            ))}
          </div>
        </div>

        <AccountMenu active={['users', 'audit', 'account'].includes(route.page)} />
      </aside>

      <button className="nav-toggle" aria-label="打开导航" onClick={() => setNavOpen((v) => !v)}>
        <Icon name="menu" />
        {waiting > 0 && <span className="nav-badge">{waiting}</span>}
      </button>
      {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}

      <main className="stage">
        {route.page === 'chat' && <ChatPage key={route.id ?? 'new'} sessionId={route.id} sessions={sessions} onChanged={refresh} />}
        {route.page === 'memory' && <MemoryPage />}
        {route.page === 'settings' && (admin ? <SettingsPage /> : <NoAccess />)}
        {route.page === 'connect' && (admin ? <ConnectPage /> : <NoAccess />)}
        {route.page === 'schedules' && <SchedulesPage />}
        {route.page === 'users' && (admin ? <UsersPage /> : <NoAccess />)}
        {route.page === 'audit' && (admin ? <AuditPage /> : <NoAccess />)}
        {route.page === 'account' && <AccountPage />}
        {route.page === 'usage' && <UsagePage />}
        {route.page === 'knowledge' && <KnowledgePage />}
        {route.page === 'guide' && <GuidePage />}
        {route.page === 'setup' && (admin ? <SetupPage /> : <NoAccess />)}
      </main>
    </div>
  );
}

function NoAccess() {
  return (
    <div className="page">
      <div className="empty-state">
        <Icon name="lock" size={28} />
        <h2>这个页面只有管理员能打开</h2>
        <p>需要的话，请联系管理员调整你的权限。</p>
      </div>
    </div>
  );
}

export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="9" fill="var(--brand-fill, #2dd4bf)" />
      <circle cx="16" cy="12.2" r="4.3" fill="none" stroke="var(--brand-ink, #0b2f2b)" strokeWidth="2.4" />
      <path d="M8.8 24.2c1.7-3.7 4.1-5.3 7.2-5.3s5.5 1.6 7.2 5.3" fill="none" stroke="var(--brand-ink, #0b2f2b)" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

// ---------- 侧栏里的一个任务：点击打开；菜单里可以重命名、删除 ----------
function TaskItem({ s, active, showOwner, onChanged }: { s: SessionSummary; active: boolean; showOwner: boolean; onChanged: () => void }) {
  const st = STATUS[s.status] ?? STATUS.idle;
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(s.title);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setMenu(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);
  const save = async () => {
    setEditing(false);
    if (title.trim() && title.trim() !== s.title) {
      await api.renameSession(s.id, title.trim());
      onChanged();
    } else setTitle(s.title);
  };
  const remove = async () => {
    setMenu(false);
    if (!confirm(`删除任务「${s.title}」？\n正在进行的会被停止，删除后在列表里看不到了。`)) return;
    await api.deleteSession(s.id);
    onChanged();
    if (active) go('/');
  };
  if (editing)
    return (
      <div className="task-item editing">
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              setTitle(s.title);
              setEditing(false);
            }
          }}
          aria-label="任务名称"
        />
      </div>
    );
  return (
    <div ref={ref} className={`task-item ${active ? 'on' : ''} ${menu ? 'menu-open' : ''}`}>
      <a href={`#/s/${s.id}`} onDoubleClick={() => setEditing(true)}>
        <span className={`dot ${st.tone}`} aria-hidden="true" />
        <span className="task-text">
          <span className="task-title">{s.title}</span>
          {showOwner && s.owner_name && <span className="task-owner">{s.owner_name}</span>}
        </span>
        {st.label && st.tone !== 'done' && st.tone !== 'idle' && <span className={`task-badge ${st.tone}`}>{st.label}</span>}
      </a>
      <button className="task-more" aria-label="更多操作" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
        <Icon name="more" size={16} />
      </button>
      {menu && (
        <div className="popover" role="menu">
          <button
            role="menuitem"
            onClick={() => {
              setMenu(false);
              setEditing(true);
            }}
          >
            <Icon name="pen" size={14} />
            重命名
          </button>
          <button role="menuitem" className="danger" onClick={remove}>
            <Icon name="trash" size={14} />
            删除
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- 底部账号菜单 ----------
function AccountMenu({ active }: { active: boolean }) {
  const { user } = useMe();
  const [open, setOpen] = useState(false);
  const [notifying, setNotifying] = useState(notifyOn());
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const initial = (user.display_name || user.username).slice(0, 1).toUpperCase();
  return (
    <div className={`account ${active ? 'on' : ''}`} ref={ref}>
      <button className="account-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="avatar" aria-hidden="true">
          {initial}
        </span>
        <span className="account-name">
          <strong>{user.display_name}</strong>
          <small>{user.role === 'admin' ? '管理员' : '成员'}</small>
        </span>
        <Icon name="chevron" size={16} />
      </button>
      {open && (
        <div className="popover up" role="menu">
          <a role="menuitem" href="#/account" onClick={() => setOpen(false)}>
            <Icon name="user" size={15} />
            我的账号
          </a>
          {user.role === 'admin' && (
            <>
              <a role="menuitem" href="#/users" onClick={() => setOpen(false)}>
                <Icon name="users" size={15} />
                成员管理
              </a>
              <a role="menuitem" href="#/audit" onClick={() => setOpen(false)}>
                <Icon name="list" size={15} />
                操作记录
              </a>
            </>
          )}
          {'Notification' in window && (
            <button role="menuitemcheckbox" aria-checked={notifying} onClick={async () => setNotifying(await setNotify(!notifying))}>
              <Icon name="bell" size={15} />
              桌面通知
              <span className={`mini-switch ${notifying ? 'on' : ''}`} aria-hidden="true" />
            </button>
          )}
          <div className="popover-sep" />
          <button
            role="menuitem"
            onClick={async () => {
              await api.logout();
              location.hash = '';
              location.reload();
            }}
          >
            <Icon name="logout" size={15} />
            退出登录
          </button>
        </div>
      )}
    </div>
  );
}
