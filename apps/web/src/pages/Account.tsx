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
  const [notifying, setNotifying] = useState(notifyOn());

  const saveName = async () => {
    try {
      setUser(await api.updateAccount({ display_name: name }));
      setMsg({ ok: true, text: '已保存' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const savePw = async () => {
    if (pw !== pw2) return setPmsg({ ok: false, text: '两次输入的新密码不一样' });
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
        <h2>称呼</h2>
        <p className="muted">AI 会用这个名字称呼你，任务列表里也显示它。</p>
        <div className="inline-form">
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="称呼" />
          <button className="btn-quiet" onClick={saveName} disabled={!name.trim() || name === user.display_name}>
            保存
          </button>
          {msg && <span className={msg.ok ? 'good' : 'bad'}>{msg.text}</span>}
        </div>
      </section>

      <section className="block">
        <h2>修改密码</h2>
        <div className="form-grid">
          <label className="field">
            <span>当前密码</span>
            <input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" />
          </label>
          <span />
          <label className="field">
            <span>新密码</span>
            <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" placeholder="至少 8 位，字母和数字混合" />
          </label>
          <label className="field">
            <span>再输一次</span>
            <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" />
          </label>
        </div>
        <div className="save-row">
          <button className="btn-quiet" onClick={savePw} disabled={!cur || pw.length < 8 || !pw2}>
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
