#!/usr/bin/env node
// 智能躯体执行节点：装在内网电脑或装有桌面软件的 Windows 电脑上。纯 Node（≥18）、零依赖。
// 节点只"主动连出去"访问平台，不需要开放任何端口；平台下发的作业在本机执行后回传结果。
//
// 启动：
//   node node.mjs --server https://平台地址 --token zqn_xxx [--allow http,ui,file,screenshot] [--root D:\智能躯体文件] [--insecure]
//
// --allow    这台电脑允许平台做的事（默认 http,ui,file,screenshot；执行命令 shell 需要显式加上）
//              http        代发内网接口请求（平台访问不到的内网系统）
//              ui          操作桌面软件界面（Windows UI 自动化：找窗口、点按钮、填输入框、按快捷键）
//              file        取出 / 放入文件：--root 目录可读写；桌面、下载目录只读（例如读取桌面上的 Excel）
//              screenshot  截屏
//              shell       执行命令（PowerShell / bash），权限很大，请谨慎开启
// --root     文件读写的目录，默认是用户目录下的「智能躯体文件」
// --read     额外允许读取的目录，多个用分号隔开，例如 --read "D:\财务数据;E:\导出"
//            默认已包含「桌面」和「下载」；加 --no-desktop 可以不开放这两个目录
// --insecure 内网系统使用自签名证书时加上
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync as require_spawnSync } from 'node:child_process';

const VERSION = '1.6.0';
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, []),
);
const SERVER = String(args.server || process.env.ZQ_SERVER || '').replace(/\/$/, '');
const TOKEN = String(args.token || process.env.ZQ_NODE_TOKEN || '');
const ALLOW = String(args.allow || 'http,ui,file,screenshot,browser').split(',').map((s) => s.trim());
const ROOT = path.resolve(String(args.root || path.join(os.homedir(), '智能躯体文件')));
const IS_WIN = process.platform === 'win32';
if (args.insecure === 'true') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const SELF_TEST = args['self-test'] === 'true';
if (!SELF_TEST && (!SERVER || !TOKEN)) {
  console.error('用法：node node.mjs --server https://平台地址 --token zqn_xxx [--allow http,ui,file,screenshot] [--root 目录]');
  process.exit(1);
}
fs.mkdirSync(ROOT, { recursive: true });

