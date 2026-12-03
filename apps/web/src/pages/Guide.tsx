import { useState } from 'react';
import { useMe } from '../lib/me.ts';
import { Icon } from '../components/Icon.tsx';

type Tab = 'quickstart' | 'desktop' | 'features' | 'faq';

type FeatureCard = {
  title: string;
  tag: string;
  summary: string;
  example: string;
  href?: string;
  adminOnly?: boolean;
};

const FEATURES: FeatureCard[] = [
  {
    title: '桌面工单抽取 → 自动录入网页 ERP',
    tag: '桌面 + 浏览器',
    summary: '无需接入客户后台接口：先用本地桌面端读屏/离线 OCR 抽取工单字段或整张表格，再通过本地浏览器 DOM 通道自动填写到网页版 ERP，提交前会查重并请你确认。',
    example: '示例指令：“打开桌面上的工单系统，把今天待处理的工单抽取出来，按单号去重后填到 ERP 报单页，提交前先让我确认。”',
    href: '#/connect?tab=nodes',
    adminOnly: true,
  },
  {
    title: '技能录制与回放（越用越快、越省 Token）',
    tag: '自动化提效',
    summary: '把经常重复的桌面或网页操作保存为固定技能；下次执行时自动按步骤回放，只对变化界面做单步视觉自愈，大幅降低成本并提高准确率。',
    example: '示例指令：“把刚才这套抄单入库流程保存成技能，下次直接按单号执行。”',
    href: '#/connect?tab=skills',
    adminOnly: true,
  },
  {
    title: '组织知识库（制度 / 手册自动检索）',
    tag: '知识管理',
    summary: '上传公司报销标准、操作手册、话术规范后，AI 在回答或填表时会自动检索你权限范围内的文档片段，减少口径偏差。',
    example: '示例指令：“按公司差旅报销制度，帮我核对这张发票能不能报销。”',
    href: '#/knowledge',
  },
  {
    title: '长期记忆与自动提炼',
    tag: '个性化',
    summary: '说“记住：……”会立即记住；任务结束后系统也会在后台自动从你的要求里提炼常用偏好（自动过滤密码、令牌等敏感信息），可在「记忆」页随时修改或关闭。',
    example: '示例指令：“记住：以后每周五的周报都按‘已完成 / 风险 / 下周计划’三段整理。”',
    href: '#/memory',
  },
  {
    title: '定时任务与结构化自动催办',
    tag: '定时调度',
    summary: '支持按日/周自动执行任务；催办计划支持多对象、逐次升级话术、超时升级主管、免打扰时段与每日防骚扰上限，确认完成后自动停止催办。',
    example: '示例指令：“每天下午 5 点提醒研发群提交日报，连续两次未提交就通知主管。”',
    href: '#/schedules',
  },
  {
    title: 'Token 用量看板与资源级权限隔离',
    tag: '企业管控',
    summary: '实时统计每次任务的 Token 消耗与预估费用，可为每位成员设置月度配额上限；连接器、机器人、桌面节点和技能均支持按全员 / 仅管理员 / 指定成员控制权限。',
    example: '在「用量」页查看当月消耗，在「连接」页为每个系统或桌面节点分配可见成员。',
    href: '#/usage',
  },
];

const FAQS: { q: string; a: string }[] = [
  {
    q: '普通用户或客户电脑需要安装 .NET 8 SDK 或 Node.js 吗？',
    a: '不需要。只使用网页版时零安装；即便需要让 AI 操作客户电脑上的本地桌面软件，客户也只需拿到打包好的单个 ZhinengQuti.DesktopRunner.exe 并填入平台地址和节点令牌即可直接运行，无需安装任何开发环境或运行时。',
  },
  {
    q: '高风险操作（发群消息、提交 ERP 表单、删除数据）会误操作吗？',
    a: '不会。所有对外发送、写入或不可逆步骤都会自动暂停，在界面或飞书/企微/钉钉里展示完整内容，等你点击「同意」后才真正执行。',
  },
  {
    q: '桌面端提示「无法截取屏幕」或「句柄无效」怎么办？',
    a: 'Windows 截屏和 WinRT 离线 OCR 需要在已解锁的交互式桌面会话中运行。如果电脑锁屏、远程桌面（RDP）最小化或断开连接，系统会停止渲染桌面画面，请保持桌面处于已解锁状态后再重试。',
  },
  {
    q: '客户电脑开了全局代理，连本地平台 127.0.0.1 报 400 怎么处理？',
    a: '启动桌面端前先在 PowerShell 执行 $env:NO_PROXY="127.0.0.1,localhost"，即可让本机地址绕过代理直连。',
  },
  {
    q: '关闭浏览器或电脑休眠，正在运行的云端任务会中断吗？',
    a: '不会。云端任务在服务端持续运行并记录完整事件日志，随时重新打开网页都能无缝续看进度和交付文件。',
  },
];

