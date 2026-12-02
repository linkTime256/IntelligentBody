import { useEffect, useState, type FormEvent } from 'react';
import { api, type UserView } from '../lib/api.ts';
import { BrandMark } from '../App.tsx';

// 左侧滚动的"值班日志"：一句话说明它能做什么
const LOG = [
  ['18:02', '收到任务', '整理本周销售周报，发到项目群'],
  ['18:05', '查询', '采购系统 · 本周订单 132 条'],
  ['18:11', '生成', '周报.xlsx · 按区域汇总'],
  ['18:12', '等你确认', '发送到「项目群」并 @ 张磊'],
  ['21:40', '已同意', '你在手机上点了"同意"'],
  ['21:41', '已发送', '项目群 · 3 人已读'],
  ['08:30', '定时', '晨报已生成，等你上班查看'],
];

export function AuthPage({ mode, onDone }: { mode: 'setup' | 'login'; onDone: (u: UserView) => void }) {
  const [shown, setShown] = useState(3);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return setShown(LOG.length);
    const t = setInterval(() => setShown((n) => (n >= LOG.length ? 3 : n + 1)), 1600);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="auth">
      <section className="auth-side" aria-hidden="true">
        <div className="auth-brand">
          <BrandMark size={34} />
          <span>智能躯体</span>
        </div>
        <div className="auth-pitch">
          <h1>你下班，它接着干。</h1>
          <p>说一句话，它在你的电脑上把事做完；要发送、提交这类事时，先等你点头。</p>
        </div>
        <ol className="auth-log">
          {LOG.slice(0, shown).map(([t, k, v], i) => (
            <li key={`${t}-${i}`} className={k === '等你确认' ? 'wait' : ''} style={{ animationDelay: i === shown - 1 ? '0s' : undefined }}>
              <time>{t}</time>
              <span className="auth-log-kind">{k}</span>
              <span className="auth-log-text">{v}</span>
            </li>
          ))}
        </ol>
      </section>
      <section className="auth-main">{mode === 'setup' ? <SetupForm onDone={onDone} /> : <LoginForm onDone={onDone} />}</section>
    </div>
  );
}

function LoginForm({ onDone }: { onDone: (u: UserView) => void }) {
  const [username, setUsername] = useState(() => {
    try {
      return localStorage.getItem('zq-last-user') ?? '';
    } catch {
      return '';
    }
  });
  const [pw, setPw] = useState('');
  const [remember, setRemember] = useState(true);
  const [show, setShow] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const u = await api.login(username, pw, remember);
      try {
        localStorage.setItem('zq-last-user', username);
      } catch {}
      onDone(u);
    } catch (x) {
      setErr((x as Error).message);
      setPw('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="auth-form" onSubmit={submit}>
      <div className="auth-mobile-brand">
        <BrandMark size={30} />
        <span>智能躯体</span>
      </div>
      <h2>登录</h2>
      <p className="muted">用管理员给你的账号登录。</p>
      <label className="field">
        <span>用户名</span>
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus={!username} required />
      </label>
      <div className="field">
        <label htmlFor="login-pw">密码</label>
        <span className="pw-wrap">
          <input id="login-pw" type={show ? 'text' : 'password'} value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" autoFocus={!!username} required />
          <button type="button" className="pw-eye" onClick={() => setShow((v) => !v)} aria-label={show ? '隐藏密码' : '显示密码'}>
            {show ? '隐藏' : '显示'}
          </button>
        </span>
      </div>
      <label className="check-line">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
        30 天内保持登录
      </label>
      {err && (
        <p className="form-error" role="alert">
          {err}
        </p>
      )}
      <button className="btn-primary lg" disabled={busy || !username || !pw}>
        {busy ? '正在登录…' : '登录'}
      </button>
      <p className="auth-foot muted">忘记密码请联系管理员重置。</p>
    </form>
  );
}

function SetupForm({ onDone }: { onDone: (u: UserView) => void }) {
  const [username, setUsername] = useState('admin');
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const strong = pw.length >= 8 && !/^\d+$/.test(pw) && !/^[a-z]+$/i.test(pw);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== pw2) return setErr('两次输入的密码不一样');
    setBusy(true);
    setErr('');
    try {
      onDone(await api.setup({ username, display_name: name || undefined, password: pw }));
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="auth-form" onSubmit={submit}>
      <div className="auth-mobile-brand">
        <BrandMark size={30} />
        <span>智能躯体</span>
      </div>
      <h2>欢迎使用</h2>
      <p className="muted">先创建管理员账号。管理员可以配置模型、连接业务系统、添加同事的账号。</p>
      <label className="field">
        <span>用户名</span>
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
      </label>
      <div className="field">
        <label htmlFor="setup-name">
          怎么称呼你 <small className="muted">（选填）</small>
        </label>
        <input id="setup-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：王经理" />
      </div>
      <div className="field">
        <label htmlFor="setup-pw">密码</label>
        <input id="setup-pw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" aria-describedby="setup-pw-hint" required />
        <small id="setup-pw-hint" className={pw ? (strong ? 'good' : 'bad') : 'muted'}>
          {pw && !strong ? '至少 8 位，不能只有数字或只有字母' : '至少 8 位，字母和数字混合'}
        </small>
      </div>
      <label className="field">
        <span>再输一次密码</span>
        <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" required />
      </label>
      {err && (
        <p className="form-error" role="alert">
          {err}
        </p>
      )}
      <button className="btn-primary lg" disabled={busy || !username || !strong || !pw2}>
        {busy ? '正在创建…' : '创建并进入'}
      </button>
    </form>
  );
}
