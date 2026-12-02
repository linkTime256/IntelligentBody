# 智能躯体托盘程序：在后台启动平台，右下角放一个图标；双击图标或菜单「打开」就打开网页
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$name = '智能躯体'

# 端口：.env 里的 PORT，默认 8787
$port = 8787
$envFile = Join-Path $Root '.env'
if (Test-Path $envFile) { foreach ($l in Get-Content $envFile -Encoding UTF8) { if ($l -match '^\s*PORT\s*=\s*"?(\d+)') { $port = [int]$Matches[1] } } }
$url = "http://127.0.0.1:$port/"

# 只运行一份：已经在运行就直接打开网页
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\ZhinengQutiTray', [ref]$created)
if (-not $created) { Start-Process $url; exit }

$logDir = Join-Path $Root 'data\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
function Healthy { try { return ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "${url}api/health").StatusCode -eq 200) } catch { return $false } }

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { [System.Windows.Forms.MessageBox]::Show('没有找到 Node.js，请先安装 Node.js 22 或更新版本（https://nodejs.org/zh-cn）。', $name) | Out-Null; exit 1 }

$script:proc = $null
$script:restarts = 0
function Start-Server {
  # 先把网页打包一次（一两秒），保证用的是最新版
  Start-Process -FilePath $node -ArgumentList 'scripts/build-web.mjs' -WorkingDirectory $Root -WindowStyle Hidden -Wait -RedirectStandardOutput (Join-Path $logDir 'build.log') -RedirectStandardError (Join-Path $logDir 'build.err.log') | Out-Null
  $script:proc = Start-Process -FilePath $node -ArgumentList '--import', 'tsx', 'apps/server/src/main.ts' -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'server.log') -RedirectStandardError (Join-Path $logDir 'server.err.log')
}
function Stop-Server {
  if ($script:proc -and -not $script:proc.HasExited) { & taskkill.exe /pid $script:proc.Id /T /F | Out-Null }
  $script:proc = $null
}
function Wait-Ready([int]$sec) { for ($i = 0; $i -lt $sec * 2; $i++) { if (Healthy) { return $true }; Start-Sleep -Milliseconds 500 }; return $false }

# 托盘图标
$icoFile = Join-Path $PSScriptRoot 'zq.ico'
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $(if (Test-Path $icoFile) { New-Object System.Drawing.Icon $icoFile } else { [System.Drawing.SystemIcons]::Application })
$tray.Text = "$name · 正在启动"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('打开智能躯体'); $open.Font = New-Object System.Drawing.Font $open.Font, ([System.Drawing.FontStyle]::Bold)
$check = $menu.Items.Add('电脑自检')
[void]$menu.Items.Add('-')
$auto = New-Object System.Windows.Forms.ToolStripMenuItem '开机自动启动'
$startupLink = Join-Path ([Environment]::GetFolderPath('Startup')) "$name.lnk"
$auto.Checked = Test-Path $startupLink
[void]$menu.Items.Add($auto)
$logs = $menu.Items.Add('打开日志文件夹')
$restart = $menu.Items.Add('重新启动')
[void]$menu.Items.Add('-')
$quit = $menu.Items.Add('退出')
$tray.ContextMenuStrip = $menu

$open.Add_Click({ Start-Process $url })
$tray.Add_DoubleClick({ Start-Process $url })
$check.Add_Click({ Start-Process "${url}#/setup" })
$logs.Add_Click({ Start-Process $logDir })
$auto.Add_Click({
  if (Test-Path $startupLink) { Remove-Item $startupLink -Force; $auto.Checked = $false }
  else {
    $sh = New-Object -ComObject WScript.Shell
    $s = $sh.CreateShortcut($startupLink)
    $s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $s.Arguments = '"' + (Join-Path $PSScriptRoot 'start.vbs') + '" /quiet'
    $s.WorkingDirectory = $Root
    if (Test-Path $icoFile) { $s.IconLocation = $icoFile }
    $s.Save(); $auto.Checked = $true
  }
})
$restart.Add_Click({
  $tray.Text = "$name · 正在重新启动"
  Stop-Server; Start-Server
  if (Wait-Ready 60) { $tray.Text = "$name · 运行中"; $tray.ShowBalloonTip(3000, $name, '已重新启动', 'Info') }
  else { $tray.ShowBalloonTip(5000, $name, '重新启动失败，请打开日志文件夹看看', 'Error') }
})
$quit.Add_Click({
  Stop-Server
  $tray.Visible = $false; $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

# 启动：已经有人启动了平台（比如用命令行）就直接用
if (-not (Healthy)) {
  if (-not $Quiet) { $tray.ShowBalloonTip(3000, $name, '正在启动，马上就好……', 'Info') }
  Start-Server
  if (-not (Wait-Ready 90)) {
    $tray.Text = "$name · 启动失败"
    $tray.ShowBalloonTip(8000, $name, '启动失败。右键这个图标 → 打开日志文件夹，把 server.err.log 发给技术支持。', 'Error')
  }
}
if (Healthy) {
  $tray.Text = "$name · 运行中"
  if (-not $Quiet) { Start-Process $url }
}

# 平台意外退出时自动拉起来
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({
  if ($script:proc -and $script:proc.HasExited) {
    $script:restarts++
    if ($script:restarts -le 5) {
      $tray.Text = "$name · 正在恢复"
      Start-Server
      if (Wait-Ready 60) { $tray.Text = "$name · 运行中" }
    } else {
      $script:proc = $null
      $tray.Text = "$name · 已停止"
      $tray.ShowBalloonTip(8000, $name, '反复意外退出，已停止。请打开日志文件夹看看。', 'Error')
    }
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run()
$mutex.ReleaseMutex()
