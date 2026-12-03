import { useEffect, useState } from 'react';
import { api, type ContactView, type IntegrationView, type NodeView, type SkillView, type UserView } from '../lib/api.ts';
import { Icon } from '../components/Icon.tsx';

// ---------- 表单字段定义：每个字段都告诉用户去哪里找 ----------
type Field = {
  key: string;
  where: 'config' | 'secrets';
  label: string;
  required?: boolean;
  help?: string;
  placeholder?: string;
  type?: 'text' | 'secret' | 'checkbox' | 'select' | 'textarea';
  options?: [string, string][];
  show?: (v: FormValue) => boolean;
  gen?: 'token' | 'aes';
  def?: unknown;
};
type FormValue = { name: string; config: Record<string, any>; secrets: Record<string, any> };
type Kind = { type: string; label: string; intro: string; steps?: string[]; fields: Field[] };

const AUTO_SEND: Field = { key: 'auto_send', where: 'config', type: 'checkbox', label: '不用每次确认，直接发送', help: '打开后定时任务、自动催办可以在没人值守时发消息。关闭时每次发送都要你点"同意"。' };

const BOTS: Kind[] = [
  {
    type: 'bot.wecom',
    label: '企业微信群',
    intro: '在企业微信群里加一个机器人，它就能往这个群发消息、@人。',
    steps: ['打开企业微信群 → 右上角「…」→「群机器人」→「添加机器人」→「新创建一个机器人」', '复制机器人的 Webhook 地址，粘贴到下面'],
    fields: [{ key: 'webhook', where: 'secrets', label: 'Webhook 地址', required: true, type: 'secret', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…' }, AUTO_SEND],
  },
  {
    type: 'bot.dingtalk',
    label: '钉钉群',
    intro: '在钉钉群里加一个自定义机器人。',
    steps: ['打开钉钉群 →「群设置」→「机器人」→「添加机器人」→「自定义」', '安全设置建议选「加签」，把 SEC 开头的密钥一起复制过来', '完成后复制 Webhook 地址'],
    fields: [
      { key: 'webhook', where: 'secrets', label: 'Webhook 地址', required: true, type: 'secret', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=…' },
      { key: 'secret', where: 'secrets', label: '加签密钥（安全设置选了"加签"才需要）', type: 'secret', placeholder: 'SEC…' },
      { key: 'keyword', where: 'config', label: '自定义关键词（安全设置选了"关键词"才需要）', help: '消息里没有这个词时会自动加在开头' },
      AUTO_SEND,
    ],
  },
  {
    type: 'bot.feishu',
    label: '飞书群',
    intro: '在飞书群里加一个自定义机器人。',
    steps: ['打开飞书群 →「设置」→「群机器人」→「添加机器人」→「自定义机器人」', '安全设置建议勾选「签名校验」，复制密钥', '复制 Webhook 地址'],
    fields: [
      { key: 'webhook', where: 'secrets', label: 'Webhook 地址', required: true, type: 'secret', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…' },
      { key: 'secret', where: 'secrets', label: '签名校验密钥（勾选了"签名校验"才需要）', type: 'secret' },
      { key: 'keyword', where: 'config', label: '自定义关键词（设置了才需要）' },
      AUTO_SEND,
    ],
  },
];

const APPS: Kind[] = [
  {
    type: 'app.wecom',
    label: '企业微信应用',
    intro: '在企业微信里直接给它发消息派任务，它做完会回复你，需要确认时也会发给你。',
    steps: [
      '企业微信管理后台 →「应用管理」→「自建」→「创建应用」',
      '在「我的企业」页面底部找到企业 ID；在应用详情里找到 AgentId 和 Secret',
      '保存后，把下面显示的回调地址填到应用的「接收消息 → 设置 API 接收」，Token 和 EncodingAESKey 与这里保持一致',
      '应用的「企业可信 IP」里加上本服务器的公网 IP',
    ],
    fields: [
      { key: 'corp_id', where: 'config', label: '企业 ID', required: true, placeholder: 'ww…' },
      { key: 'agent_id', where: 'config', label: 'AgentId', required: true, placeholder: '1000002' },
      { key: 'secret', where: 'secrets', label: 'Secret', required: true, type: 'secret' },
      { key: 'token', where: 'secrets', label: 'Token（接收消息用）', required: true, type: 'secret', gen: 'token' },
      { key: 'aes_key', where: 'secrets', label: 'EncodingAESKey（接收消息用，43 位）', required: true, type: 'secret', gen: 'aes' },
    ],
  },
  {
    type: 'app.feishu',
    label: '飞书应用',
    intro: '在飞书里私聊它、或在群里 @它派任务；需要确认时会发带「同意 / 不同意」按钮的卡片。',
    steps: [
      '飞书开放平台 →「创建企业自建应用」→ 添加「机器人」能力',
      '「凭证与基础信息」里复制 App ID 和 App Secret',
      '「权限管理」开通：获取与发送单聊、群组消息；接收群聊中 @机器人消息',
      '保存后，把下面显示的回调地址填到「事件与回调」的请求地址，订阅「接收消息」事件；卡片回调也填同一个地址',
      '发布应用版本',
    ],
    fields: [
      { key: 'app_id', where: 'config', label: 'App ID', required: true, placeholder: 'cli_…' },
      { key: 'app_secret', where: 'secrets', label: 'App Secret', required: true, type: 'secret' },
      { key: 'verification_token', where: 'secrets', label: 'Verification Token（事件与回调 → 加密策略）', type: 'secret' },
      { key: 'encrypt_key', where: 'secrets', label: 'Encrypt Key（设置了才需要）', type: 'secret' },
    ],
  },
  {
    type: 'app.dingtalk',
    label: '钉钉应用',
    intro: '在钉钉里私聊它、或在群里 @它派任务，回复「同意 / 不同意」处理确认。',
    steps: ['钉钉开发者后台 →「创建应用」→ 添加「机器人」能力', '「凭证与基础信息」复制 Client ID（AppKey）和 Client Secret（AppSecret）', '机器人配置里消息接收模式选「HTTP 模式」，填下面显示的回调地址', '发布机器人'],
    fields: [
      { key: 'app_key', where: 'config', label: 'Client ID（AppKey）', required: true, placeholder: 'ding…' },
      { key: 'app_secret', where: 'secrets', label: 'Client Secret（AppSecret）', required: true, type: 'secret' },
      { key: 'robot_code', where: 'config', label: 'RobotCode（不填默认等于 AppKey）' },
    ],
  },
];

const SYSTEMS: Kind[] = [
  {
    type: 'conn.http',
    label: '有接口的系统',
    intro: '系统有 HTTP 接口（REST / JSON）时用这种。查询直接做，新增、修改、删除会先请你确认。有接口文档（OpenAPI / Swagger）的话导入后效果最好。',
    fields: [
      { key: 'description', where: 'config', label: '这个系统是做什么的', placeholder: '例如：采购系统，可以查订单、建采购单、传发票', help: '写清楚它能做什么，AI 会据此判断什么时候用它' },
      { key: 'base_url', where: 'config', label: '接口地址', required: true, placeholder: 'https://oa.example.com/api' },
      {
        key: 'auth',
        where: 'config',
        type: 'select',
        label: '认证方式',
        def: 'bearer',
        options: [
          ['bearer', '令牌（Authorization: Bearer）'],
          ['basic', '账号密码（Basic）'],
          ['header', '自定义请求头'],
          ['query', '网址参数'],
          ['none', '不需要认证'],
        ],
      },
      { key: 'token', where: 'secrets', label: '令牌', required: true, type: 'secret', show: (v) => (v.config.auth ?? 'bearer') === 'bearer' },
      { key: 'username', where: 'secrets', label: '账号', required: true, show: (v) => v.config.auth === 'basic' },
      { key: 'password', where: 'secrets', label: '密码', required: true, type: 'secret', show: (v) => v.config.auth === 'basic' },
      { key: 'auth_name', where: 'config', label: '参数名', required: true, placeholder: '例如 X-API-Key 或 api_key', show: (v) => v.config.auth === 'header' || v.config.auth === 'query' },
      { key: 'value', where: 'secrets', label: '参数值', required: true, type: 'secret', show: (v) => v.config.auth === 'header' || v.config.auth === 'query' },
      { key: 'read_only', where: 'config', type: 'checkbox', label: '只读（只允许查询，不允许任何修改）' },
      { key: 'writes_need_approval', where: 'config', type: 'checkbox', label: '新增、修改前需要我确认', def: true },
    ],
  },
  {
    type: 'conn.web',
    label: '只能在网页上操作的系统',
    intro: '没有接口、只能打开网页操作的系统（老 OA、报销、教务、政务平台等）。AI 会像人一样打开网页、登录、填表、点按钮。点"提交 / 保存 / 删除"之类的按钮前会先请你确认。服务器需要安装浏览器组件（见下方说明）。',
    fields: [
      { key: 'description', where: 'config', label: '这个系统是做什么的', placeholder: '例如：报销系统，可以查报销单、提交报销' },
      { key: 'start_url', where: 'config', label: '登录页网址', required: true, placeholder: 'https://oa.example.com/login' },
      { key: 'username', where: 'secrets', label: '登录账号', help: '加密保存，AI 看不到，操作时自动填入' },
      { key: 'password', where: 'secrets', label: '登录密码', type: 'secret' },
    ],
  },
];

const KINDS: Record<string, Kind> = Object.fromEntries([...BOTS, ...APPS, ...SYSTEMS].map((k) => [k.type, k]));

const genToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');
const genAes = () => Array.from(crypto.getRandomValues(new Uint8Array(43)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]).join('');

function blank(kind: Kind): FormValue {
  const v: FormValue = { name: '', config: {}, secrets: {} };
  for (const f of kind.fields) if (f.def !== undefined) v[f.where][f.key] = f.def;
  return v;
}

// ---------- 通用的添加 / 编辑表单 ----------
function IntegrationForm({ kind, item, nodes, onDone, onCancel }: { kind: Kind; item?: IntegrationView; nodes: NodeView[]; onDone: (i: IntegrationView) => void; onCancel: () => void }) {
  const [v, setV] = useState<FormValue>(() => (item ? { name: item.name, config: { ...item.config }, secrets: { ...item.secrets } } : blank(kind)));
  const [err, setErr] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [spec, setSpec] = useState('');
  const [specMsg, setSpecMsg] = useState('');
  const set = (where: 'config' | 'secrets', key: string, val: unknown) => {
    setV((o) => ({ ...o, [where]: { ...o[where], [key]: val } }));
    setErrs((o) => (o[key] ? { ...o, [key]: '' } : o));
  };

  const save = async () => {
    const next: Record<string, string> = {};
    if (!v.name.trim()) next.name = '名称不能为空';
    for (const f of kind.fields) {
      if (f.show && !f.show(v)) continue;
      if (!f.required || f.type === 'checkbox') continue;
      const val = String(v[f.where][f.key] ?? '').trim();
      if (!val) next[f.key] = `${f.label.replace(/（.*）/, '')}不能为空`;
    }
    if (Object.keys(next).length) {
      setErrs(next);
      return;
    }
    setErrs({});
    setBusy(true);
    setErr('');
    try {
      const body = { type: kind.type, name: v.name, config: v.config, secrets: v.secrets };
      onDone(item ? await api.updateIntegration(item.id, body) : await api.createIntegration(body));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const importSpec = async () => {
    setSpecMsg('');
    try {
      const r = await api.parseOpenApi(/^https?:\/\//.test(spec.trim()) ? { url: spec.trim() } : { text: spec });
      setV((o) => ({ ...o, name: o.name || r.title || '', config: { ...o.config, operations: r.operations, base_url: o.config.base_url || r.base_url || '' } }));
      setSpecMsg(`已导入 ${r.operations.length} 个接口：${r.operations.slice(0, 6).map((x) => x.summary || x.id).join('、')}${r.operations.length > 6 ? ' 等' : ''}`);
    } catch (e) {
      setSpecMsg((e as Error).message);
    }
  };

  return (
    <div className="ifm">
      <div className="ifm-head">
        <strong>{item ? `修改「${item.name}」` : `添加${kind.label}`}</strong>
        <button className="icon-btn" onClick={onCancel} aria-label="关闭">
          <Icon name="x" size={16} />
        </button>
      </div>
      <p className="muted ifm-intro">{kind.intro}</p>
      {kind.steps && (
        <ol className="ifm-steps">
          {kind.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      <div className="form">
        <label>
          <span>
            名称<span className="req" aria-hidden="true">*</span>
          </span>
          <input className={errs.name ? 'invalid' : ''} value={v.name} placeholder={kind.type.startsWith('bot.') ? '例如：项目群' : kind.type.startsWith('app.') ? kind.label : '例如：采购系统'} onChange={(e) => (setV({ ...v, name: e.target.value }), setErrs((o) => (o.name ? { ...o, name: '' } : o)))} required />
          {errs.name && <small className="field-err" role="alert">{errs.name}</small>}
        </label>
        {kind.fields
          .filter((f) => !f.show || f.show(v))
          .map((f) => {
            const val = v[f.where][f.key];
            if (f.type === 'checkbox')
              return (
                <label key={f.key} className="check">
                  <input type="checkbox" checked={val === undefined ? !!f.def : !!val} onChange={(e) => set(f.where, f.key, e.target.checked)} />
                  <span>
                    {f.label}
                    {f.help && <small>{f.help}</small>}
                  </span>
                </label>
              );
            if (f.type === 'select')
              return (
                <label key={f.key}>
                  <span>
                    {f.label}
                    {f.required && <span className="req" aria-hidden="true">*</span>}
                  </span>
                  <select className={errs[f.key] ? 'invalid' : ''} value={val ?? f.def ?? ''} onChange={(e) => set(f.where, f.key, e.target.value)} required={f.required}>
                    {f.options!.map(([o, l]) => (
                      <option key={o} value={o}>
                        {l}
                      </option>
                    ))}
                  </select>
                  {errs[f.key] && <small className="field-err" role="alert">{errs[f.key]}</small>}
                </label>
              );
            return (
              <label key={f.key}>
                <span>
                  {f.label}
                  {f.required && <span className="req" aria-hidden="true">*</span>}
                </span>
                <span className="input-row">
                  <input className={errs[f.key] ? 'invalid' : ''} type={f.type === 'secret' && !String(val ?? '').startsWith('••••') ? 'password' : 'text'} value={val ?? ''} placeholder={f.placeholder} autoComplete="off" onChange={(e) => set(f.where, f.key, e.target.value)} required={f.required} />
                  {f.gen && (
                    <button type="button" className="btn-quiet sm" onClick={() => set(f.where, f.key, f.gen === 'aes' ? genAes() : genToken())}>
                      随机生成
                    </button>
                  )}
                </span>
                {errs[f.key] && <small className="field-err" role="alert">{errs[f.key]}</small>}
                {f.help && <small className="muted">{f.help}</small>}
              </label>
            );
          })}
        {kind.type === 'conn.http' && nodes.length > 0 && (
          <label>
            访问方式
            <select value={v.config.via_node ?? ''} onChange={(e) => set('config', 'via_node', e.target.value || undefined)}>
              <option value="">平台直接访问</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  经电脑「{n.name}」访问（内网系统）
                </option>
              ))}
            </select>
          </label>
        )}
        {kind.type === 'conn.web' && nodes.length > 0 && (
          <label>
            在哪里打开
            <select value={v.config.via_node ?? ''} onChange={(e) => set('config', 'via_node', e.target.value || undefined)}>
              <option value="">平台服务器（需要服务器安装 Playwright）</option>
              {nodes
                .filter((n) => (n.config.allow ?? []).includes('browser'))
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    在电脑「{n.name}」的浏览器里打开（复用已登录会话，无需接入内网）
                  </option>
                ))}
            </select>
            <small className="muted">选择某台电脑时，节点会启动专用 Edge/Chrome 窗口，第一次在该窗口手动登录一次即可一直保持登录。</small>
          </label>
        )}
        <label>
          谁可以使用
          <select value={typeof v.config.access === 'string' ? v.config.access : 'all'} onChange={(e) => set('config', 'access', e.target.value)}>
            <option value="all">所有成员</option>
            <option value="admin">仅管理员</option>
          </select>
          <small className="muted">设为「仅管理员」后，普通成员的对话看不到也无法调用这个连接。</small>
        </label>
        {kind.type === 'conn.http' && (
          <div className="ifm-spec">
            <strong>导入接口文档（可选）</strong>
            <small className="muted">粘贴 OpenAPI / Swagger 的 JSON 内容，或填文档地址。每个接口会变成一个 AI 能直接调用的操作。</small>
            <textarea rows={4} value={spec} onChange={(e) => setSpec(e.target.value)} placeholder="https://oa.example.com/v3/api-docs 或 { &quot;openapi&quot;: &quot;3.0.0&quot;, … }" spellCheck={false} />
            <div className="save-row">
              <button type="button" className="btn-quiet sm" onClick={importSpec} disabled={!spec.trim()}>
                导入
              </button>
              {(specMsg || v.config.operations?.length) && <small className="muted">{specMsg || `已导入 ${v.config.operations.length} 个接口`}</small>}
            </div>
          </div>
        )}
      </div>
      {err && <p className="err">{err}</p>}
      <div className="save-row">
        <button className="btn-primary" onClick={save} disabled={busy}>
          {busy ? '正在保存…' : '保存'}
        </button>
        <button className="btn-quiet" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

// ---------- 已添加的一项 ----------
function Row({ item, onEdit, onChanged }: { item: IntegrationView; onEdit: () => void; onChanged: () => void }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const kind = KINDS[item.type];
  const test = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.testIntegration(item.id);
      setMsg({ ok: r.ok, text: r.message });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const toggle = async () => {
    await api.updateIntegration(item.id, { enabled: !item.enabled });
    onChanged();
  };
  const remove = async () => {
    if (!confirm(`删除「${item.name}」？`)) return;
    await api.deleteIntegration(item.id);
    onChanged();
  };
  const sub =
    item.type.startsWith('bot.') ? (item.config.auto_send ? '直接发送，不用确认' : '每次发送前确认') : item.type === 'conn.http' ? `${item.config.base_url}${item.config.operations?.length ? ` · ${item.config.operations.length} 个接口` : ''}` : item.type === 'conn.web' ? item.config.start_url : '';
  return (
    <li className={`irow ${item.enabled ? '' : 'off'}`}>
      <div className="irow-main">
        <div className="irow-title">
          <strong>{item.name}</strong>
          <span className="tag">{kind?.label ?? item.type}</span>
          {!item.enabled && <span className="tag">已停用</span>}
        </div>
        {sub && <small className="muted">{sub}</small>}
        {item.config.description && <small className="muted">{item.config.description}</small>}
        {item.callback_path && (
          <div className="callback">
            <span>回调地址</span>
            <code>{item.callback_url ?? `${location.origin}${item.callback_path}`}</code>
            <button className="icon-btn" aria-label="复制回调地址" onClick={() => navigator.clipboard.writeText(item.callback_url ?? `${location.origin}${item.callback_path}`)}>
              <Icon name="copy" size={14} />
            </button>
            {!item.callback_url && <small className="warn-text">需要公网能访问到这个地址。请在 .env 里设置 PUBLIC_URL 为对外地址。</small>}
          </div>
        )}
        {msg && <p className={msg.ok ? 'good' : 'bad'}>{msg.text}</p>}
      </div>
      <div className="irow-actions">
        <button className="btn-quiet sm" onClick={test} disabled={busy}>
          {busy ? '测试中…' : item.type.startsWith('bot.') ? '发测试消息' : '测试'}
        </button>
        <button className="btn-quiet sm" onClick={onEdit}>
          修改
        </button>
        <button className="link" onClick={toggle}>
          {item.enabled ? '停用' : '启用'}
        </button>
        <button className="link" onClick={remove}>
          删除
        </button>
      </div>
    </li>
  );
}

function Section({ kinds, items, nodes, reload, empty }: { kinds: Kind[]; items: IntegrationView[]; nodes: NodeView[]; reload: () => void; empty: string }) {
  const [editing, setEditing] = useState<{ kind: Kind; item?: IntegrationView } | null>(null);
  return (
    <>
      <div className="add-row">
        {kinds.map((k) => (
          <button key={k.type} className="add-card" onClick={() => setEditing({ kind: k })}>
            <Icon name="plus" size={16} />
            <span>
              <strong>添加{k.label}</strong>
              <small>{k.intro.split('。')[0]}</small>
            </span>
          </button>
        ))}
      </div>
      {editing && (
        <IntegrationForm
          kind={editing.kind}
          item={editing.item}
          nodes={nodes}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {items.length === 0 && !editing ? (
        <p className="muted empty-line">{empty}</p>
      ) : (
        <ul className="irows">
          {items.map((i) => (
            <Row key={i.id} item={i} onEdit={() => setEditing({ kind: KINDS[i.type], item: i })} onChanged={reload} />
          ))}
        </ul>
      )}
    </>
  );
}

// ---------- 执行节点 ----------
const ALLOW: [string, string, string][] = [
  ['http', '代发内网请求', '平台访问不到的内网系统，通过这台电脑去访问'],
  ['browser', '操作浏览器', '通过本机专用 Edge/Chrome 按页面控件精准填写网页系统（ERP / OA）'],
  ['ui', '操作桌面软件', '找窗口、点按钮、填输入框（仅 Windows）'],
  ['file_put', '放入文件', '把文件放到这台电脑的指定目录'],
  ['file_get', '取回文件', '从指定目录取回文件（例如软件导出的报表）'],
  ['screenshot', '截屏', '查看当前界面（仅 Windows）'],
  ['shell', '执行命令', '在这台电脑上运行 PowerShell 命令，权限很大，每次都要确认'],
];

const LOCAL_HOSTS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function Nodes({ nodes, reload }: { nodes: NodeView[]; reload: () => void }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [allow, setAllow] = useState<string[]>(['http', 'browser', 'ui', 'file_put', 'file_get', 'screenshot']);
  const [setupId, setSetupId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [nameErr, setNameErr] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [localErr, setLocalErr] = useState('');
  const local = nodes.find((n) => n.local);

  // 有节点还没连上时，每 3 秒刷新一次状态
  const waiting = nodes.some((n) => !n.online && n.enabled);
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [waiting]);

  const create = async () => {
    if (!name.trim()) {
      setNameErr('名称不能为空');
      return;
    }
    setNameErr('');
    setErr('');
    try {
      const r = await api.createNode({ name, allow, description: desc, server: location.origin });
      setSetupId(r.node.id);
      setAdding(false);
      setName('');
      setDesc('');
      reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const enableLocal = async () => {
    setLocalBusy(true);
    setLocalErr('');
    try {
      const n = await api.enableLocalNode();
      if (!n.online) setLocalErr(`节点程序已启动，但还没连上平台。${n.local_status?.log.slice(-2).join(' ') ?? ''}`);
      reload();
    } catch (e) {
      setLocalErr((e as Error).message);
    } finally {
      setLocalBusy(false);
    }
  };

  const setupNode = nodes.find((n) => n.id === setupId);

  return (
    <>
      <p className="muted section-intro">
        连上的电脑，AI 才能<strong>看到屏幕、操作上面的软件</strong>、<strong>读桌面上的文件</strong>、<strong>访问内网系统</strong>。智能躯体装在哪台电脑上，那台一键就能连；其他电脑下载一个启动文件双击即可。
      </p>
      <div className="node-adds">
        {!local && (
          <button className="add-card" onClick={enableLocal} disabled={localBusy}>
            <Icon name="check" size={16} />
            <span>
              <strong>{localBusy ? '正在启用…' : '连接这台电脑'}</strong>
              <small>就是你现在用的这台电脑，点一下就连上，什么都不用装</small>
            </span>
          </button>
        )}
        {!adding && (
          <button className="add-card" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} />
            <span>
              <strong>添加另一台电脑</strong>
              <small>下载一个启动文件，拷到那台电脑上双击运行</small>
            </span>
          </button>
        )}
      </div>
      {localErr && <p className="err">{localErr}</p>}
      {adding && (
        <div className="ifm">
          <div className="ifm-head">
            <strong>添加另一台电脑</strong>
            <button className="icon-btn" onClick={() => setAdding(false)} aria-label="关闭">
              <Icon name="x" size={16} />
            </button>
          </div>
          <div className="form">
            <label>
              <span>
                名称<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={nameErr ? 'invalid' : ''} value={name} placeholder="例如：财务室电脑" onChange={(e) => (setName(e.target.value), setNameErr(''))} required />
              {nameErr && <small className="field-err" role="alert">{nameErr}</small>}
            </label>
            <label>
              这台电脑上有什么
              <input value={desc} placeholder="例如：装有用友 U8 客户端，能访问内网 ERP" onChange={(e) => setDesc(e.target.value)} />
            </label>
            <fieldset className="allow">
              <legend>允许它做的事</legend>
              {ALLOW.map(([k, l, d]) => (
                <label key={k} className="check">
                  <input type="checkbox" checked={allow.includes(k)} onChange={(e) => setAllow(e.target.checked ? [...allow, k] : allow.filter((x) => x !== k))} />
                  <span>
                    {l}
                    <small>{d}</small>
                  </span>
                </label>
              ))}
            </fieldset>
          </div>
          {err && <p className="err">{err}</p>}
          <button className="btn-primary" onClick={create}>
            下一步：获取启动文件
          </button>
        </div>
      )}
      {setupNode && <NodeSetup node={setupNode} onClose={() => setSetupId(null)} reload={reload} />}
      <ul className="irows">
        {nodes.map((n) => (
          <li key={n.id} className="irow">
            <div className="irow-main">
              <div className="irow-title">
                <span className={`dot ${n.online ? 'done' : 'idle'}`} />
                <strong>{n.name}</strong>
                <span className="tag">{n.online ? '在线' : n.enabled ? '离线' : '已停用'}</span>
                {n.local && <span className="tag">平台这台电脑</span>}
                {n.config.hostname && <small className="muted">{n.config.hostname}</small>}
              </div>
              {n.config.description && <small className="muted">{n.config.description}</small>}
              <small className="muted">允许：{(n.config.allow ?? []).map((k: string) => ALLOW.find((a) => a[0] === k)?.[1] ?? k).join('、') || '无'}</small>
              {n.local && !n.online && n.enabled && n.local_status?.log.length ? <small className="muted">最近输出：{n.local_status.log.slice(-1)[0]}</small> : null}
              {n.jobs.length > 0 && <small className="muted">最近：{n.jobs.slice(0, 3).map((j) => `${ALLOW.find((a) => a[0] === j.kind)?.[1] ?? j.kind}${j.status === 'done' ? '✓' : j.status === 'failed' ? '✗' : '…'}`).join('，')}</small>}
            </div>
            <div className="irow-actions">
              {n.local ? (
                <button
                  className="btn-quiet sm"
                  onClick={async () => {
                    await api.updateNode(n.id, { enabled: !n.enabled });
                    reload();
                  }}
                >
                  {n.enabled ? '停用' : '启用'}
                </button>
              ) : (
                <button className="btn-quiet sm" onClick={() => setSetupId(n.id)}>
                  启动文件
                </button>
              )}
              <button
                className="link"
                onClick={async () => {
                  if (!confirm(`删除节点「${n.name}」？`)) return;
                  await api.deleteNode(n.id);
                  if (setupId === n.id) setSetupId(null);
                  reload();
                }}
              >
                删除
              </button>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function NodeSetup({ node, onClose, reload }: { node: NodeView; onClose: () => void; reload: () => void }) {
  const [server, setServer] = useState(location.origin);
  const [command, setCommand] = useState('');
  const [copied, setCopied] = useState(false);
  const [showCmd, setShowCmd] = useState(false);
  const valid = /^https?:\/\/[^\s/]+$/i.test(server.trim().replace(/\/+$/, ''));
  const addr = server.trim().replace(/\/+$/, '');
  useEffect(() => {
    if (!showCmd || !valid) return;
    api.nodeCommand(node.id, addr).then((r) => setCommand(r.command)).catch(() => setCommand(''));
  }, [showCmd, addr]);
  return (
    <div className="ifm node-cmd" aria-live="polite">
      <div className="ifm-head">
        <strong>让「{node.name}」连上平台</strong>
        <button className="icon-btn" onClick={onClose} aria-label="关闭">
          <Icon name="x" size={16} />
        </button>
      </div>
      {node.online ? (
        <p className="node-ok">
          <Icon name="check" size={16} /> 已连上平台，可以用了。现在可以跟它说"读一下桌面上的 xxx.xlsx"。
        </p>
      ) : (
        <>
          <ol className="ifm-steps">
            <li>点下面的按钮，下载启动文件</li>
            <li>把它拷到「{node.name}」上，放进任意文件夹，双击运行</li>
            <li>窗口里出现"已启动"，这里会自动变成"在线"，窗口保持开着</li>
          </ol>
          <label className="node-addr">
            <span>
              那台电脑通过这个地址连平台<span className="req" aria-hidden="true">*</span>
            </span>
            <input className={!valid ? 'invalid' : ''} value={server} onChange={(e) => setServer(e.target.value)} spellCheck={false} required />
          </label>
          {LOCAL_HOSTS.test(addr) && <p className="warn-note">这个地址只有平台这台电脑自己能打开。如果是另一台电脑，请改成平台电脑的局域网地址，例如 http://192.168.1.20:8787。</p>}
          {!valid && <p className="err">{!addr ? '平台地址不能为空' : '地址格式不对，应该像 http://192.168.1.20:8787'}</p>}
          <div className="node-dl">
            <a className={`btn-primary${valid ? '' : ' disabled'}`} href={valid ? api.nodeLauncher(node.id, addr) : undefined} download>
              下载启动文件（Windows）
            </a>
            <a className="link" href={valid ? api.nodeLauncher(node.id, addr, 'mac') : undefined} download>
              Mac / Linux 用这个
            </a>
          </div>
          <p className="muted small">第一次运行会检查 Node.js，没装会自动打开下载页，装好后再双击一次就行。以后每次启动都会自动更新到最新版。</p>
        </>
      )}
      <details className="node-adv" onToggle={(e) => setShowCmd((e.target as HTMLDetailsElement).open)}>
        <summary>其他方式：用命令启动</summary>
        <p className="muted small">
          先<a href="/api/node-agent/download">下载 node.mjs</a>，在它所在的文件夹打开命令行，运行：
        </p>
        <div className="cmd">
          <code>{command || '…'}</code>
          <button
            className="btn-quiet sm"
            disabled={!command}
            onClick={() => {
              navigator.clipboard.writeText(command);
              setCopied(true);
            }}
          >
            {copied ? '已复制' : '复制'}
          </button>
        </div>
        <p className="muted small">
          启动文件和命令里都有这台电脑的专属令牌，不要发给别人。如果不小心泄露了，
          <button
            className="link"
            onClick={async () => {
              if (!confirm('重新生成后，之前下载的启动文件会失效，需要重新下载。继续？')) return;
              const r = await api.rotateNodeToken(node.id, addr);
              setCommand(r.command);
              reload();
            }}
          >
            重新生成令牌
          </button>
          。
        </p>
      </details>
    </div>
  );
}

// ---------- 通讯录 ----------
function Contacts() {
  const [list, setList] = useState<ContactView[]>([]);
  const [users, setUsers] = useState<UserView[]>([]);
  const [draft, setDraft] = useState<Partial<ContactView>>({});
  const [draftErr, setDraftErr] = useState('');
  const load = () => api.contacts().then(setList);
  useEffect(() => {
    load();
    api.users().then(setUsers).catch(() => {});
  }, []);
  const save = async (c: Partial<ContactView>) => {
    if (!c.name?.trim()) {
      if (!c.id) setDraftErr('姓名不能为空');
      return;
    }
    setDraftErr('');
    await api.saveContact(c);
    if (!c.id) setDraft({});
    load();
  };
  const cols: [keyof ContactView, string, string][] = [
    ['name', '姓名', '张磊'],
    ['mobile', '手机号', '群里 @人用'],
    ['wecom_userid', '企业微信账号', '私信用'],
    ['dingtalk_userid', '钉钉 userId', '私信用'],
    ['feishu_open_id', '飞书 open_id', 'ou_…'],
    ['note', '备注', '部门 / 职责'],
  ];
  return (
    <>
      <p className="muted section-intro">让它知道"张磊"是谁：在群里 @人需要手机号（飞书需要 open_id），私信需要对应平台的账号。关联了平台账号后，他在企业微信 / 钉钉 / 飞书里派的任务会归到他自己名下。不需要的可以不填。</p>
      <div className="ctable-wrap">
        <table className="ctable">
          <thead>
            <tr>
              {cols.map(([k, l]) => (
                <th key={l}>
                  {l}
                  {k === 'name' && <span className="req" aria-hidden="true">*</span>}
                </th>
              ))}
              <th>平台账号</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <ContactRow key={c.id} c={c} cols={cols} users={users} onSave={save} onDelete={async () => (await api.deleteContact(c.id), load())} />
            ))}
            <tr className="new">
              {cols.map(([k, , ph]) => (
                <td key={k}>
                  <input className={k === 'name' && draftErr ? 'invalid' : ''} value={(draft[k] as string) ?? ''} placeholder={ph} onChange={(e) => (setDraft({ ...draft, [k]: e.target.value }), k === 'name' && setDraftErr(''))} onKeyDown={(e) => e.key === 'Enter' && save(draft)} aria-label={k} required={k === 'name'} />
                </td>
              ))}
              <td>
                <UserSelect users={users} value={draft.user_id ?? ''} onChange={(v) => setDraft({ ...draft, user_id: v })} />
              </td>
              <td>
                <button className="btn-quiet sm" onClick={() => save(draft)}>
                  添加
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {draftErr && <p className="field-err" role="alert">{draftErr}</p>}
    </>
  );
}

function UserSelect({ users, value, onChange }: { users: UserView[]; value: string; onChange: (v: string) => void }) {
  return (
    <select className="cell-select" value={value} onChange={(e) => onChange(e.target.value)} aria-label="关联的平台账号">
      <option value="">不关联</option>
      {users.map((u) => (
        <option key={u.id} value={u.id}>
          {u.display_name}
        </option>
      ))}
    </select>
  );
}

function ContactRow({ c, cols, users, onSave, onDelete }: { c: ContactView; cols: [keyof ContactView, string, string][]; users: UserView[]; onSave: (c: Partial<ContactView>) => void; onDelete: () => void }) {
  const [v, setV] = useState(c);
  const dirty = JSON.stringify(v) !== JSON.stringify(c);
  return (
    <tr>
      {cols.map(([k]) => (
        <td key={k}>
          <input value={(v[k] as string) ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} onBlur={() => dirty && onSave(v)} aria-label={k} />
        </td>
      ))}
      <td>
        <UserSelect
          users={users}
          value={v.user_id ?? ''}
          onChange={(u) => {
            const nv = { ...v, user_id: u };
            setV(nv);
            onSave(nv);
          }}
        />
      </td>
      <td>
        <button className="link" onClick={() => confirm(`删除 ${c.name}？`) && onDelete()}>
          删除
        </button>
      </td>
    </tr>
  );
}

// ---------- 技能管理 ----------
function Skills({ list, reload }: { list: SkillView[]; reload: () => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <>
      <p className="muted section-intro">AI 成功探索完一个桌面或网页操作后，可以把它保存为参数化技能；之后同类任务直接按步骤回放，不调用看图模型，快且省费用。</p>
      {list.length === 0 ? (
        <p className="muted empty-line">还没有已保存的技能。让 AI 完成一次桌面或网页任务后，可以对它说“把刚才的流程保存成技能”。</p>
      ) : (
        <ul className="irows">
          {list.map((s) => (
            <li key={s.id} className={`irow ${s.enabled ? '' : 'off'}`}>
              <div className="irow-main">
                <div className="irow-title">
                  <strong>{s.name}</strong>
                  <span className="tag">{s.kind === 'desktop' ? '桌面技能' : '网页技能'}</span>
                  {s.target && <span className="tag">{s.target}</span>}
                  <span className="tag">v{s.version}</span>
                  {s.access === 'admin' && <span className="tag">仅管理员</span>}
                  {!s.enabled && <span className="tag">已停用</span>}
                </div>
                <small className="muted">{s.description}</small>
                <small className="muted">
                  共 {s.steps.length} 步
                  {s.params.length ? ` · 参数：${s.params.map((p) => p.name).join('、')}` : ''} · 运行 {s.runs} 次 · 失败 {s.fails} 次 · 自愈 {s.heals} 次
                </small>
                {openId === s.id && (
                  <ol className="ifm-steps" style={{ marginTop: 8 }}>
                    {s.steps.map((st, idx) => (
                      <li key={idx}>
                        {s.kind === 'desktop'
                          ? `${st.desc || st.act}${st.irreversible ? '（不可撤销）' : ''}`
                          : `${st.do} ${st.label || st.text || st.selector || st.url || ''} ${st.value ? `= ${st.value}` : ''}`.trim()}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <div className="irow-actions">
                <button className="btn-quiet sm" onClick={async () => (await api.setSkillAccess(s.id, s.access === 'admin' ? 'all' : 'admin'), reload())}>
                  {s.access === 'admin' ? '改为全员' : '仅管理员'}
                </button>
                <button className="btn-quiet sm" onClick={() => setOpenId(openId === s.id ? null : s.id)}>
                  {openId === s.id ? '收起步骤' : '查看步骤'}
                </button>
                <button className="link" onClick={async () => (await api.setSkillEnabled(s.id, !s.enabled), reload())}>
                  {s.enabled ? '停用' : '启用'}
                </button>
                <button className="link" onClick={async () => confirm(`删除技能「${s.name}」？`) && (await api.deleteSkill(s.id), reload())}>
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---------- 页面 ----------
const TABS = [
  ['channels', '发通知的群', 'bell'],
  ['apps', '在聊天软件里用', 'chat'],
  ['systems', '业务系统', 'globe'],
  ['nodes', '电脑', 'monitor'],
  ['skills', '技能', 'play'],
  ['contacts', '通讯录', 'users'],
] as const;

export function ConnectPage() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>(() => (new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab') as any) || (sessionStorage.getItem('zq-connect-tab') as any) || 'channels');
  const [items, setItems] = useState<IntegrationView[]>([]);
  const [nodes, setNodes] = useState<NodeView[]>([]);
  const [skills, setSkills] = useState<SkillView[]>([]);
  const reload = () => {
    api.integrations().then(setItems);
    api.nodes().then(setNodes);
    api.skills().then(setSkills).catch(() => {});
  };
  useEffect(reload, []);
  useEffect(() => {
    try {
      sessionStorage.setItem('zq-connect-tab', tab);
    } catch {}
    if (tab === 'nodes') {
      const t = setInterval(() => api.nodes().then(setNodes), 5000);
      return () => clearInterval(t);
    }
  }, [tab]);

  const count = (p: string) => items.filter((i) => i.type.startsWith(p)).length;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>连接</h1>
          <p className="lede">把它接到你们的群、聊天工具和业务系统上。接好之后，直接跟它说"发到项目群""在采购系统里查一下"就行。</p>
        </div>
      </header>
      <nav className="tabs" role="tablist">
        {TABS.map(([k, l, icon]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            <Icon name={icon} size={16} />
            {l}
            {k === 'channels' && count('bot.') > 0 && <span className="count">{count('bot.')}</span>}
            {k === 'apps' && count('app.') > 0 && <span className="count">{count('app.')}</span>}
            {k === 'systems' && count('conn.') > 0 && <span className="count">{count('conn.')}</span>}
            {k === 'nodes' && nodes.length > 0 && <span className="count">{nodes.length}</span>}
            {k === 'skills' && skills.length > 0 && <span className="count">{skills.length}</span>}
          </button>
        ))}
      </nav>
      <div className="tab-body">
        {tab === 'channels' && <Section kinds={BOTS} items={items.filter((i) => i.type.startsWith('bot.'))} nodes={nodes} reload={reload} empty="还没有添加群。添加后，它就能把结果、提醒发到群里，还能 @ 相关的人。" />}
        {tab === 'apps' && <Section kinds={APPS} items={items.filter((i) => i.type.startsWith('app.'))} nodes={nodes} reload={reload} empty="还没有接入聊天应用。接入后，大家在企业微信 / 钉钉 / 飞书里就能直接给它派任务、点确认。" />}
        {tab === 'systems' && (
          <>
            <Section kinds={SYSTEMS} items={items.filter((i) => i.type.startsWith('conn.'))} nodes={nodes} reload={reload} empty="还没有接入业务系统。" />
            <p className="muted hint-line">
              网页系统支持在平台服务器（需装 Playwright）或已连接的电脑浏览器（复用登录态，无需接入内网）中打开。
            </p>
          </>
        )}
        {tab === 'nodes' && <Nodes nodes={nodes} reload={reload} />}
        {tab === 'skills' && <Skills list={skills} reload={reload} />}
        {tab === 'contacts' && <Contacts />}
      </div>
    </div>
  );
}