// 可访问的目录：第一个可读写，其余只读。用「桌面/文件.xlsx」这样的路径访问
function specialFolder(name, fallbacks) {
  if (IS_WIN) {
    try {
      const r = require_spawnSync('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('${name}')`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const p = String(r.stdout || '').trim();
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return fallbacks.map((f) => path.join(os.homedir(), f)).find((p) => fs.existsSync(p));
}
const ROOTS = [{ name: path.basename(ROOT), dir: ROOT, write: true }];
if (args['no-desktop'] !== 'true') {
  const desk = specialFolder('Desktop', ['Desktop', 'OneDrive/Desktop', 'OneDrive/桌面', '桌面']);
  if (desk) ROOTS.push({ name: '桌面', dir: desk, write: false });
  const down = path.join(os.homedir(), 'Downloads');
  if (fs.existsSync(down)) ROOTS.push({ name: '下载', dir: down, write: false });
}
for (const d of String(args.read || '').split(';').map((s) => s.trim()).filter(Boolean)) {
  const dir = path.resolve(d);
  if (fs.existsSync(dir)) ROOTS.push({ name: path.basename(dir) || dir, dir, write: false });
  else console.error(`--read 目录不存在，已忽略：${dir}`);
}
// 平台侧的作业类型 → 本机 --allow 名称
const KIND_ALLOW = { http: 'http', shell: 'shell', ui: 'ui', file_put: 'file', file_get: 'file', screenshot: 'screenshot', browser: 'browser' };
const agentAllow = Object.entries(KIND_ALLOW)
  .filter(([, a]) => ALLOW.includes(a))
  .map(([k]) => k);

const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN'), ...a);

async function api(p, body) {
  const res = await fetch(SERVER + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(40_000),
  });
  if (res.status === 401) throw Object.assign(new Error('令牌无效：请在平台「连接 → 执行节点」里复制最新的启动命令'), { fatal: true });
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`平台返回 ${res.status}：${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// 解析路径："桌面/a.xlsx" → 桌面目录；绝对路径必须在允许的目录里；其他相对 --root
function inRoot(p, { write = false } = {}) {
  const raw = String(p || '').trim();
  const within = (r, full) => full === r.dir || full.startsWith(r.dir + path.sep);
  let root;
  let full;
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : '';
  if (abs && (/^([a-z]:[\\/]|\\\\)/i.test(raw) || ROOTS.some((r) => within(r, abs)))) {
    full = abs;
    root = ROOTS.find((r) => within(r, full));
  } else {
    const rel = raw.replace(/^[/\\]+/, '');
    const head = rel.split(/[/\\]/)[0];
    root = ROOTS.find((r) => r.name === head) ?? ROOTS[0];
    full = path.resolve(root.dir, root.name === head ? rel.slice(head.length).replace(/^[/\\]+/, '') : rel);
    if (!within(root, full)) root = undefined;
  }
  if (!root) throw new Error(`只能访问这些目录：${ROOTS.map((r) => `${r.name}（${r.dir}）`).join('、')}`);
  if (write && !root.write) throw new Error(`「${root.name}」只允许读取，文件只能放到 ${ROOTS[0].dir}`);
  return full;
}

function listDir(full) {
  const items = fs.readdirSync(full, { withFileTypes: true }).flatMap((e) => {
    try {
      const st = fs.statSync(path.join(full, e.name));
      return [{ name: e.name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs }];
    } catch {
      return [];
    }
  });
  items.sort((a, b) => Number(b.dir) - Number(a.dir) || b.mtime - a.mtime);
  const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const when = (t) => new Date(t).toLocaleString('zh-CN', { hour12: false }).slice(0, 16);
  return items.slice(0, 300).map((e) => (e.dir ? `${e.name}/` : `${e.name}　${size(e.size)}　${when(e.mtime)}`));
}

function run(cmd, argv, { timeoutMs = 120_000, input } = {}) {
  return new Promise((resolve) => {
    const outB = [];
    const errB = [];
    let err = '';
    // 中文 Windows 上 PowerShell 的报错是 GBK 编码，不是 UTF-8 时按 GBK 解码，免得变成乱码
    const decode = (bufs) => {
      const b = Buffer.concat(bufs);
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(b);
      } catch {
        try {
          return new TextDecoder('gbk').decode(b);
        } catch {
          return b.toString('utf8');
        }
      }
    };
    const child = spawn(cmd, argv, { windowsHide: true });
    const t = setTimeout(() => {
      try {
        if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else child.kill('SIGKILL');
      } catch {}
      err += '\n（超时，已结束）';
    }, timeoutMs);
    child.stdout.on('data', (d) => outB.push(d));
    child.stderr.on('data', (d) => errB.push(d));
    if (input) child.stdin.end(input);
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out: decode(outB), err: decode(errB) + err });
    });
    child.on('error', (e) => {
      clearTimeout(t);
      resolve({ code: -1, out: decode(outB), err: String(e) });
    });
  });
}

// PowerShell 脚本以 UTF-8 文件形式执行，参数也走 JSON 文件，避免中文和引号转义问题
async function powershell(script, data, timeoutMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zqn-'));
  const ps1 = path.join(dir, 's.ps1');
  const json = path.join(dir, 'a.json');
  fs.writeFileSync(ps1, '\ufeff' + script, 'utf8');
  fs.writeFileSync(json, JSON.stringify(data ?? {}), 'utf8');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ps1, json], { timeoutMs });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

// 我们自己最后一次界面操作结束的时间：用来区分"人在用电脑"和"我们在操作"
let lastOwnInput = 0;

// 屏幕顶部提示条："智能躯体正在操作……"。不抢焦点、不挡点击、不会被截进截图里
let bannerProc = null;
const BANNER_SCRIPT = String.raw`
param([string]$ArgsFile)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class ZqBan {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
}
"@
$req = Get-Content -Raw -Encoding UTF8 $ArgsFile | ConvertFrom-Json
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'
$f.BackColor = [System.Drawing.Color]::FromArgb(20, 83, 74); $f.Opacity = 0.92
$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = [string]$req.text; $lbl.ForeColor = [System.Drawing.Color]::White; $lbl.AutoSize = $true
$lbl.Font = New-Object System.Drawing.Font 'Microsoft YaHei UI', 10
$lbl.Padding = New-Object System.Windows.Forms.Padding 14, 7, 14, 7
$f.Controls.Add($lbl)
$f.Add_Shown({
  $h = $f.Handle
  $ex = [ZqBan]::GetWindowLong($h, -20)
  [ZqBan]::SetWindowLong($h, -20, $ex -bor 0x20 -bor 0x80 -bor 0x08000000) | Out-Null   # 点击穿透、不进任务栏、不抢焦点
  try { [ZqBan]::SetWindowDisplayAffinity($h, 0x11) | Out-Null } catch {}                # 不被截图截到
  $scr = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $f.Size = $lbl.PreferredSize
  $f.Location = New-Object System.Drawing.Point ([int]($scr.Left + ($scr.Width - $f.Width) / 2)), ($scr.Top + 6)
})
[System.Windows.Forms.Application]::Run($f)
`;
function banner(text) {
  if (bannerProc) {
    try {
      bannerProc.kill();
    } catch {}
    bannerProc = null;
  }
  if (!text) return '已隐藏提示条';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zqb-'));
  const ps1 = path.join(dir, 'b.ps1');
  const json = path.join(dir, 'a.json');
  fs.writeFileSync(ps1, '﻿' + BANNER_SCRIPT, 'utf8');
  fs.writeFileSync(json, JSON.stringify({ text: String(text).slice(0, 80) }), 'utf8');
  bannerProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-File', ps1, json], { stdio: 'ignore', windowsHide: true });
  bannerProc.on('exit', () => fs.rm(dir, { recursive: true, force: true }, () => {}));
  return '已显示提示条';
}
process.on('exit', () => bannerProc?.kill());

const UI_SCRIPT = String.raw`
param([string]$ArgsFile)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class ZqWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, int f, int e);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
# 按每块显示器各自的缩放取坐标（两块屏幕缩放不同时，坐标才对得上）
try { [ZqWin]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { [ZqWin]::SetProcessDPIAware() | Out-Null }
$A = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$Any = [System.Windows.Automation.Condition]::TrueCondition
$req = Get-Content -Raw -Encoding UTF8 $ArgsFile | ConvertFrom-Json
$root = $A::RootElement

function Desc($e) {
  $c = $e.Current; $r = $c.BoundingRectangle
  $v = $null
  try { $p = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $v = $p.Current.Value } catch {}
  [ordered]@{ name = $c.Name; type = $c.ControlType.ProgrammaticName -replace 'ControlType\.', ''; id = $c.AutomationId; enabled = $c.IsEnabled; value = $v; rect = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
}
function Find-Window($title) {
  if (-not $title) { throw '缺少窗口标题 window' }
  # 标题完全一样的优先；跳过节点程序自己的窗口
  # 只找看得见的窗口：藏到托盘里的窗口（例如微信）强行显示出来是黑屏，要用 launch 让程序自己把窗口调出来
  $wins = @($root.FindAll($Scope::Children, $Any) | Where-Object { $_.Current.Name -and $_.Current.Name -notlike '智能躯体执行节点*' -and $_.Current.Name -notlike '*node.mjs*' -and [ZqWin]::IsWindowVisible([IntPtr]$_.Current.NativeWindowHandle) })
  foreach ($w in $wins) { if ($w.Current.Name -eq $title) { return $w } }
  foreach ($w in $wins) { if ($w.Current.Name -like "*$title*") { return $w } }
  $names = ($wins | Select-Object -First 15 | ForEach-Object { $_.Current.Name }) -join '、'
  throw "没有找到标题包含「$title」的窗口（如果程序缩在任务栏右下角的托盘里，用 launch 的 app 参数再启动一次就会把窗口调出来）。现在打开的窗口有：$names"
}
function Find-El($win, $s) {
  $all = $win.FindAll($Scope::Descendants, $Any)
  $hits = @()
  foreach ($e in $all) {
    $c = $e.Current
    if ($s.id -and $c.AutomationId -ne $s.id) { continue }
    if ($s.name -and $c.Name -notlike "*$($s.name)*") { continue }
    if ($s.type -and ($c.ControlType.ProgrammaticName -notlike "*$($s.type)*")) { continue }
    $hits += $e
  }
  if ($hits.Count -eq 0) { throw "窗口里没有找到控件（名称：$($s.name) 编号：$($s.id) 类型：$($s.type)）" }
  $i = 0; if ($s.index) { $i = [int]$s.index }
  if ($i -ge $hits.Count) { throw "符合条件的控件只有 $($hits.Count) 个" }
  return $hits[$i]
}
# 切到窗口：最小化 / 藏到托盘的先恢复；按一下 Alt 绕过 Windows 的"不许抢前台"限制
function Focus-Win($w) {
  $h = [IntPtr]$w.Current.NativeWindowHandle
  # 只恢复最小化的窗口；不强行显示隐藏的窗口（那样会出现黑屏）
  if ([ZqWin]::IsIconic($h)) { [ZqWin]::ShowWindow($h, 9) | Out-Null }
  [ZqWin]::keybd_event(0x12, 0, 0, 0); [ZqWin]::keybd_event(0x12, 0, 2, 0)
  [ZqWin]::BringWindowToTop($h) | Out-Null
  [ZqWin]::SetForegroundWindow($h) | Out-Null
  Start-Sleep -Milliseconds 350
  if ([ZqWin]::GetForegroundWindow() -ne $h) { Start-Sleep -Milliseconds 300; [ZqWin]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 200 }
}
function Win-Rect($w) { $r = New-Object ZqWin+RECT; [ZqWin]::GetWindowRect([IntPtr]$w.Current.NativeWindowHandle, [ref]$r) | Out-Null; return $r }
# 打字、按键之前确认前台还是那个窗口（防止打到别的窗口里）
function Assert-Foreground($want) {
  if (-not $want) { return }
  $fg = [ZqWin]::GetForegroundWindow()
  $t = ''; try { $t = [System.Windows.Automation.AutomationElement]::FromHandle($fg).Current.Name } catch {}
  if ($t -notlike "*$want*") { throw "前台窗口变成了「$t」，不是「$want」，为了不打到别的窗口里，这一步没有执行" }
}

# 输入文字：走剪贴板粘贴，中文、符号都可靠（模拟按键打中文会受输入法影响）
function Type-Text([string]$text) {
  $old = $null; try { $old = [System.Windows.Forms.Clipboard]::GetDataObject() } catch {}
  [System.Windows.Forms.Clipboard]::SetText($text)
  Start-Sleep -Milliseconds 80
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 250
  if ($old) { try { [System.Windows.Forms.Clipboard]::SetDataObject($old, $true) } catch {} }
}
function Mouse-Click([int]$x, [int]$y, $s) {
  [ZqWin]::SetCursorPos($x, $y) | Out-Null; Start-Sleep -Milliseconds 80
  $down = 2; $up = 4; if ($s.button -eq 'right') { $down = 8; $up = 16 }
  $n = 1; if ($s.double) { $n = 2 }
  for ($k = 0; $k -lt $n; $k++) { [ZqWin]::mouse_event($down,0,0,0,0); [ZqWin]::mouse_event($up,0,0,0,0); Start-Sleep -Milliseconds 60 }
}
# 按名字找开始菜单里的快捷方式，例如 "微信"、"企业微信"
function Find-App($name) {
  $menus = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
  $desks = @([Environment]::GetFolderPath('Desktop'), "$env:PUBLIC\Desktop")
  $ok = { $_.BaseName -like "*$name*" -and $_.BaseName -notmatch '卸载|uninstall' }
  # 开始菜单里递归找，桌面只看第一层（桌面子文件夹可能很大）
  $hits = @(foreach ($d in $menus) { if (Test-Path $d) { Get-ChildItem -Path $d -Recurse -Include *.lnk,*.url -ErrorAction SilentlyContinue | Where-Object $ok } })
  if ($hits.Count -eq 0) { $hits = @(foreach ($d in $desks) { if (Test-Path $d) { Get-ChildItem -Path "$d\*" -Include *.lnk,*.url -ErrorAction SilentlyContinue | Where-Object $ok } }) }
  if ($hits.Count -eq 0) { throw "没有找到名为「$name」的程序（开始菜单和桌面上都没有它的快捷方式），请提供 exe 的完整路径" }
  return ($hits | Sort-Object { $_.BaseName.Length } | Select-Object -First 1).FullName
}

$results = @()
foreach ($s in $req.steps) {
  try {
    switch ($s.do) {
      'windows' { $results += ,@($root.FindAll($Scope::Children, $Any) | Where-Object { $_.Current.Name -and $_.Current.Name -notlike '智能躯体执行节点*' -and [ZqWin]::IsWindowVisible([IntPtr]$_.Current.NativeWindowHandle) } | ForEach-Object { [ordered]@{ title = $_.Current.Name; pid = $_.Current.ProcessId } }) }
      'launch' { $target = $s.path
        if (-not $target -and $s.app) { $target = Find-App $s.app }
        if (-not $target) { throw '缺少 path（程序路径）或 app（程序名称）' }
        if (-not (Test-Path $target) -and $target -notmatch '^[a-z]+:' -and $target -notmatch '[\\/]') {
          $cmd = Get-Command $target -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
          if ($cmd) { $target = $cmd.Source } else { $target = Find-App $target }
        }
        if (-not (Test-Path $target) -and $target -notmatch '^[a-z]+:(?![\\/])') { throw "程序不存在：$target。可以改用 app 参数按名称查找，例如 app: 微信" }
        # 已经在运行的程序不再启动第二次（例如微信再启动会弹出新的登录窗口）
        $exe = $target
        if ($target -like '*.lnk') { try { $exe = (New-Object -ComObject WScript.Shell).CreateShortcut($target).TargetPath } catch {} }
        $pname = [IO.Path]::GetFileNameWithoutExtension($exe)
        if ($pname -and (Get-Process -Name $pname -ErrorAction SilentlyContinue)) {
          $results += "「$pname」已经在运行，没有重复启动。窗口如果缩在托盘里，请让用户点一下托盘图标把它打开"
        } else {
          if ($s.args) { Start-Process -FilePath $target -ArgumentList $s.args } else { Start-Process -FilePath $target }
          $ws = 3; if ($s.wait_sec) { $ws = [int]$s.wait_sec }; Start-Sleep -Seconds $ws; $results += "已启动 $([IO.Path]::GetFileNameWithoutExtension($target))"
        } }
      'wait_window' { $to = 20; if ($s.timeout_sec) { $to = [int]$s.timeout_sec }; $deadline = (Get-Date).AddSeconds($to); $ok = $false
        while ((Get-Date) -lt $deadline) { try { Find-Window $s.window | Out-Null; $ok = $true; break } catch { Start-Sleep -Milliseconds 500 } }
        if (-not $ok) { throw "等待窗口「$($s.window)」超时" }; $results += '窗口已出现' }
      'inspect' { $w = Find-Window $s.window; $list = @(); $n = 0
        foreach ($e in $w.FindAll($Scope::Descendants, $Any)) { $c = $e.Current; if (-not $c.IsOffscreen -and ($c.Name -or $c.AutomationId)) { $list += Desc $e; $n++; if ($n -ge 250) { break } } }
        $results += ,@{ window = $w.Current.Name; controls = $list } }
      'focus' { Focus-Win (Find-Window $s.window); $results += '已切换到窗口' }
      'click' { $w = Find-Window $s.window; $e = Find-El $w $s; $done = $false
        try { $e.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $done = $true } catch {}
        if (-not $done) { try { $e.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); $done = $true } catch {} }
        if (-not $done) { try { $e.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); $done = $true } catch {} }
        if (-not $done) { Focus-Win $w; $r = $e.Current.BoundingRectangle; [ZqWin]::SetCursorPos([int]($r.X + $r.Width/2), [int]($r.Y + $r.Height/2)) | Out-Null; [ZqWin]::mouse_event(2,0,0,0,0); [ZqWin]::mouse_event(4,0,0,0,0) }
        Start-Sleep -Milliseconds 300; $results += "已点击「$($e.Current.Name)」" }
      'set_text' { $w = Find-Window $s.window; $e = Find-El $w $s
        try { $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue([string]$s.text) }
        catch { Focus-Win $w; $e.SetFocus(); [System.Windows.Forms.SendKeys]::SendWait('^a'); [System.Windows.Forms.Clipboard]::SetText([string]$s.text); [System.Windows.Forms.SendKeys]::SendWait('^v') }
        $results += '已填写' }
      'keys' { if ($s.window) { Focus-Win (Find-Window $s.window) }; Assert-Foreground $s.expect_foreground; [System.Windows.Forms.SendKeys]::SendWait([string]$s.keys); Start-Sleep -Milliseconds 300; $results += '已按键' }
      'type_text' { if ($s.window) { Focus-Win (Find-Window $s.window) }; Assert-Foreground $s.expect_foreground
        # 不替人输密码：光标在密码框里就拒绝
        try { $fe = [System.Windows.Automation.AutomationElement]::FocusedElement; if ($fe -and $fe.Current.IsPassword) { throw '光标在密码框里，不能替用户输入密码，请用户自己输入' } } catch [System.Management.Automation.RuntimeException] { throw } catch {}
        Type-Text ([string]$s.text); $results += "已输入「$([string]$s.text)」" }
      'scroll' { if ($null -ne $s.x) { [ZqWin]::SetCursorPos([int]$s.x, [int]$s.y) | Out-Null; Start-Sleep -Milliseconds 80 }
        $amt = 3; if ($s.amount) { $amt = [int]$s.amount }
        $delta = 120 * $amt; if ($s.direction -eq 'down') { $delta = -$delta }
        [ZqWin]::mouse_event(0x0800, 0, 0, $delta, 0); Start-Sleep -Milliseconds 400
        $results += "已滚动（$($s.direction) $amt）" }
      'click_at' { $ox = 0; $oy = 0
        if ($s.window) { $w = Find-Window $s.window; Focus-Win $w; $r = Win-Rect $w; $ox = $r.Left; $oy = $r.Top }
        Mouse-Click ($ox + [int]$s.x) ($oy + [int]$s.y) $s; Start-Sleep -Milliseconds 300
        $results += "已点击位置（$([int]$s.x), $([int]$s.y)）" }
      'read' { $w = Find-Window $s.window; if ($s.name -or $s.id -or $s.type) { $results += ,(Desc (Find-El $w $s)) } else { $results += ,(Desc $w) } }
      'sleep' { Start-Sleep -Milliseconds ([int]$s.ms); $results += '已等待' }
      default { throw "不支持的操作：$($s.do)" }
    }
  } catch {
    $results += ,@{ error = $_.Exception.Message; step = $s.do }
    break
  }
}
ConvertTo-Json -InputObject @($results) -Depth 6 -Compress
`;

const SHOT_SCRIPT = String.raw`
param([string]$ArgsFile)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class ZqShot {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
  public static uint IdleMs() { var li = new LASTINPUTINFO(); li.cbSize = (uint)Marshal.SizeOf(li); GetLastInputInfo(ref li); return (uint)Environment.TickCount - li.dwTime; }
  public static bool Locked() { var h = OpenInputDesktop(0, false, 0x0100); if (h == IntPtr.Zero) return true; CloseDesktop(h); return false; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, int f, int e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
try { [ZqShot]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { [ZqShot]::SetProcessDPIAware() | Out-Null }
$req = Get-Content -Raw -Encoding UTF8 $ArgsFile | ConvertFrom-Json
$A = [System.Windows.Automation.AutomationElement]
$rect = $null; $title = ''
if ($req.window) {
  $w = $null
  $wins = @($A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -and $_.Current.Name -notlike '智能躯体执行节点*' -and [ZqShot]::IsWindowVisible([IntPtr]$_.Current.NativeWindowHandle) })
  $w = $wins | Where-Object { $_.Current.Name -eq $req.window } | Select-Object -First 1
  if (-not $w) { $w = $wins | Where-Object { $_.Current.Name -like "*$($req.window)*" } | Select-Object -First 1 }
  if (-not $w) { throw "没有找到标题包含「$($req.window)」的窗口（可能缩在托盘里，用 launch 的 app 参数再启动一次把它调出来）" }
  $h = [IntPtr]$w.Current.NativeWindowHandle
  if ([ZqShot]::IsIconic($h)) { [ZqShot]::ShowWindow($h, 9) | Out-Null }
  [ZqShot]::keybd_event(0x12, 0, 0, 0); [ZqShot]::keybd_event(0x12, 0, 2, 0)
  [ZqShot]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 400
  $r = New-Object ZqShot+RECT; [ZqShot]::GetWindowRect($h, [ref]$r) | Out-Null
  $rect = [System.Drawing.Rectangle]::FromLTRB($r.Left, $r.Top, $r.Right, $r.Bottom); $title = $w.Current.Name
} elseif ($req.all) {
  $rect = [System.Windows.Forms.SystemInformation]::VirtualScreen
} else {
  # 默认截当前窗口所在的那块屏幕（多显示器时整块虚拟屏幕太宽，看不清）
  $fg = [ZqShot]::GetForegroundWindow()
  $rect = [System.Windows.Forms.Screen]::FromHandle($fg).Bounds
}
# 给操作员用：标出前台窗口里系统能识别的可点击元素，并列出所有打开的窗口
$marks = @(); $windows = @(); $fgTitle = ''
if ($req.marks) {
  $fgh = [ZqShot]::GetForegroundWindow()
  try { $fgTitle = $A::FromHandle($fgh).Current.Name } catch {}
  foreach ($e in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
    $n = $e.Current.Name
    if ($n -and $n -notlike '智能躯体执行节点*' -and [ZqShot]::IsWindowVisible([IntPtr]$e.Current.NativeWindowHandle)) { $windows += $n }
  }
  $kinds = @('Button','Edit','ComboBox','ListItem','MenuItem','TabItem','Hyperlink','CheckBox','RadioButton','TreeItem','DataItem','SplitButton','Document')
  try {
    $root = $A::FromHandle($fgh)
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $queue = New-Object System.Collections.Queue; $queue.Enqueue($root)
    $sw = [Diagnostics.Stopwatch]::StartNew(); $visited = 0; $seen = @{}
    while ($queue.Count -gt 0 -and $visited -lt 1500 -and $sw.ElapsedMilliseconds -lt 2500 -and $marks.Count -lt 60) {
      $e = $queue.Dequeue(); $visited++
      $c = $walker.GetFirstChild($e)
      while ($c -and $marks.Count -lt 60) {
        $cur = $c.Current
        $kind = $cur.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $b = $cur.BoundingRectangle
        if ($kinds -contains $kind -and -not $cur.IsOffscreen -and $b.Width -ge 6 -and $b.Height -ge 6 -and $b.Left -ge $rect.Left - 2 -and $b.Top -ge $rect.Top - 2 -and $b.Right -le $rect.Right + 2 -and $b.Bottom -le $rect.Bottom + 2) {
          $key = "$([int]$b.Left),$([int]$b.Top),$([int]$b.Width),$([int]$b.Height)"
          if (-not $seen.ContainsKey($key)) {
            $seen[$key] = 1
            $nm = [string]$cur.Name; if ($nm.Length -gt 40) { $nm = $nm.Substring(0, 40) }
            $marks += @{ id = $marks.Count + 1; name = $nm; type = $kind; left = [int]$b.Left; top = [int]$b.Top; width = [int]$b.Width; height = [int]$b.Height }
          }
        }
        $queue.Enqueue($c)
        $c = $walker.GetNextSibling($c)
      }
    }
  } catch {}
}
if ($rect.Width -lt 10 -or $rect.Height -lt 10) { throw '窗口太小或被最小化了，没法截图' }
$bmp = New-Object System.Drawing.Bitmap $rect.Width, $rect.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$printed = $false
if ($req.window) {
  # 直接让窗口把自己画到图片上：不受多显示器、缩放和遮挡影响
  $hdc = $g.GetHdc()
  try { $printed = [ZqShot]::PrintWindow($h, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
}
if (-not $printed) { $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size) }
# 检查是不是黑屏 / 一片空白（窗口被遮住、没画出来、被最小化时会这样）
$same = 0; $total = 0; $first = $null
for ($yy = 1; $yy -lt 12; $yy++) { for ($xx = 1; $xx -lt 12; $xx++) {
  $px = $bmp.GetPixel([int]($bmp.Width * $xx / 12), [int]($bmp.Height * $yy / 12)); $total++
  $v = [int]$px.R + [int]$px.G + [int]$px.B
  if ($null -eq $first) { $first = $v }
  if ([Math]::Abs($v - $first) -lt 12) { $same++ }
} }
$blank = ($same -eq $total)
# 画面指纹：缩成 32x18 的灰度图，平台用它比较前后两次画面变了多少
$sig = New-Object System.Text.StringBuilder
$small = New-Object System.Drawing.Bitmap 32, 18
$gs = [System.Drawing.Graphics]::FromImage($small); $gs.DrawImage($bmp, 0, 0, 32, 18)
for ($yy = 0; $yy -lt 18; $yy++) { for ($xx = 0; $xx -lt 32; $xx++) {
  $px = $small.GetPixel($xx, $yy)
  $v = [int][Math]::Min(15, [Math]::Floor(($px.R * 3 + $px.G * 6 + $px.B) / 160))
  [void]$sig.Append($v.ToString('x'))
} }
# 系统认字（Windows 自带的离线文字识别）
$texts = @()
if ($req.ocr) {
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' })[0]
    function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
    $mem = New-Object System.IO.MemoryStream
    $bmp.Save($mem, [System.Drawing.Imaging.ImageFormat]::Png)
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $dw = New-Object Windows.Storage.Streams.DataWriter $ras.GetOutputStreamAt(0)
    $dw.WriteBytes($mem.ToArray())
    $null = Await ($dw.StoreAsync()) ([uint32])
    $null = Await ($dw.FlushAsync()) ([bool])
    $ras.Seek(0)
    $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sb = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language 'zh-Hans-CN'))
    if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if ($engine) {
      $res = Await ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])
      foreach ($line in $res.Lines) {
        $l = 1e9; $t = 1e9; $r = -1e9; $b = -1e9
        foreach ($w in $line.Words) { $wr = $w.BoundingRect; $l = [Math]::Min($l, $wr.X); $t = [Math]::Min($t, $wr.Y); $r = [Math]::Max($r, $wr.X + $wr.Width); $b = [Math]::Max($b, $wr.Y + $wr.Height) }
        # 中文识别结果里字和字之间带空格，去掉
        $txt = ($line.Text -replace '(?<=[一-鿿])\s+(?=[一-鿿])', '')
        if ($txt.Trim()) { $texts += @{ text = $txt; left = [int]($rect.Left + $l); top = [int]($rect.Top + $t); width = [int]($r - $l); height = [int]($b - $t) } }
      }
    }
    $dw.Dispose(); $ras.Dispose(); $mem.Dispose()
  } catch { $texts = @(); $ocrError = $_.Exception.Message }
  # 认出来的文字也编上号（和控件重叠、名字一样的不重复编）
  foreach ($tx in $texts) {
    if ($marks.Count -ge 120) { break }
    $dup = $false
    foreach ($m in $marks) {
      $ix = [Math]::Max(0, [Math]::Min($m.left + $m.width, $tx.left + $tx.width) - [Math]::Max($m.left, $tx.left))
      $iy = [Math]::Max(0, [Math]::Min($m.top + $m.height, $tx.top + $tx.height) - [Math]::Max($m.top, $tx.top))
      if ($ix * $iy -gt 0.6 * $tx.width * $tx.height -and ([string]$m.name).Contains(([string]$tx.text).Trim())) { $dup = $true; break }
    }
    if (-not $dup -and $tx.width -ge 4 -and $tx.height -ge 4) {
      $nm = [string]$tx.text; if ($nm.Length -gt 40) { $nm = $nm.Substring(0, 40) }
      $marks += @{ id = $marks.Count + 1; name = $nm; type = 'Text'; left = $tx.left; top = $tx.top; width = $tx.width; height = $tx.height }
    }
  }
}
$out = $bmp
$max = [int]$req.max_width
if ($max -gt 0 -and $bmp.Width -gt $max) {
  $nh = [int]($bmp.Height * $max / $bmp.Width)
  $out = New-Object System.Drawing.Bitmap $max, $nh
  $g2 = [System.Drawing.Graphics]::FromImage($out)
  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g2.DrawImage($bmp, 0, 0, $max, $nh)
}
# 在截图上画出编号框（画在缩小后的图上，编号才看得清）：红框是控件，蓝框是认出来的文字
if ($marks.Count -gt 0) {
  $f = $out.Width / $rect.Width
  $gm = [System.Drawing.Graphics]::FromImage($out)
  $gm.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(230, 220, 38, 38)), 2
  $font = New-Object System.Drawing.Font 'Arial', 10, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $bg = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(235, 220, 38, 38))
  $penText = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(220, 37, 99, 235)), 1.5
  $bgText = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(235, 37, 99, 235))
  foreach ($m in $marks) {
    $x = ($m.left - $rect.Left) * $f; $y = ($m.top - $rect.Top) * $f
    $isText = $m.type -eq 'Text'
    $gm.DrawRectangle($(if ($isText) { $penText } else { $pen }), [float]$x, [float]$y, [float]($m.width * $f), [float]($m.height * $f))
    $label = [string]$m.id
    $sz = $gm.MeasureString($label, $font)
    $gm.FillRectangle($(if ($isText) { $bgText } else { $bg }), [float]$x, [float]([Math]::Max(0, $y - $sz.Height)), [float]$sz.Width, [float]$sz.Height)
    $gm.DrawString($label, $font, [System.Drawing.Brushes]::White, [float]$x, [float]([Math]::Max(0, $y - $sz.Height)))
  }
}
$ms = New-Object System.IO.MemoryStream
if ($req.format -eq 'jpeg') {
  $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $p = New-Object System.Drawing.Imaging.EncoderParameters 1
  $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]82)
  $out.Save($ms, $enc, $p)
} else { $out.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png) }
$meta = @{ left = $rect.Left; top = $rect.Top; width = $rect.Width; height = $rect.Height; image_width = $out.Width; image_height = $out.Height; window = $title; blank = $blank; marks = @($marks); windows = @($windows); foreground = $fgTitle; texts = @($texts); ocr_error = $ocrError; sig = $sig.ToString(); idle_ms = [ZqShot]::IdleMs(); locked = [ZqShot]::Locked() } | ConvertTo-Json -Compress -Depth 4
[Console]::Out.Write($meta + [char]10 + [Convert]::ToBase64String($ms.ToArray()))
`;

const handlers = {
  async http(p) {
    const res = await fetch(p.url, { method: p.method, headers: p.headers, body: p.body ? Buffer.from(p.body, 'base64') : undefined, redirect: 'follow', signal: AbortSignal.timeout(110_000) });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) throw new Error('响应超过 20 MB');
    return { status: res.status, headers: Object.fromEntries(res.headers), body: buf.toString('base64') };
  },
  async shell(p) {
    const r = IS_WIN
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${p.command}`], { timeoutMs: (p.timeout_sec ?? 120) * 1000 })
      : await run('bash', ['-lc', p.command], { timeoutMs: (p.timeout_sec ?? 120) * 1000 });
    return { exit_code: r.code, output: (r.out + (r.err ? `\n${r.err}` : '')).slice(-20000) };
  },
  async ui(p) {
    if (!IS_WIN) throw new Error('界面操作目前只支持 Windows');
    // 屏幕顶部的提示条（在 JS 里处理，不走界面脚本）
    if (p.steps?.length === 1 && p.steps[0].do === 'banner') return { steps: [banner(p.steps[0].text)] };
    if (p.selftest) return runSelfTest();
    const r = await powershell(UI_SCRIPT, { steps: p.steps }, (p.timeout_sec ?? 90) * 1000).finally(() => (lastOwnInput = Date.now()));
    if (r.code !== 0 && !r.out.trim()) throw new Error(r.err.slice(0, 2000) || '界面操作失败');
    try {
      return { steps: JSON.parse(r.out.trim()) };
    } catch {
      return { raw: r.out.slice(0, 5000), error: r.err.slice(0, 2000) };
    }
  },
  async file_put(p) {
    const full = inRoot(p.path, { write: true });
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.from(p.data, 'base64'));
    return { path: full, size: fs.statSync(full).size };
  },
  async file_get(p) {
    if (!String(p.path || '').trim() || /^[/\\.]+$/.test(String(p.path).trim()))
      return { dir: true, entries: ROOTS.map((r) => `${r.name}/　${r.write ? '可读写' : '只读'}　${r.dir}`) };
    const full = inRoot(p.path);
    if (!fs.existsSync(full)) {
      const dir = fs.existsSync(path.dirname(full)) ? fs.readdirSync(path.dirname(full)).slice(0, 50) : [];
      throw new Error(`文件不存在：${full}。同目录下有：${dir.join('、') || '（空）'}`);
    }
    if (fs.statSync(full).isDirectory()) return { dir: true, entries: listDir(full) };
    const buf = fs.readFileSync(full);
    if (buf.length > 20 * 1024 * 1024) throw new Error('文件超过 20 MB');
    return { name: path.basename(full), data: buf.toString('base64'), size: buf.length };
  },
  async screenshot(p = {}) {
    if (!IS_WIN) throw new Error('截屏目前只支持 Windows');
    const r = await powershell(SHOT_SCRIPT, { window: p.window, all: p.all, max_width: p.max_width, format: p.format, marks: p.marks, ocr: p.ocr }, 45_000);
    if (p.window) lastOwnInput = Date.now(); // 截某个窗口时会把它切到前面（按了一下 Alt），不能算成有人在用电脑
    const out = r.out.trim();
    const nl = out.indexOf('\n');
    if (nl < 0) throw new Error(`截屏失败：${(r.err || '没有输出').replace(/\s+/g, ' ').trim().slice(0, 600)}`);
    const meta = JSON.parse(out.slice(0, nl));
    const data = out.slice(nl + 1).trim();
    // 有人在用电脑：最近一次鼠标键盘动作发生在我们自己的上一个界面操作结束之后（两个时间都按这台电脑的时钟算）
    const sinceOwn = Date.now() - lastOwnInput;
    const user_active = lastOwnInput > 0 && typeof meta.idle_ms === 'number' && meta.idle_ms + 500 < sinceOwn;
    return { ...meta, user_active, format: p.format === 'jpeg' ? 'jpeg' : 'png', data, png: p.format === 'jpeg' ? undefined : data };
  },
  async browser(p = {}) {
    return runBrowserJob(p);
  },
};

