import { useState } from 'react';
import { api } from '../lib/api.ts';
import { notifyOn, setNotify, useMe } from '../lib/me.ts';

export function AccountPage() {
  const { user, setUser } = useMe();
  const [name, setName] = useState(user.display_name);
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pmsg, setPmsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [perrs, setPerrs] = useState<Record<string, string>>({});
  const [nameErr, setNameErr] = useState('');
  const [notifying, setNotifying] = useState(notifyOn());

  const saveName = async () => {
    if (!name.trim()) {
      setNameErr('称呼不能为空');
      return;
    }
    setNameErr('');
    try {
      setUser(await api.updateAccount({ display_name: name }));
      setMsg({ ok: true, text: '已保存' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const savePw = async () => {
    const next: Record<string, string> = {};
    if (!cur) next.cur = '当前密码不能为空';
    if (!pw) next.pw = '新密码不能为空';
    else if (pw.length < 8 || /^\d+$/.test(pw) || /^[a-z]+$/i.test(pw)) next.pw = '至少 8 位，不能只有数字或只有字母';
    if (!pw2) next.pw2 = '请再输入一次新密码';
    else if (pw && pw !== pw2) next.pw2 = '两次输入的新密码不一样';
    if (Object.keys(next).length) {
      setPerrs(next);
      return;
    }
    setPerrs({});
    try {
      setUser(await api.updateAccount({ current_password: cur, new_password: pw }));
      setCur('');
      setPw('');
      setPw2('');
      setPmsg({ ok: true, text: '密码已修改。其他设备上的登录已经失效，需要重新登录。' });
    } catch (e) {
      setPmsg({ ok: false, text: (e as Error).message });
    }
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>我的账号</h1>
          <p className="lede">
            {user.username} · {user.role === 'admin' ? '管理员' : '成员'}
          </p>
        </div>
      </header>

      <section className="block">
        <h2>
          称呼<span className="req" aria-hidden="true">*</span>
        </h2>
        <p className="muted">AI 会用这个名字称呼你，任务列表里也显示它。</p>
        <div className="inline-form">
          <input className={nameErr ? 'invalid' : ''} value={name} onChange={(e) => (setName(e.target.value), setNameErr(''))} aria-label="称呼" required />
          <button className="btn-quiet" onClick={saveName} disabled={name === user.display_name}>
            保存
          </button>
          {msg && <span className={msg.ok ? 'good' : 'bad'}>{msg.text}</span>}
        </div>
        {nameErr && <small className="field-err" role="alert">{nameErr}</small>}
      </section>

      <section className="block">
        <h2>修改密码</h2>
        <div className="form-grid">
          <label className="field">
            <span>
              当前密码<span className="req" aria-hidden="true">*</span>
            </span>
            <input className={perrs.cur ? 'invalid' : ''} type="password" value={cur} onChange={(e) => (setCur(e.target.value), setPerrs((o) => ({ ...o, cur: '' })))} autoComplete="current-password" required />
            {perrs.cur && <small className="field-err" role="alert">{perrs.cur}</small>}
          </label>
          <span />
          <label className="field">
            <span>
              新密码<span className="req" aria-hidden="true">*</span>
            </span>
            <input className={perrs.pw ? 'invalid' : ''} type="password" value={pw} onChange={(e) => (setPw(e.target.value), setPerrs((o) => ({ ...o, pw: '' })))} autoComplete="new-password" placeholder="至少 8 位，字母和数字混合" required />
            {perrs.pw && <small className="field-err" role="alert">{perrs.pw}</small>}
          </label>
          <label className="field">
            <span>
              再输一次<span className="req" aria-hidden="true">*</span>
            </span>
            <input className={perrs.pw2 ? 'invalid' : ''} type="password" value={pw2} onChange={(e) => (setPw2(e.target.value), setPerrs((o) => ({ ...o, pw2: '' })))} autoComplete="new-password" required />
            {perrs.pw2 && <small className="field-err" role="alert">{perrs.pw2}</small>}
          </label>
        </div>
        <div className="save-row">
          <button className="btn-quiet" onClick={savePw}>
            修改密码
          </button>
          {pmsg && <span className={pmsg.ok ? 'good' : 'bad'}>{pmsg.text}</span>}
        </div>
      </section>

      {'Notification' in window && (
        <section className="block">
          <h2>桌面通知</h2>
          <p className="muted">页面在后台时，任务需要你确认、做完或出错，会在电脑右下角弹出提醒。</p>
          <button className={`switch ${notifying ? 'on' : ''}`} aria-pressed={notifying} onClick={async () => setNotifying(await setNotify(!notifying))}>
            <span className="switch-knob" aria-hidden="true" />
            {notifying ? '已开启' : '已关闭'}
          </button>
          {'Notification' in window && Notification.permission === 'denied' && <p className="bad small">浏览器已经禁止了这个网站的通知，需要在浏览器地址栏左边的网站设置里允许。</p>}
        </section>
      )}
    </div>
  );
}
