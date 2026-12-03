# 智能躯体

零安装的云端 Agent 平台：在网页上把任务交给它，它在云端的电脑上做完，你可以随时离开，需要拍板时它会来问你。

设计文档在 [`docs/`](docs/README.md)。

## 快速开始（Windows / macOS / Linux 通用）

**1. 安装 Node.js 22.13 或更高版本**（https://nodejs.org，选 LTS）。装好后在终端里确认：

```bash
node -v
```

**2. 在项目文件夹里安装依赖并启动**

```bash
cd D:\项目\智能躯体
npm install
npm start
```

**3. 打开浏览器访问 http://localhost:8787**

第一次打开先**创建管理员账号**。进去后默认是**演示模式**，不需要任何密钥，随便交代一件事就能完整体验一遍：任务在后台运行、工作日志、审批确认、文件交付、记忆。

**4. 接入真实模型**：左侧「设置」→ 选择模型 → 填写密钥 → 测试连接 → 保存。之后新交代的任务就由真实模型来做。

**用 Docker 部署**：`cp .env.example .env`，填好 `ADMIN_PASSWORD` 和 `ZQ_MASTER_KEY`，然后 `docker compose up -d`。详见 docs/07。

| 选项 | 需要填写 |
| --- | --- |
| Claude | Anthropic API 密钥 |
| 其他模型 | 接口地址 + 密钥 + 模型名（OpenAI 兼容接口，例如 DeepSeek、通义千问、Kimi、智谱，或本地的 vLLM / Ollama），模型需要支持工具调用 |

## 开发模式

```bash
npm run dev
```

修改前端代码会自动重新打包，修改后端代码会自动重启。浏览器刷新即可看到变化。

## 终端用户使用说明（需要安装吗？）

**普通用户和客户电脑都不需要安装 .NET 8 SDK、.NET 运行时或 Node.js。**

| 使用场景 | 用户电脑需要安装什么？ | 使用方式 |
| --- | --- | --- |
| **日常网页办公**（对话、查知识库、整理文件、对接 API、定时催办、群机器人） | **完全零安装** | 打开浏览器访问平台即可直接使用 |
| **操作客户本地桌面软件 / 访问内网**（如工单软件抄单入 ERP、财务客户端、本地微信） | **仅需拷贝单个 `ZhinengQuti.DesktopRunner.exe`**（已内置全部运行时） | 管理员在平台「连接 → 执行节点」创建节点并复制令牌，用户在目标 Windows 电脑直接运行该 `.exe` 即可连上 |

- **平台内置快速学习入口**：登录平台后，点击左侧导航栏 **「使用说明」**（`#/guide`），即可查看图文步骤、一键复制桌面端启动命令、核心功能速查（工单抽取、技能录制、知识库、记忆蒸馏、结构化催办、用量配额）及常见问题排障。后续新增功能也会统一沉淀在该说明模块中，方便新成员和客户 3 分钟上手。

## 原生 Windows 桌面执行节点（.NET 8 + FlaUI）

除基于 Node.js 的 `agents/desktop-node/` 外，项目还提供零临时脚本、零动态编译的原生 Windows 桌面端 `agents/desktop-runner/`，直接复用 `/api/node-agent/poll` 与 `/api/node-agent/result` 协议，适用于对杀毒软件/EDR 白名单和冷启动速度有要求的客户环境。

> **注意**：下面的 `.NET 8 SDK` **只需要在打包/构建机上安装一次**；打包出来的单文件 `ZhinengQuti.DesktopRunner.exe` 分发给客户后，客户电脑无需再安装任何开发环境或运行时。

**1. 安装 .NET 8 SDK（Windows）**

```powershell
winget install --id Microsoft.DotNet.SDK.8 --exact --accept-package-agreements --accept-source-agreements
```

安装完成后重启终端确认版本：

```powershell
dotnet --version
```

**2. 还原依赖并打包单文件 `.exe`**

如果首次使用 `dotnet` 且系统尚未配置 NuGet 源，先执行一次添加官方源（或在 `restore` 时加 `--source https://api.nuget.org/v3/index.json`）：

