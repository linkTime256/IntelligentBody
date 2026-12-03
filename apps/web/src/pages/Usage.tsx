import { useEffect, useState } from 'react';
import { api, type UsageSummary } from '../lib/api.ts';
import { useMe } from '../lib/me.ts';

const fmt = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(2)} 万` : n.toLocaleString('zh-CN'));
const KIND_LABEL: Record<string, string> = { chat: '主对话', vision: '看图', text: '纯文本决策' };

export function UsagePage() {
  const admin = useMe().user.role === 'admin';
  const [days, setDays] = useState(30);
  const [data, setData] = useState<UsageSummary | null>(null);
  const [quota, setQuota] = useState('');
  const [msg, setMsg] = useState('');

  const load = (d = days) =>
    api.usage(d).then((r) => {
      setData(r);
      setQuota(r.quota > 0 ? String(r.quota) : '');
    });
  useEffect(() => {
    load(days);
  }, [days]);

  const saveQuota = async () => {
    setMsg('');
    const n = Number(quota.trim() || '0');
    if (Number.isNaN(n) || n < 0) return setMsg('请输入非负整数（0 或留空表示不限制）');
    await api.setUsageQuota(n);
    setMsg(n > 0 ? `已设置单人月度上限为 ${n.toLocaleString('zh-CN')} Token` : '已取消月度上限');
    load(days);
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>用量与费用</h1>
          <p className="lede">统计各成员与各模型的 Token 消耗及参考费用，管理员可设置单人月度配额防止超支。</p>
        </div>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="统计周期">
          <option value={7}>最近 7 天</option>
          <option value={30}>最近 30 天</option>
          <option value={90}>最近 90 天</option>
        </select>
      </header>

      {data && (
        <>
          <section className="block">
            <h2>总览（近 {data.days} 天）</h2>
            <dl className="sec-grid">
              <dt>总消耗 Token</dt>
              <dd>
                <strong>{fmt(data.totals.tokens)}</strong>
                <small className="muted">（输入 {fmt(data.totals.input)} / 输出 {fmt(data.totals.output)}）</small>
              </dd>
              <dt>模型调用次数</dt>
              <dd>{data.totals.calls.toLocaleString('zh-CN')} 次</dd>
              <dt>参考估算费用</dt>
              <dd>约 ¥{data.totals.cost_cny.toFixed(2)}（按常见公开单价估算）</dd>
              <dt>单人月度配额</dt>
              <dd>{data.quota > 0 ? `${data.quota.toLocaleString('zh-CN')} Token / 月` : '不限制'}</dd>
            </dl>
            {admin && (
              <div className="inline-form" style={{ marginTop: 12 }}>
                <input value={quota} onChange={(e) => setQuota(e.target.value)} placeholder="每月上限，如 500000（留空或 0 不限）" aria-label="单人月度配额" />
                <button className="btn-quiet" onClick={saveQuota}>
                  保存配额
                </button>
                {msg && <span className="muted">{msg}</span>}
              </div>
            )}
          </section>

          {admin && data.by_user.length > 0 && (
            <section className="block">
              <h2>按成员统计</h2>
              <div className="table-card">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>成员</th>
                      <th className="num">调用次数</th>
                      <th className="num">总 Token</th>
                      <th className="num">参考费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.by_user.map((u) => (
                      <tr key={u.user_id}>
                        <td>{u.user_name}</td>
                        <td className="num">{u.calls}</td>
                        <td className="num">{fmt(u.input + u.output)}</td>
                        <td className="num">¥{u.cost.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="block">
            <h2>按模型与用途</h2>
            {data.by_model.length === 0 ? (
              <p className="muted">这个时间段还没有模型调用记录。</p>
            ) : (
              <div className="table-card">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>用途</th>
                      <th className="num">调用次数</th>
                      <th className="num">输入 / 输出 Token</th>
                      <th className="num">参考费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.by_model.map((m, i) => (
                      <tr key={i}>
                        <td>{m.model}</td>
                        <td>{KIND_LABEL[m.kind] ?? m.kind}</td>
                        <td className="num">{m.calls}</td>
                        <td className="num">
                          {fmt(m.input)} / {fmt(m.output)}
                        </td>
                        <td className="num">¥{m.cost.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
