# 智能躯体 · 原生 Windows 桌面执行节点（.NET 8 + FlaUI）

本项目是架构文档第十二节规划的原生 `Desktop Runner`，用于替代 `agents/desktop-node/node.mjs` 的临时 PowerShell + `Add-Type` 动态编译方案，彻底解决杀毒软件/EDR 误杀和冷启动性能问题。

## 核心特点
- **100% 兼容现有平台协议**：直接复用 `/api/node-agent/poll` 与 `/api/node-agent/result`，服务端零改动即可接入；
- **零临时脚本、零动态编译**：所有 Win32 P/Invoke、FlaUI (UIA3) 控件树枚举与 WinRT 离线 OCR 全部静态编译进单个可执行文件；
- **支持代码签名**：发布后可直接用企业 EV / OV 证书签名，满足政企客户内网安全软件白名单要求。

## 安装 .NET 8 SDK（仅构建机需要）

目标运行机器不需要安装 .NET 运行时，仅编译打包机器需要 .NET 8 SDK：

```powershell
winget install --id Microsoft.DotNet.SDK.8 --exact --accept-package-agreements --accept-source-agreements
```

若系统首次使用 `dotnet` 且未配置 NuGet 源，先添加官方源：

```powershell
dotnet nuget add source https://api.nuget.org/v3/index.json -n nuget.org
```

## 构建与发布

```powershell
cd agents\desktop-runner
dotnet restore --source https://api.nuget.org/v3/index.json
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true --no-restore
```

产物位于：`bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\ZhinengQuti.DesktopRunner.exe`

## 代码签名（正式对外交付建议）

```powershell
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f your-cert.pfx /p <password> ZhinengQuti.DesktopRunner.exe
```

## 启动方式

```powershell
.\bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\ZhinengQuti.DesktopRunner.exe --server http://127.0.0.1:8787 --token zqn_xxx --allow http,ui,file,screenshot
```

也支持通过环境变量传入：`ZQ_SERVER`（平台地址）、`ZQ_NODE_TOKEN`（节点令牌）。

## 运行注意事项

- 截屏、UIA 控件枚举与 WinRT 离线 OCR 需在**已解锁的 Windows 交互式桌面会话**中运行（锁屏、断开 RDP 或后台非交互式服务下无法截取屏幕）；
- 若本机开启了系统全局代理且需连接本地平台（`127.0.0.1`），启动前请设置 `$env:NO_PROXY="127.0.0.1,localhost"`。