```powershell
dotnet nuget add source https://api.nuget.org/v3/index.json -n nuget.org
cd agents\desktop-runner
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true
```

打包产物位于：`agents\desktop-runner\bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\ZhinengQuti.DesktopRunner.exe`（目标电脑无需再安装 .NET 运行时）。

**3. 启动运行**

在网页端「连接 → 执行节点」创建桌面节点并获取令牌（`zqn_xxx`）后运行：

```powershell
.\agents\desktop-runner\bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\ZhinengQuti.DesktopRunner.exe `
  --server http://127.0.0.1:8787 `
  --token zqn_xxx `
  --allow http,ui,file,screenshot
```

也支持通过环境变量 `ZQ_SERVER`、`ZQ_NODE_TOKEN` 传参。详见 [agents/desktop-runner/README.md](agents/desktop-runner/README.md)。

> **运行提示**：
> - 截屏与 WinRT 离线 OCR 需要在**已解锁的 Windows 交互式桌面会话**中运行（锁屏或断开远程桌面时无法截取屏幕）；
> - 如果本机开启了全局 HTTP 代理且连接 `127.0.0.1` 本地平台，请先设置 `$env:NO_PROXY="127.0.0.1,localhost"`。

## 已实现的功能

- **任务在云端持续运行**：每条消息生成一个后台任务，关掉页面、断网、换设备都不影响；重新打开会自动补上错过的进度。
- **事件溯源与崩溃恢复**：每一步先写事件日志；服务意外退出后，任务会从中断处接着跑。
- **云端电脑**：每个任务有独立的工作区，可以执行命令、读写文件、交付文件。
- **工作日志**：Agent 做的每一步都用一句人话展示，点击可以展开详情。
- **审批**：高风险操作（对外发消息、有破坏性的命令）自动暂停，等你点"同意"才继续；拒绝后任务会询问怎么调整。
- **任务清单**：右侧面板实时显示进度和交付的文件。
- **持久化记忆与后台蒸馏**：说"记住：……"立即保存，任务结束后还会自动从用户消息中提炼新偏好并过滤敏感信息；在「记忆」页可查看、修改、删除或关闭。
- **组织知识库**：支持文档分块、中英文混合检索、按权限隔离与 `knowledge_search` 工具调用，前端「知识库」页统一管理。
- **审计日志**：每次工具调用和审批都有记录（`GET /api/audit`）。
- **模型可切换与用量配额**：演示模式、Claude、任意 OpenAI 兼容接口；支持 Token 用量统计、费用估算、成员月度配额熔断与前端「用量」看板。
- **沙箱安全**：环境变量白名单（命令看不到密钥）、禁止访问内网与云元数据、出口域名白名单代理与上网记录、超时结束进程树、工作区配额、快照与恢复、交付文件独立保存；Docker 模式加固（普通用户、去掉全部权限、只读根目录、资源上限、无外网内部网络）、空闲休眠自动唤醒、可切换 gVisor / Kata；远程沙箱驱动 + 沙箱代理程序。详见 [docs/05-沙箱安全说明.md](docs/05-沙箱安全说明.md)。
- **消息渠道与 IM 入口**：企业微信 / 钉钉 / 飞书群机器人与企业应用，支持直接派任务、收结果、卡片审批。
- **业务系统与桌面智能操作**：支持 API / OpenAPI 对接、网页自动化（含本地浏览器 CDP DOM 通道）、Windows 桌面视觉/UIA/WinRT 离线 OCR、屏幕模板缓存、多行表格 0-Token 聚类抽取、提交去重账本以及技能录制/回放与单步视觉自愈。
- **执行节点**：提供 Node.js 版（`agents/desktop-node/`）与原生 `.NET 8 + FlaUI` 单文件版（`agents/desktop-runner/`），代发内网请求、操作桌面软件、传文件、截屏。
- **定时任务与结构化催办**：到点自动做事；催办支持多对象、升级模板、主管升级、免打扰时段与每日防骚扰上限，完成后自动结束。
- **凭证保险库**：所有凭证及模型 API Key 均加密存储，AI 看不到明文。
- **账号与细粒度资源权限**：管理员 / 成员角色，任务与记忆按人隔离；连接器、机器人、桌面节点与技能均支持按 `all` / `admin` / 指定成员列表控制可见与调用权限。
- **附件**：对话里上传文件（按钮、拖拽、粘贴），任务重命名、删除、搜索。
- **私有化部署**：Dockerfile + docker-compose 一键部署。
- 详见 [docs/06-对接功能说明.md](docs/06-对接功能说明.md)、[docs/07-账号权限与部署.md](docs/07-账号权限与部署.md)。

