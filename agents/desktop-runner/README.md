# 智能躯体 · 原生 Windows 桌面执行节点（.NET 8 + FlaUI）

本项目是架构文档第十二节规划的原生 `Desktop Runner`，用于替代 `agents/desktop-node/node.mjs` 的临时 PowerShell + `Add-Type` 动态编译方案，彻底解决杀毒软件/EDR 误杀和冷启动性能问题。

## 核心特点
- **100% 兼容现有平台协议**：直接复用 `/api/node-agent/poll` 与 `/api/node-agent/result`，服务端零改动即可接入；
- **零临时脚本、零动态编译**：所有 Win32 P/Invoke、FlaUI (UIA3) 控件树枚举与 WinRT 离线 OCR 全部静态编译进单个可执行文件；
- **支持代码签名**：发布后可直接用企业 EV / OV 证书签名，满足政企客户内网安全软件白名单要求。

## 构建与发布（需要 .NET 8 SDK）

```powershell
cd agents\desktop-runner
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true
```

产物位于：`bin\Release\net8.0-windows10.0.19041.0\win-x64\publish\ZhinengQuti.DesktopRunner.exe`

## 代码签名（正式对外交付建议）

```powershell
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f your-cert.pfx /p <password> ZhinengQuti.DesktopRunner.exe
```

## 启动方式

```powershell
.\ZhinengQuti.DesktopRunner.exe --server http://127.0.0.1:8787 --token zqn_xxx --allow http,ui,file,screenshot
```
