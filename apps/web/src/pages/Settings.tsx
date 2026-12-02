import { useEffect, useState } from 'react';
import type { ModelProvider, Settings } from '../../../../packages/contracts/src/index.ts';
import { api, type EgressLog, type SandboxStatus } from '../lib/api.ts';

const PROVIDERS: { id: ModelProvider; name: string; desc: string }[] = [
  { id: 'demo', name: '演示模式', desc: '不需要密钥，按固定流程演示一遍，适合先看看效果' },
  { id: 'anthropic', name: 'Claude', desc: '填写 Anthropic 的 API 密钥' },
  { id: 'openai', name: '其他模型', desc: 'OpenAI 兼容接口：DeepSeek、通义千问、Kimi、智谱、本地模型等' },
];

// 只预填接口地址；模型名各家更新很快，除了稳定别名外请按控制台填写
const PRESETS = [
  { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { name: '通义千问', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { name: 'Kimi', url: 'https://api.moonshot.cn/v1', model: '' },
  { name: '智谱', url: 'https://open.bigmodel.cn/api/paas/v4', model: '' },
  { name: '硅基流动', url: 'https://api.siliconflow.cn/v1', model: '' },
  { name: '本地 Ollama', url: 'http://localhost:11434/v1', model: '' },
];

export function SettingsPage() {
  const [s, setS] = useState<(Settings & { sandbox: string }) | null>(null);
  const [saved, setSaved] = useState('');
  const [testing, setTesting] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});

  useEffect(() => {
    api.settings().then(setS);
  }, []);
  if (!s) return <div className="page" />;

  const isLocalOllama = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test((s.openai_base_url ?? '').trim());

  const validate = () => {
    const next: Record<string, string> = {};
    if (s.model_provider === 'anthropic') {
      if (!s.anthropic_api_key?.trim()) next.anthropic_api_key = 'API 密钥不能为空';
      if (!s.anthropic_model?.trim()) next.anthropic_model = '模型名不能为空';
    } else if (s.model_provider === 'openai') {
      if (!s.openai_base_url?.trim()) next.openai_base_url = '接口地址不能为空';
      if (!isLocalOllama && !s.openai_api_key?.trim()) next.openai_api_key = 'API 密钥不能为空';
      if (!s.openai_model?.trim()) next.openai_model = '模型名不能为空';
    }
    setErrs(next);
    return Object.keys(next).length === 0;
  };

  const set = (patch: Partial<Settings>) => {
    setS({ ...s, ...patch });
    setSaved('');
    if (patch.model_provider) setErrs({});
    else {
      setErrs((o) => {
        const next = { ...o };
        for (const k of Object.keys(patch)) delete next[k];
        return next;
      });
    }
  };
  const test = async () => {
    if (!validate()) return;
    setTesting(true);
    setSaved('');
    try {
      const r = await api.testModel(s);
      setSaved(`${r.ok ? '✓' : '✗'} ${r.message}（${(r.ms / 1000).toFixed(1)} 秒）`);
    } catch (e: any) {
      setSaved(e.message);
    } finally {
      setTesting(false);
    }
  };
  const save = async () => {
    if (!validate()) return;
    try {
      await api.saveSettings(s);
      setSaved('已保存，新的任务会使用这个设置');
    } catch (e: any) {
      setSaved(e.message);
    }
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <h1>设置</h1>
          <p className="lede">选用哪个 AI、填钥匙。只有管理员能看到这一页。第一次用建议走左边的「开始使用」，一步步带你配好。</p>
        </div>
      </header>

      <section className="block">
        <h2>AI 模型</h2>
        <p className="muted">密钥加密保存在你自己的服务器上，成员看不到。</p>
        <div className="provider-grid" role="radiogroup" aria-label="使用的模型">
          {PROVIDERS.map((p) => (
            <label key={p.id} className={`provider ${s.model_provider === p.id ? 'on' : ''}`}>
              <input type="radio" name="provider" checked={s.model_provider === p.id} onChange={() => set({ model_provider: p.id })} />
              <strong>{p.name}</strong>
              <small>{p.desc}</small>
            </label>
          ))}
        </div>

        {s.model_provider === 'anthropic' && (
          <div className="form-grid one">
            <label className="field">
              <span>
                API 密钥<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={errs.anthropic_api_key ? 'invalid' : ''} type="password" value={s.anthropic_api_key} placeholder="sk-ant-…" onChange={(e) => set({ anthropic_api_key: e.target.value })} autoComplete="off" required />
              {errs.anthropic_api_key && <small className="field-err" role="alert">{errs.anthropic_api_key}</small>}
            </label>
            <label className="field">
              <span>
                模型名<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={errs.anthropic_model ? 'invalid' : ''} value={s.anthropic_model} onChange={(e) => set({ anthropic_model: e.target.value })} required />
              {errs.anthropic_model && <small className="field-err" role="alert">{errs.anthropic_model}</small>}
            </label>
            <label className="field">
              <span>
                接口地址 <small className="muted">用官方接口不用改；用中转服务时填中转地址</small>
              </span>
              <input value={s.anthropic_base_url ?? ''} placeholder="https://api.anthropic.com" onChange={(e) => set({ anthropic_base_url: e.target.value })} />
            </label>
          </div>
        )}

        {s.model_provider === 'openai' && (
          <div className="form-grid one">
            <div className="field">
              <span>常用服务商</span>
              <div className="chips" role="group" aria-label="常用服务商">
                {PRESETS.map((p) => (
                  <button key={p.name} type="button" className={`chip ${s.openai_base_url === p.url ? 'on' : ''}`} onClick={() => set({ openai_base_url: p.url, ...(p.model ? { openai_model: p.model } : {}) })}>
                    {p.name}
                  </button>
                ))}
              </div>
            </div>
            <label className="field">
              <span>
                接口地址<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={errs.openai_base_url ? 'invalid' : ''} value={s.openai_base_url} placeholder="https://api.deepseek.com/v1" onChange={(e) => set({ openai_base_url: e.target.value })} required />
              {errs.openai_base_url && <small className="field-err" role="alert">{errs.openai_base_url}</small>}
            </label>
            <label className="field">
              <span>
                API 密钥{!isLocalOllama && <span className="req" aria-hidden="true">*</span>}
              </span>
              <input className={errs.openai_api_key ? 'invalid' : ''} type="password" value={s.openai_api_key} onChange={(e) => set({ openai_api_key: e.target.value })} autoComplete="off" required={!isLocalOllama} />
              {errs.openai_api_key && <small className="field-err" role="alert">{errs.openai_api_key}</small>}
            </label>
            <label className="field">
              <span>
                模型名<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={errs.openai_model ? 'invalid' : ''} value={s.openai_model} placeholder="按服务商文档填写，需要支持工具调用（function calling）" onChange={(e) => set({ openai_model: e.target.value })} required />
              {errs.openai_model && <small className="field-err" role="alert">{errs.openai_model}</small>}
            </label>
            <label className="field">
              <span>
                看图模型 <small className="muted">操作桌面软件时用来看截图。留空自动选择：通义千问用 qwen3-vl-plus，其他用上面的模型</small>
              </span>
              <input value={s.vision_model ?? ''} placeholder={/dashscope|aliyuncs/i.test(s.openai_base_url ?? '') ? 'qwen3-vl-plus' : s.openai_model || '能看图的模型名'} onChange={(e) => set({ vision_model: e.target.value })} />
            </label>
          </div>
        )}

        <div className="save-row">
          <button className="btn-primary" onClick={save}>
            保存
          </button>
          {s.model_provider !== 'demo' && (
            <button className="btn-quiet" disabled={testing} onClick={test}>
              {testing ? '正在测试…' : '测试连接'}
            </button>
          )}
          {saved && <span className={saved.startsWith('✗') ? 'bad' : saved.startsWith('✓') ? 'good' : 'muted'}>{saved}</span>}
        </div>
      </section>

      <details className="advanced">
        <summary>高级：服务器运行方式与安全限制（给技术人员看）</summary>
        <SecuritySection />
      </details>
    </div>
  );
}