// ---------- 本机浏览器 DOM 通道（CDP，零依赖，复用 Node 内置 WebSocket） ----------
const CDP_PORT = Number(process.env.ZQ_CDP_PORT || 9333);
const CDP_BASE = `http://127.0.0.1:${CDP_PORT}`;

function findBrowserExe() {
  const cands = IS_WIN
    ? [
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return cands.find((f) => f && fs.existsSync(f));
}

async function ensureCdpBrowser(startUrl) {
  const check = async () => {
    try {
      const r = await fetch(`${CDP_BASE}/json/version`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (await check()) return;
  const exe = findBrowserExe();
  if (!exe) throw new Error('这台电脑上没有找到 Edge 或 Chrome 浏览器，无法启动浏览器通道');
  const profileDir = path.join(IS_WIN ? (process.env.LOCALAPPDATA || os.homedir()) : os.homedir(), 'ZhinengQuti', 'browser');
  fs.mkdirSync(profileDir, { recursive: true });
  spawn(exe, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', startUrl || 'about:blank'], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (await check()) return;
  }
  throw new Error(`启动浏览器超时（端口 ${CDP_PORT} 无响应），请确认本机可以打开 Edge / Chrome`);
}

function hostAllowed(urlStr, allowedHosts) {
  try {
    const u = new URL(urlStr);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    return allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

async function openCdpClient(wsUrl) {
  if (typeof WebSocket !== 'function') throw new Error('当前 Node 版本不支持内置 WebSocket，请升级到 Node 22+');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}, timeoutMs = 30_000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} 超时`));
            }, timeoutMs);
            pending.set(id, { res, rej, t });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          for (const p of pending.values()) {
            clearTimeout(p.t);
            p.rej(new Error('CDP 连接已关闭'));
          }
          pending.clear();
          try {
            ws.close();
          } catch {}
        },
      });
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('连接浏览器调试端口失败'));
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.t);
        if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.res(msg.result);
      }
    });
  });
}

async function runBrowserJob(p) {
  const allowed = Array.isArray(p.allowed_hosts) ? p.allowed_hosts : [];
  if (!p.start_url || !hostAllowed(p.start_url, allowed)) throw new Error('start_url 不在允许的域名列表里');
  await ensureCdpBrowser(p.start_url);
  const targets = await (await fetch(`${CDP_BASE}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  let page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && hostAllowed(t.url, allowed));
  let needGotoStart = false;
  if (!page) {
    const created = await fetch(`${CDP_BASE}/json/new?${encodeURIComponent(p.start_url)}`, { method: 'PUT', signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (created?.ok) page = await created.json();
    else {
      page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      needGotoStart = true;
    }
  }
  if (!page?.webSocketDebuggerUrl) throw new Error('没有找到可用的浏览器标签页');

  const cdp = await openCdpClient(page.webSocketDebuggerUrl);
  const evalJs = async (expression, awaitPromise = true) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本执行失败';
      throw new Error(String(msg).split('\n')[0].replace(/^Error:\s*/, ''));
    }
    return r.result?.value;
  };
  const navigateTo = async (url) => {
    if (!hostAllowed(url, allowed)) throw new Error(`禁止跳转到白名单以外的网址：${url}`);
    await cdp.send('Page.navigate', { url });
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const ready = await evalJs('document.readyState', false).catch(() => '');
      if (ready === 'complete' || ready === 'interactive') break;
    }
    await new Promise((r) => setTimeout(r, 400));
  };

  const results = [];
  let failed = false;
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('DOM.enable').catch(() => {});
    if (needGotoStart || !hostAllowed(page.url, allowed)) await navigateTo(p.start_url);
    if (p.lib) await evalJs(p.lib, false);

    for (const st of p.steps ?? []) {
      try {
        if (st.op === 'navigate') {
          await navigateTo(st.url);
          if (p.lib) await evalJs(p.lib, false);
          results.push({ stepIndex: st.stepIndex, label: '跳转', value: '已打开' });
        } else if (st.op === 'eval') {
          if (p.lib) await evalJs(p.lib, false);
          const val = await evalJs(st.expr, true);
          if (st.settle) await evalJs('window.__zq && window.__zq.domQuiet ? window.__zq.domQuiet(5000) : true', true).catch(() => {});
          results.push({ stepIndex: st.stepIndex, label: st.label, value: val });
        } else if (st.op === 'key') {
          const k = String(st.key || 'Enter');
          const keyCode = k === 'Enter' ? 13 : k === 'Tab' ? 9 : k === 'Escape' ? 27 : 0;
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, windowsVirtualKeyCode: keyCode, text: k === 'Enter' ? '\r' : '' });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: keyCode });
          if (st.settle) await evalJs('window.__zq && window.__zq.domQuiet ? window.__zq.domQuiet(5000) : true', true).catch(() => {});
          results.push({ stepIndex: st.stepIndex, label: st.label, value: `已按 ${k}` });
        } else if (st.op === 'screenshot') {
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          results.push({ stepIndex: st.stepIndex, name: st.name, screenshot: shot.data });
        } else if (st.op === 'upload') {
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-up-'));
          const fp = path.join(tmpDir, path.basename(st.filename || 'file'));
          fs.writeFileSync(fp, Buffer.from(st.data, 'base64'));
          try {
            const doc = await cdp.send('DOM.getDocument', { depth: 1 });
            const found = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: st.selector || 'input[type=file]' });
            if (!found?.nodeId) throw new Error(`没有找到上传控件 ${st.selector || 'input[type=file]'}`);
            await cdp.send('DOM.setFileInputFiles', { nodeId: found.nodeId, files: [fp] });
            results.push({ stepIndex: st.stepIndex, label: st.label, value: `已选择文件 ${path.basename(fp)}` });
          } finally {
            setTimeout(() => fs.rm(tmpDir, { recursive: true, force: true }, () => {}), 15_000).unref?.();
          }
        }
      } catch (e) {
        failed = true;
        results.push({ stepIndex: st.stepIndex, label: st.label, error: e.message });
        break;
      }
    }
    if (p.lib) await evalJs(p.lib, false).catch(() => {});
    const snapshot = await evalJs('window.__zq ? window.__zq.snapshot(2500) : { title: document.title, url: location.href }', false).catch(() => null);
    return { results, failed, snapshot };
  } finally {
    cdp.close();
  }
}

