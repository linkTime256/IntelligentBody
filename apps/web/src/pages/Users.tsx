import { useEffect, useState } from 'react';
import { api, type UserView } from '../lib/api.ts';
import { useMe } from '../lib/me.ts';
import { Icon } from '../components/Icon.tsx';

type Row = UserView & { session_count: number };

export function UsersPage() {
  const { user: me } = useMe();
  const [list, setList] = useState<Row[]>([]);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState('');
  const load = () => api.users().then(setList);
  useEffect(() => {
    load();
  }, []);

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
    <div className="page">
      <header className="page-head">
        <div>
          <h1>成员管理</h1>
          <p className="lede">给同事开账号。每个人只能看到自己的任务和记忆；管理员还能配置模型、连接业务系统、查看操作记录。</p>
        </div>
        {!adding && (
          <button className="btn-primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} />
            添加成员
          </button>
        )}
      </header>
      {adding && (
        <AddUser
          onDone={(u) => {
            setAdding(false);
            setMsg(`已添加「${u.display_name}」。把用户名和初始密码告诉他，登录后可以在「我的账号」里改密码。`);
            load();
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {msg && <p className="notice">{msg}</p>}
      <div className="table-card">
        <table className="data-table">
          <thead>
            <tr>
              <th>成员</th>
              <th>角色</th>
              <th>任务</th>
              <th>最近登录</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((u) => (
              <tr key={u.id} className={u.disabled ? 'off' : ''}>
                <td>
                  <div className="who">
                    <span className="avatar sm">{(u.display_name || u.username).slice(0, 1).toUpperCase()}</span>
                    <span>
                      <strong>
                        {u.display_name}
                        {u.id === me.id && <span className="tag">我</span>}
                        {u.disabled && <span className="tag">已停用</span>}
                      </strong>
                      <small className="muted">{u.username}</small>
                    </span>
                  </div>
                </td>
                <td>
                  <select
                    value={u.role}
                    disabled={u.id === me.id}
                    aria-label={`${u.display_name} 的角色`}
                    onChange={(e) => act(() => api.updateUser(u.id, { role: e.target.value }), `已把「${u.display_name}」设为${e.target.value === 'admin' ? '管理员' : '成员'}`)}
                  >
                    <option value="member">成员</option>
                    <option value="admin">管理员</option>
                  </select>
                </td>
                <td className="num">{u.session_count}</td>
                <td className="muted">{u.last_login_at ? new Date(u.last_login_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '还没登录过'}</td>
                <td className="row-actions">
                  <button
                    className="link"
                    onClick={() => {
                      const pw = prompt(`给「${u.display_name}」设置新密码（至少 8 位，字母和数字混合）`);
                      if (pw) act(() => api.updateUser(u.id, { password: pw }), `已重置「${u.display_name}」的密码，他之前的登录会失效`);
                    }}
                  >
                    重置密码
                  </button>
                  {u.id !== me.id && (
                    <button className="link" onClick={() => act(() => api.updateUser(u.id, { disabled: !u.disabled }), u.disabled ? `已恢复「${u.display_name}」` : `已停用「${u.display_name}」，他会立即退出`)}>
                      {u.disabled ? '恢复' : '停用'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted hint-line">企业微信 / 钉钉 / 飞书里的人：在「连接 → 通讯录」里把他关联到这里的账号，他在聊天工具里派的任务就会出现在他自己的任务列表里。</p>
    </div>
  );
}

function AddUser({ onDone, onCancel }: { onDone: (u: UserView) => void; onCancel: () => void }) {
  const [v, setV] = useState({ username: '', display_name: '', password: '', role: 'member' });
  const [err, setErr] = useState('');
  const gen = () => {
    const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => c[b % c.length]).join('') + '7';
    setV({ ...v, password: pw });
  };
  const save = async () => {
    setErr('');
    try {
      onDone(await api.createUser(v));
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="sheet">
      <div className="sheet-head">
        <h2>添加成员</h2>
        <button className="icon-btn" onClick={onCancel} aria-label="关闭">
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="form-grid">
        <label className="field">
          <span>姓名</span>
          <input value={v.display_name} onChange={(e) => setV({ ...v, display_name: e.target.value })} placeholder="张磊" autoFocus />
        </label>
        <label className="field">
          <span>用户名（登录用）</span>
          <input value={v.username} onChange={(e) => setV({ ...v, username: e.target.value })} placeholder="zhanglei" autoComplete="off" />
        </label>
        <label className="field">
          <span>初始密码</span>
          <span className="input-row">
            <input value={v.password} onChange={(e) => setV({ ...v, password: e.target.value })} autoComplete="new-password" />
            <button type="button" className="btn-quiet sm" onClick={gen}>
              随机生成
            </button>
          </span>
        </label>
        <label className="field">
          <span>角色</span>
          <select value={v.role} onChange={(e) => setV({ ...v, role: e.target.value })}>
            <option value="member">成员：只能用，看不到别人的任务</option>
            <option value="admin">管理员：还能配置模型、连接和成员</option>
          </select>
        </label>
      </div>
      {err && <p className="form-error">{err}</p>}
      <div className="save-row">
        <button className="btn-primary" onClick={save} disabled={!v.username || !v.password}>
          添加
        </button>
        <button className="btn-quiet" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}
