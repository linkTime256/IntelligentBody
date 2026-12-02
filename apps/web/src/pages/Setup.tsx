// 开始使用：第一次打开时一步步带用户配好。每一步都是按钮，结果直接显示在页面上。
import { useEffect, useState } from 'react';
import type { Settings } from '../../../../packages/contracts/src/index.ts';
import { api, type NodeView } from '../lib/api.ts';
import { Icon } from '../components/Icon.tsx';
import { go } from '../App.tsx';

type Check = { key: string; name: string; ok: boolean; detail: string; image?: string };
type SelfTest = { at: string; version?: string; checks: Check[] };

const PRESETS = [
  { id: 'qwen', name: '通义千问', desc: '国内直接能用。到阿里云百炼开通后复制 API Key', provider: 'openai' as const, base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-max', link: 'https://bailian.console.aliyun.com/' },
  { id: 'claude', name: 'Claude', desc: '能力最强，需要 Anthropic 的 API Key', provider: 'anthropic' as const, base: '', model: 'claude-sonnet-5-5', link: 'https://console.anthropic.com/' },
  { id: 'other', name: '其他模型', desc: 'DeepSeek、Kimi、智谱等兼容 OpenAI 接口的服务', provider: 'openai' as const, base: '', model: '', link: '' },
];

const presetOf = (s: Settings) => (s.model_provider === 'anthropic' ? 'claude' : s.model_provider === 'openai' ? (/dashscope|aliyuncs/i.test(s.openai_base_url) ? 'qwen' : 'other') : 'qwen');

export function SetupPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [nodes, setNodes] = useState<NodeView[]>([]);
  const [st, setSt] = useState<SelfTest | null>(null);
  const [open, setOpen] = useState<number>(0);

  const reload = async () => {
    const [ss, ns] = await Promise.all([api.settings(), api.nodes().catch(() => [])]);
    setS(ss);
    setNodes(ns);
    const pc = ns.find((n) => n.online) ?? ns[0];
    if (pc) {
      const r = await api.nodeSelftest(pc.id).catch(() => null);
      setSt(r && Array.isArray(r.checks) ? r : null);
    }
    return { ss, ns };
  };
  useEffect(() => {
    reload().then(({ ss, ns }) => {
      // 打开第一个还没完成的步骤
      if (ss.model_provider === 'demo') setOpen(0);
      else if (!ns.some((n) => n.online)) setOpen(1);
      else setOpen(2);
    });
  }, []);

  if (!s) return <div className="page narrow" />;
  const modelDone = s.model_provider !== 'demo';
  const pc = nodes.find((n) => n.online);
  const checkDone = !!st && st.checks.length > 0 && st.checks.filter((c) => c.key !== 'yield').every((c) => c.ok);

  const steps = [
    { title: '设置 AI', done: modelDone, summary: modelDone ? `已设置：${s.model_provider === 'anthropic' ? s.anthropic_model : s.openai_model}` : '选一个 AI 模型，填上钥匙' },
    { title: '连接这台电脑', done: !!pc, summary: pc ? `已连接：${pc.local ? '这台电脑' : pc.name}${pc.config.hostname ? `（${pc.config.hostname}）` : ''}` : '让 AI 能看到屏幕、操作电脑上的软件' },
    { title: '电脑自检', done: checkDone, summary: st ? `${st.checks.filter((c) => c.ok).length} / ${st.checks.length} 项通过` : '在电脑上实际试一遍，确认每项能力都正常' },
    { title: '试一试', done: false, summary: '用一句话让它做件小事' },
  ];

  return (
    <div className="page narrow setup">
      <header className="page-head">
        <div>
          <h1>开始使用</h1>
          <p className="muted">四步配好，之后说一句话，它就在你电脑上把事做完。</p>
        </div>
      </header>
      <ol className="setup-steps">
        {steps.map((x, i) => (
          <li key={i} className={`setup-step ${x.done ? 'done' : ''} ${open === i ? 'open' : ''}`}>
            <button className="setup-head" onClick={() => setOpen(open === i ? -1 : i)} aria-expanded={open === i}>
              <span className="setup-num" aria-hidden="true">
                {x.done ? <Icon name="check" size={14} /> : i + 1}
              </span>
              <span className="setup-title">
                <strong>{x.title}</strong>
                <small>{x.summary}</small>
              </span>
              <Icon name="chevron" size={16} />
            </button>
            {open === i && (
              <div className="setup-body">
                {i === 0 && <ModelStep s={s} onDone={async () => (await reload(), setOpen(1))} />}
                {i === 1 && <ComputerStep nodes={nodes} onDone={async () => (await reload(), setOpen(2))} />}
                {i === 2 && <CheckStep pc={pc} result={st} onResult={(r) => setSt(r)} onNext={() => setOpen(3)} />}
                {i === 3 && <TryStep ready={modelDone && !!pc} />}
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function ModelStep({ s, onDone }: { s: Settings; onDone: () => void }) {
  const [preset, setPreset] = useState(presetOf(s));
  const p = PRESETS.find((x) => x.id === preset)!;
  const same = presetOf(s) === preset && s.model_provider !== 'demo';
  const [key, setKey] = useState(same ? (p.provider === 'anthropic' ? s.anthropic_api_key : s.openai_api_key) : '');
  const [model, setModel] = useState(same ? (p.provider === 'anthropic' ? s.anthropic_model : s.openai_model) : p.model);
  const [base, setBase] = useState(same && p.id === 'other' ? s.openai_base_url : p.base);
  const [busy, setBusy] = useState('');
  const [res, setRes] = useState<{ text?: { ok: boolean; message: string }; vision?: { ok: boolean; message: string } }>({});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const clearErr = (k: string) => setErrs((o) => (o[k] ? { ...o, [k]: '' } : o));
  const choose = (id: string) => {
    const q = PRESETS.find((x) => x.id === id)!;
    setPreset(id);
    const keep = presetOf(s) === id && s.model_provider !== 'demo';
    setKey(keep ? (q.provider === 'anthropic' ? s.anthropic_api_key : s.openai_api_key) : '');
    setModel(keep ? (q.provider === 'anthropic' ? s.anthropic_model : s.openai_model) : q.model);
    setBase(keep && id === 'other' ? s.openai_base_url : q.base);
    setRes({});
    setErrs({});
  };
  const patch = (): Partial<Settings> =>
    p.provider === 'anthropic'
      ? { model_provider: 'anthropic', anthropic_api_key: key, anthropic_model: model }
      : { model_provider: 'openai', openai_api_key: key, openai_model: model, openai_base_url: base };
  const run = async () => {
    const next: Record<string, string> = {};
    if (!key.trim()) next.key = 'API Key 不能为空';
    if (p.id === 'other' && !base.trim()) next.base = '接口地址不能为空';
    if (!model.trim()) next.model = '模型名称不能为空';
    if (Object.keys(next).length) {
      setErrs(next);
      return;
    }
    setErrs({});
    setRes({});
    setBusy('正在测试 AI 能不能用…');
    const text = await api.testModel(patch()).catch((e) => ({ ok: false, message: (e as Error).message }));
    setRes({ text });
    if (!text.ok) return setBusy('');
    setBusy('正在测试 AI 能不能看懂屏幕截图…');
    const vision = await api.testVision(patch()).catch((e) => ({ ok: false, message: (e as Error).message }));
    setRes({ text, vision });
    await api.saveSettings(patch());
    setBusy('');
  };
  return (
    <>
      <div className="preset-grid" role="radiogroup" aria-label="选择 AI 模型">
        {PRESETS.map((x) => (
          <button key={x.id} role="radio" aria-checked={preset === x.id} className={`preset ${preset === x.id ? 'on' : ''}`} onClick={() => choose(x.id)}>
            <strong>{x.name}</strong>
            <small>{x.desc}</small>
          </button>
        ))}
      </div>
      <div className="form">
        <label>
          <span className="label-row">
            <span>
              API Key<span className="req" aria-hidden="true">*</span>
            </span>
            {p.link && (
              <a href={p.link} target="_blank" rel="noreferrer" className="small-link">
                去哪里拿？
              </a>
            )}
          </span>
          <input className={errs.key ? 'invalid' : ''} value={key} onChange={(e) => (setKey(e.target.value), clearErr('key'))} placeholder="粘贴你的 API Key" autoComplete="off" spellCheck={false} required />
          {errs.key && <small className="field-err" role="alert">{errs.key}</small>}
        </label>
        {p.id === 'other' && (
          <label>
            <span>
              接口地址<span className="req" aria-hidden="true">*</span>
            </span>
            <input className={errs.base ? 'invalid' : ''} value={base} onChange={(e) => (setBase(e.target.value), clearErr('base'))} placeholder="https://api.deepseek.com/v1" spellCheck={false} required />
            {errs.base && <small className="field-err" role="alert">{errs.base}</small>}
          </label>
        )}
        <label>
          <span>
            模型名称<span className="req" aria-hidden="true">*</span>
          </span>
          <input className={errs.model ? 'invalid' : ''} value={model} onChange={(e) => (setModel(e.target.value), clearErr('model'))} placeholder={p.model || '按服务商文档填写'} spellCheck={false} required />
          {errs.model && <small className="field-err" role="alert">{errs.model}</small>}
        </label>
      </div>
      <div className="setup-actions">
        <button className="btn-primary" disabled={!!busy} onClick={run}>
          {busy ? busy : '保存并测试'}
        </button>
      </div>
      {res.text && <Result ok={res.text.ok} text={res.text.ok ? 'AI 可以正常使用。' : res.text.message} />}
      {res.vision && <Result ok={res.vision.ok} warn={!res.vision.ok} text={res.vision.message} />}
      {res.text?.ok && (
        <div className="setup-actions">
          <button className="btn-primary" onClick={onDone}>
            下一步
          </button>
          {!res.vision?.ok && <span className="muted small">看图不过关也能继续，但操作电脑时可能点不准。</span>}
        </div>
      )}
    </>
  );
}

function ComputerStep({ nodes, onDone }: { nodes: NodeView[]; onDone: () => void }) {
  const [info, setInfo] = useState<{ platform: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.nodeLocalInfo().then(setInfo).catch(() => {});
  }, []);
  const local = nodes.find((n) => n.local);
  const others = nodes.filter((n) => !n.local);
  const connect = async () => {
    setBusy(true);
    setErr('');
    try {
      const n = await api.enableLocalNode();
      if (!n.online) setErr('已经启动，但还没连上。请稍等几秒再点一次。');
      else onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {local?.online ? (
        <Result ok text={`这台电脑已连接${local.config.hostname ? `（${local.config.hostname}）` : ''}。智能躯体启动时会自动连上，不用再管。`} />
      ) : info && info.platform !== 'win32' ? (
        <p className="muted">
          智能躯体现在装在一台 {info.platform === 'darwin' ? 'Mac' : 'Linux'} 上，电脑操作目前只支持 Windows。请到「
          <a href="#/connect?tab=nodes">连接 → 电脑</a>」添加要操作的那台 Windows 电脑。
        </p>
      ) : (
        <>
          <p className="muted">连上之后，AI 才能看到这台电脑的屏幕、操作上面的软件、读桌面上的文件。每次要做发送、提交、删除这类收不回的事，都会先问你。</p>
          <div className="setup-actions">
            <button className="btn-primary" disabled={busy} onClick={connect}>
              {busy ? '正在连接…' : '连接这台电脑'}
            </button>
          </div>
        </>
      )}
      {others.length > 0 && (
        <p className="muted small">
          还连着：{others.map((n) => `${n.name}${n.online ? '（在线）' : '（离线）'}`).join('、')}
        </p>
      )}
      {err && <p className="err">{err}</p>}
      {local?.online && (
        <div className="setup-actions">
          <button className="btn-primary" onClick={onDone}>
            下一步
          </button>
          <a className="small-link" href="#/connect?tab=nodes">
            还要操作别的电脑？
          </a>
        </div>
      )}
    </>
  );
}

function CheckStep({ pc, result, onResult, onNext }: { pc?: NodeView; result: SelfTest | null; onResult: (r: SelfTest) => void; onNext: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!pc) return <p className="muted">先连接电脑，才能自检。</p>;
  const run = async () => {
    setBusy(true);
    setErr('');
    try {
      onResult(await api.runNodeSelftest(pc.id));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="muted">大约 30 秒。会在电脑上打开记事本打几个字再关掉；最后一项时屏幕顶部会提示你动一下鼠标。过程中先别动鼠标键盘。</p>
      <div className="setup-actions">
        <button className="btn-primary" disabled={busy} onClick={run}>
          {busy ? '正在自检，请稍候…' : result ? '再检查一次' : '开始自检'}
        </button>
        {result && <span className="muted small">上次：{new Date(result.at).toLocaleString('zh-CN', { hour12: false })}</span>}
      </div>
      {err && <p className="err">{err}</p>}
      {result && (
        <ul className="check-list">
          {result.checks.map((c) => (
            <li key={c.key} className={c.ok ? 'ok' : c.key === 'yield' ? 'warn' : 'bad'}>
              <span className="check-mark" aria-hidden="true">
                <Icon name={c.ok ? 'check' : 'x'} size={13} />
              </span>
              <div>
                <strong>{c.name}</strong>
                <p>{c.detail}</p>
              </div>
              {c.image && (
                <a className="check-shot" href={c.image} target="_blank" rel="noreferrer" title="看大图">
                  <img src={`${c.image}?t=${result.at}`} alt={`${c.name}的截图`} />
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {result && (
        <div className="setup-actions">
          <button className="btn-primary" onClick={onNext}>
            下一步
          </button>
        </div>
      )}
    </>
  );
}

const EXAMPLES = [
  '打开记事本，写一句"智能躯体测试"，保存到桌面，文件名叫 测试.txt',
  '在微信里给"文件传输助手"发一句：智能躯体测试',
  '看看我桌面上有哪些文件',
];

function TryStep({ ready }: { ready: boolean }) {
  const [busy, setBusy] = useState(false);
  const start = async (text: string) => {
    setBusy(true);
    try {
      const s = await api.createSession();
      await api.send(s.id, text);
      go(`#/s/${s.id}`);
    } finally {
      setBusy(false);
    }
  };
  if (!ready) return <p className="muted">先完成前面的设置。</p>;
  return (
    <>
      <p className="muted">点一个试试，或者回到首页直接说你要做的事。</p>
      <div className="try-list">
        {EXAMPLES.map((t) => (
          <button key={t} className="try-item" disabled={busy} onClick={() => start(t)}>
            <Icon name="play" size={14} />
            <span>{t}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function Result({ ok, warn, text }: { ok: boolean; warn?: boolean; text: string }) {
  return (
    <p className={`setup-result ${ok ? 'ok' : warn ? 'warn' : 'bad'}`} role="status">
      <Icon name={ok ? 'check' : 'x'} size={14} />
      <span>{text}</span>
    </p>
  );
}