// ---------- 自检：在这台电脑上把"看、认字、动手、核对"各跑一遍 ----------
// 网页上点「电脑自检」会通过 ui 作业（selftest: true）调用；命令行 --self-test 也用它
async function runSelfTest(say = () => {}) {
  const checks = [];
  const images = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s).replace(/[\s，,。.!！?？:：]/g, '').toLowerCase();
  const check = async (key, name, fn) => {
    say(`· ${name} …… `);
    try {
      const detail = await fn();
      checks.push({ key, name, ok: true, detail });
      say('通过\n');
    } catch (e) {
      checks.push({ key, name, ok: false, detail: e.message });
      say(`没通过：${e.message}\n`);
    }
  };
  if (!IS_WIN) return { version: VERSION, checks: [{ key: 'os', name: '系统', ok: false, detail: '电脑操作目前只支持 Windows' }], images };
  await check('see', '看屏幕、认字', async () => {
    const s = await handlers.screenshot({ marks: true, ocr: true, max_width: 1400, format: 'jpeg' });
    images.see = s.data;
    const texts = s.texts ?? [];
    const controls = (s.marks ?? []).filter((m) => m.type !== 'Text').length;
    const info = `屏幕 ${s.width}×${s.height}，认出文字 ${texts.length} 处、按钮和输入框 ${controls} 个；例如：${texts.slice(0, 6).map((t) => t.text).join(' / ') || '（无）'}`;
    if (s.blank) throw new Error(`截到的是一片纯色，屏幕可能锁定或休眠了。${info}`);
    if (!texts.length) throw new Error(`认不出屏幕上的字（${s.ocr_error || '这台电脑没有中文文字识别'}）。请打开 Windows 设置 → 时间和语言 → 语言和区域 → 中文 → 语言选项，安装"光学字符识别"后再试。`);
    return info;
  });
  await check('banner', '操作时的提示条', async () => {
    banner('智能躯体自检：操作时屏幕顶部会显示这样的提示');
    await sleep(2500);
    banner('');
    return '已在屏幕顶部显示 2.5 秒';
  });
  await check('type', '打字并核对', async () => {
    const tmp = path.join(os.tmpdir(), '智能躯体自检.txt');
    fs.writeFileSync(tmp, '');
    spawn('notepad.exe', [tmp], { detached: true, stdio: 'ignore' }).unref();
    await sleep(2500);
    const words = `智能躯体自检 ABC${String(Date.now()).slice(-4)}`;
    const r = await handlers.ui({ steps: [{ do: 'focus', window: '智能躯体自检' }, { do: 'type_text', text: words, expect_foreground: '智能躯体自检' }] });
    const err = (r.steps ?? []).find((x) => x && typeof x === 'object' && x.error);
    if (err) throw new Error(err.error);
    await sleep(800);
    const s = await handlers.screenshot({ ocr: true, max_width: 1400, format: 'jpeg' });
    images.type = s.data;
    const all = (s.texts ?? []).map((t) => norm(t.text)).join('|');
    // 关掉自检用的记事本：它打开的是我们自己的临时文件，先保存再关，不会弹"是否保存"
    await handlers.ui({ steps: [{ do: 'focus', window: '智能躯体自检' }, { do: 'keys', keys: '^s', expect_foreground: '智能躯体自检' }, { do: 'sleep', ms: 500 }, { do: 'keys', keys: '^w', expect_foreground: '智能躯体自检' }] }).catch(() => {});
    if (!all.includes(norm(words).slice(0, 8))) throw new Error(`打了字，但在屏幕上没认出「${words}」`);
    return `在记事本里打出「${words}」，并从屏幕上认了出来`;
  });
  await check('guard', '不在别的窗口里乱打字', async () => {
    const r = await handlers.ui({ steps: [{ do: 'type_text', text: '不应该出现的字', expect_foreground: '一个不存在的窗口' }] });
    const err = (r.steps ?? []).find((x) => x && typeof x === 'object' && x.error);
    if (!err || !String(err.error).includes('前台窗口')) throw new Error('没有拦住');
    return '前台窗口不对时拒绝打字';
  });
  await check('yield', '你一动鼠标就让开', async () => {
    await handlers.ui({ steps: [{ do: 'sleep', ms: 200 }] });
    banner('智能躯体自检：请现在动一下鼠标');
    say('\n  请在 6 秒内动一下鼠标 ……');
    await sleep(6000);
    banner('');
    const s = await handlers.screenshot({ format: 'jpeg', max_width: 400 });
    if (!s.user_active) throw new Error('没有检测到你动鼠标（如果刚才没动，可以忽略这一项）');
    return '检测到你动了鼠标，操作中会马上暂停';
  });
  return { version: VERSION, checks, images };
}