export function GuidePage() {
  const admin = useMe().user.role === 'admin';
  const [tab, setTab] = useState<Tab>('quickstart');
  const [copied, setCopied] = useState('');

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
  const runnerCmd = `.\\ZhinengQuti.DesktopRunner.exe --server ${origin} --token <你的节点令牌> --allow http,ui,file,screenshot`;

  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(''), 1800);
    } catch {
      // ignore clipboard denial
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>使用说明与快速学习</h1>
          <p className="lede">3 分钟上手智能躯体：包含零安装网页使用、原生 Windows 桌面端接入步骤、核心功能速查与常见问题。</p>
        </div>
        <a className="btn-primary" href="#/">
          <Icon name="plus" size={16} />
          去交代一个任务
        </a>
      </header>

      <div className="tabs" role="tablist" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 20 }}>
        {(
          [
            ['quickstart', '快速上手'],
            ['desktop', 'Windows 桌面端（免装环境）'],
            ['features', '核心功能速查'],
            ['faq', '常见问题 FAQ'],
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            className={tab === k ? 'btn-primary' : 'btn-ghost'}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'quickstart' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <section className="card" style={{ padding: 20 }}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>一、谁需要安装软件？</h2>
            <ul style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.8 }}>
              <li>
                <strong>纯网页办公（90% 场景）</strong>：查资料、整理表格、检索知识库、对接有 API 的系统、定时催办、收发群通知——<strong>完全零安装</strong>，打开浏览器即可使用。
              </li>
              <li>
                <strong>操作本机桌面软件 / 访问内网</strong>：需要让 AI 操作客户电脑上的工单软件、财务客户端或内网网页时，只需在该 Windows 电脑上运行单个 <code>ZhinengQuti.DesktopRunner.exe</code>，<strong>不需要安装 .NET 或 Node.js</strong>。
              </li>
            </ul>
          </section>

          <section className="card" style={{ padding: 20 }}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>二、4 步完成第一个任务</h2>
            <ol style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.9 }}>
              <li>
                <strong>选好模型</strong>：{admin ? <a href="#/settings">前往「设置」</a> : '联系管理员在「设置」中'}配置好真实模型（Claude / DeepSeek / 通义千问等），或先用演示模式体验完整流程。
              </li>
              <li>
                <strong>直接用自然语言交代任务</strong>：点击左侧「交代新任务」，像给同事派活一样说清目标、输入文件（支持拖拽/粘贴）和期望产出。
              </li>
              <li>
                <strong>过程透明 + 高风险审批</strong>：工作日志会实时用人话汇报每一步；遇到发消息、提交表单等高风险动作会自动停下来等你点「同意」。
              </li>
              <li>
                <strong>沉淀复用</strong>：常用规则放进 <a href="#/knowledge">「知识库」</a>，个人习惯存进 <a href="#/memory">「记忆」</a>，重复周期活交给 <a href="#/schedules">「定时」</a>。
              </li>
            </ol>
          </section>
        </div>
      )}

      {tab === 'desktop' && (
        <div style={{ display: 'grid', gap: 14 }}>
          <section className="card" style={{ padding: 20 }}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>客户端免装环境运行（推荐原生 .NET 单文件版）</h2>
            <p className="muted" style={{ marginTop: 6 }}>
              原生桌面端 <code>ZhinengQuti.DesktopRunner.exe</code> 采用自包含单文件打包，已内置全部运行时与离线 OCR / UIA 能力，<strong>客户电脑无需安装 .NET SDK 或 Node.js</strong>，无临时 PowerShell 脚本，更易通过企业杀毒/EDR 白名单。
            </p>
            <ol style={{ margin: '12px 0 0', paddingLeft: 20, lineHeight: 1.9 }}>
              <li>
                <strong>在平台创建桌面节点</strong>：管理员打开 {admin ? <a href="#/connect?tab=nodes">「连接 → 执行节点」</a> : '「连接 → 执行节点」'}，新建节点并复制生成的节点令牌（<code>zqn_xxx</code>）。
              </li>
              <li>
                <strong>把单文件发给目标 Windows 电脑</strong>：将打包好的 <code>ZhinengQuti.DesktopRunner.exe</code> 复制到需要被操作的 Windows 10/11 电脑上。
              </li>
              <li>
                <strong>启动连接平台</strong>：在目标电脑的 PowerShell / 终端中执行下面命令（把 <code>&lt;你的节点令牌&gt;</code> 换成刚复制的令牌）：
              </li>
            </ol>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, background: 'var(--bg-subtle, rgba(127,127,127,0.08))', padding: '10px 12px', borderRadius: 8 }}>
              <code style={{ flex: 1, fontSize: 13, wordBreak: 'break-all' }}>{runnerCmd}</code>
              <button className="btn-ghost" onClick={() => copy(runnerCmd, 'run')}>
                <Icon name={copied === 'run' ? 'check' : 'copy'} size={15} />
                {copied === 'run' ? '已复制' : '复制'}
              </button>
            </div>
            <p className="muted" style={{ marginTop: 10, fontSize: 13 }}>
              也支持环境变量方式启动：设置 <code>ZQ_SERVER</code> 与 <code>ZQ_NODE_TOKEN</code> 后直接双击或运行 exe。连接成功后，左侧导航栏会亮起绿色「电脑已连上」。
            </p>
          </section>

          <section className="card" style={{ padding: 20 }}>
            <h2 style={{ marginTop: 0, fontSize: 17 }}>使用桌面端时的 3 个注意点</h2>
            <ul style={{ margin: '10px 0 0', paddingLeft: 20, lineHeight: 1.8 }}>
              <li>
                <strong>保持桌面已解锁</strong>：截屏、UI 控件识别和离线 OCR 需要在已解锁的交互式桌面下运行；锁屏或断开远程桌面时无法截屏。
              </li>
              <li>
                <strong>人工接管随时生效</strong>：AI 操作电脑期间如果你主动移动鼠标或敲键盘，系统会感知到人工介入并避让。
              </li>
              <li>
                <strong>按需开放能力</strong>：通过 <code>--allow</code> 参数可精确限制节点权限，例如只允许 <code>ui,screenshot</code>（仅操作桌面）或仅允许 <code>http</code>（仅代发内网请求）。
              </li>
            </ul>
          </section>
        </div>
      )}

      {tab === 'features' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 14 }}>
          {FEATURES.map((f) => (
            <article key={f.title} className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 15 }}>{f.title}</strong>
                <span className="pill" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{f.tag}</span>
              </div>
              <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65 }}>{f.summary}</p>
              <p className="muted" style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55 }}>{f.example}</p>
              {f.href && (!f.adminOnly || admin) && (
                <div style={{ marginTop: 'auto', paddingTop: 6 }}>
                  <a href={f.href} style={{ fontSize: 13 }}>
                    立即体验 →
                  </a>
                </div>
              )}
            </article>
          ))}
        </div>
      )}

      {tab === 'faq' && (
        <div style={{ display: 'grid', gap: 12 }}>
          {FAQS.map((item) => (
            <section key={item.q} className="card" style={{ padding: 18 }}>
              <strong style={{ display: 'block', marginBottom: 6, fontSize: 15 }}>{item.q}</strong>
              <p className="muted" style={{ margin: 0, lineHeight: 1.7, fontSize: 13.5 }}>{item.a}</p>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