## 目录结构

```text
apps/
  server/src/
    main.ts            启动入口（HTTP 服务 + 任务 worker）
    api.ts             REST 接口与 SSE 事件推送
    worker.ts          任务领取与租约
    agent/
      runtime.ts       Agent 主循环、从事件日志恢复、审批挂起与恢复
      models.ts        模型适配层（Claude / OpenAI 兼容 / 演示）
      tools.ts         工具注册表与风险等级
      prompt.ts        系统提示词
    sandbox/           云端电脑
      index.ts         驱动选择、空闲休眠、配额、快照
      local.ts         本机驱动（开发试用，不隔离）
      docker.ts        Docker 驱动（加固 + 出口代理 + 休眠唤醒）
      remote.ts        远程驱动（调用 sandbox-agent）
      policy.ts        环境变量白名单、路径限制、进程树超时
      egress.ts        出口白名单与上网记录
    net/safe-fetch.ts  防内网访问的网页抓取
    integrations/      群机器人、企业微信 / 钉钉 / 飞书应用
    connectors/        业务系统（接口 / 网页）
    nodes/             执行节点调度
    scheduler/         定时任务与催办
    auth.ts            访问密码与签名链接
    routes.ts          对接相关接口
    store/             存储（SQLite，可替换为 PostgreSQL）
  web/src/             前端（React）
packages/contracts/    前后端共享的类型定义
agents/
  desktop-node/        执行节点程序（Node.js 版，装在内网电脑 / Windows 电脑上）
  desktop-runner/      原生 Windows 桌面执行节点（.NET 8 + FlaUI，单文件免运行时）
  egress-proxy/        出口代理（域名白名单、防内网），Docker 模式下作为 zq-egress 容器运行
  sandbox-agent/       沙箱代理程序，部署在微虚拟机 / 独立虚拟机里，供远程驱动调用
scripts/               构建与开发脚本；scripts/tests 为沙箱安全测试
docs/                  设计文档
data/                  运行时数据（数据库、工作区），不进版本库
```

## 重要提醒

- **默认的云端电脑是"本机目录"模式**：命令直接在你这台电脑上执行，**没有隔离**，只适合自己开发和试用（界面左侧会一直显示提醒）。给别人用之前，请在 `.env` 里设置 `SANDBOX_DRIVER=docker`（需要先安装 Docker），对外服务再加 `SANDBOX_RUNTIME=runsc`，或使用远程沙箱。
- **第一次打开时会让你创建管理员账号**，之后都需要登录。要让外网访问（接入企业微信 / 钉钉 / 飞书）时，在 `.env` 里设置 `PUBLIC_URL`。
- 凭证主密钥在 `data/master.key`，请备份；丢失后已保存的密钥和密码需要重新填写。
- 运行全部测试：`npm test`（Docker 驱动部分用模拟命令检查参数；装好 Docker 后请按说明文档做一次真机验证）。
- 模型密钥保存在本地数据库 `data/zq.db` 里，请不要把 `data/` 文件夹发给别人。
- 配置项见 `.env.example`；复制为 `.env` 后修改即可。网页「设置」里保存的模型配置优先于 `.env`。

## 接下来

1. 在真实的企业微信 / 钉钉 / 飞书、Windows 桌面软件上实测（见对接功能说明第九节）
2. 多用户与权限（不同人看到不同的任务、能用不同的系统）
3. PostgreSQL / Redis 存储驱动、Firecracker 编排、私有化部署包