async function selfTest() {
  const out = path.resolve(String(args.out || path.join(process.cwd(), 'data', 'selftest')));
  fs.mkdirSync(out, { recursive: true });
  console.log(`智能躯体电脑自检 v${VERSION}（过程中先不要动鼠标键盘，最后一项会提示你动一下）\n`);
  const r = await runSelfTest((t) => process.stdout.write(t));
  for (const [k, v] of Object.entries(r.images)) fs.writeFileSync(path.join(out, `${k}.jpg`), Buffer.from(v, 'base64'));
  const okN = r.checks.filter((c) => c.ok).length;
  const md = [`# 智能躯体电脑自检报告`, ``, `- 版本：${VERSION}`, `- 时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`, `- 系统：${os.release()}，${os.hostname()}`, `- 结果：${okN} / ${r.checks.length} 项通过`, ``, ...r.checks.map((c) => `## ${c.ok ? '✅' : '❌'} ${c.name}\n\n${c.detail}\n`)].join('\n');
  fs.writeFileSync(path.join(out, 'report.md'), md);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ version: VERSION, time: new Date().toISOString(), os: os.release(), checks: r.checks }, null, 2));
  console.log(`\n${okN} / ${r.checks.length} 项通过。报告和截图在：${out}`);
  process.exit(0);
}
if (SELF_TEST) await selfTest();