const DRIVER_LABEL = { local: '本机目录', docker: 'Docker 容器', remote: '远程沙箱机器' } as const;
const ISO_LABEL = { none: '没有隔离', container: '容器隔离', vm: '虚拟机级隔离' } as const;
const NET_LABEL = { proxy: '只能访问白名单里的网站', none: '完全不能联网', open: '不限制' } as const;

function SecuritySection() {
  const [st, setSt] = useState<SandboxStatus | null>(null);
  const [text, setText] = useState('');
  const [logs, setLogs] = useState<EgressLog[]>([]);
  const [msg, setMsg] = useState('');
  const [onlyBlocked, setOnlyBlocked] = useState(true);

  const load = () => {
    api.sandboxStatus().then((x) => {
      setSt(x);
      setText(x.allowlist.join('\n'));
    });
    api.egressLogs().then(setLogs).catch(() => {});
  };
  useEffect(load, []);
  if (!st) return null;

  const saveList = async () => {
    try {
      const r = await api.saveAllowlist(text.split(/[\s,，]+/));
      setText(r.allowlist.join('\n'));
      setMsg(`已保存，共 ${r.allowlist.length} 个域名，立即生效`);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const shown = logs.filter((l) => !onlyBlocked || !l.allowed);

  return (
    <section className="block">
      <h2>服务器运行方式与安全</h2>
      <p className="muted">AI 执行命令的地方。这里显示当前的隔离方式和限制，修改运行方式需要改服务器上的 .env 文件。</p>
      {st.warnings.length > 0 && (
        <ul className="sec-warn">
          {st.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <dl className="sec-grid">
        <dt>运行方式</dt>
        <dd>
          {DRIVER_LABEL[st.driver]}
          {st.runtime ? `（${st.runtime === 'runsc' ? 'gVisor' : st.runtime}）` : ''}
        </dd>
        <dt>隔离程度</dt>
        <dd className={st.isolation === 'none' ? 'bad' : 'good'}>{ISO_LABEL[st.isolation]}</dd>
        <dt>上网</dt>
        <dd>{NET_LABEL[st.network]}</dd>
        <dt>密钥保护</dt>
        <dd className="good">命令里看不到服务器的密钥和环境变量</dd>
        <dt>访问内网</dt>
        <dd className="good">已禁止（本机、内网地址、云服务器元数据）</dd>
        <dt>单条命令</dt>
        <dd>最长 {st.timeout_sec} 秒，超时自动结束</dd>
        <dt>每个任务空间</dt>
        <dd>{st.quota_mb >= 1024 ? `${(st.quota_mb / 1024).toFixed(0)} GB` : `${st.quota_mb} MB`}</dd>
        {st.limits && (
          <>
            <dt>资源上限</dt>
            <dd>
              内存 {st.limits.memory}，CPU {st.limits.cpus} 核，最多 {st.limits.pids} 个进程，普通用户运行，系统目录只读
            </dd>
          </>
        )}
        <dt>空闲休眠</dt>
        <dd>{st.driver === 'docker' ? `${st.idle_minutes} 分钟没动静自动休眠，再用时自动唤醒` : '本模式不需要'}</dd>
      </dl>

      {st.network !== 'none' && (
        <div className="sec-block">
          <h3>允许访问的网站</h3>
          <p className="muted">每行一个域名，子域名自动包含。只有这些网站能下载东西，其他一律拦下。</p>
          <textarea className="sec-list" value={text} onChange={(e) => setText(e.target.value)} rows={7} spellCheck={false} aria-label="允许访问的网站" />
          <div className="save-row">
            <button className="btn-quiet" onClick={saveList}>
              保存网站名单
            </button>
            {msg && <span className="muted">{msg}</span>}
          </div>
        </div>
      )}

      <div className="sec-block">
        <div className="sec-head">
          <h3>上网记录</h3>
          <label className="muted sec-toggle">
            <input type="checkbox" checked={onlyBlocked} onChange={(e) => setOnlyBlocked(e.target.checked)} /> 只看被拦下的
          </label>
          <button className="link" onClick={load}>
            刷新
          </button>
        </div>
        {shown.length === 0 ? (
          <p className="muted">{onlyBlocked ? '还没有被拦下的访问。' : '还没有上网记录。'}</p>
        ) : (
          <table className="sec-log">
            <tbody>
              {shown.map((l, i) => (
                <tr key={i}>
                  <td className="muted">{new Date(l.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                  <td>{l.host}</td>
                  <td className={l.allowed ? 'good' : 'bad'}>{l.allowed ? '放行' : '拦下'}</td>
                  <td className="muted">{l.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