let backoff = 1000;
log(`智能躯体执行节点 v${VERSION} 已启动`);
log(`平台：${SERVER}`);
log(`允许：${ALLOW.join('、')}`);
log(`文件目录：${ROOTS.map((r) => `${r.name}${r.write ? '' : '（只读）'} ${r.dir}`).join('；')}`);
for (;;) {
  try {
    const job = await api('/api/node-agent/poll', { hostname: os.hostname(), platform: `${process.platform}-${os.release()}`, version: VERSION, agent_allow: agentAllow });
    backoff = 1000;
    if (!job) continue;
    log(`收到作业 ${job.kind}（${job.id}）`);
    let ok = true;
    let result;
    try {
      if (!agentAllow.includes(job.kind)) throw new Error(`这台电脑没有允许「${job.kind}」，启动时用 --allow 开启`);
      result = await handlers[job.kind](job.payload);
    } catch (e) {
      ok = false;
      result = { error: e.message };
    }
    await api('/api/node-agent/result', { job_id: job.id, ok, result });
    log(`作业完成 ${ok ? '✓' : '✗ ' + result.error}`);
  } catch (e) {
    if (e.fatal) {
      console.error(e.message);
      process.exit(1);
    }
    log(`连接平台失败：${e.message}，${backoff / 1000} 秒后重试`);
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, 30_000);
  }
}
