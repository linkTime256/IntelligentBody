# 安装智能躯体：生成图标，在桌面和开始菜单放快捷方式。-Uninstall 则删掉这些快捷方式。
param([string]$Root, [switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path $Root).Path
$here = Join-Path $Root 'desktop\windows'
$name = '智能躯体'
$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
$startup = [Environment]::GetFolderPath('Startup')
$links = @((Join-Path $desktop "$name.lnk"), (Join-Path $programs "$name.lnk"), (Join-Path $startup "$name.lnk"))

if ($Uninstall) {
  foreach ($l in $links) { if (Test-Path $l) { Remove-Item $l -Force } }
  Write-Host '  已删除桌面、开始菜单和开机启动里的「智能躯体」。程序文件和数据都还在。'
  exit 0
}

# 图标：深绿色圆角方块 + 白色"躯"字，存成 ico（里面放 png，Windows 7 以后都支持）
Add-Type -AssemblyName System.Drawing
$ico = Join-Path $here 'zq.ico'
$bmp = New-Object System.Drawing.Bitmap 256, 256
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 56
$path.AddArc(8, 8, $r, $r, 180, 90); $path.AddArc(248 - $r, 8, $r, $r, 270, 90)
$path.AddArc(248 - $r, 248 - $r, $r, $r, 0, 90); $path.AddArc(8, 248 - $r, $r, $r, 90, 90); $path.CloseFigure()
$g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(20, 83, 74))), $path)
$font = New-Object System.Drawing.Font 'Microsoft YaHei UI', 120, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
$fmt = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
$g.DrawString('躯', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 6, 256, 256), $fmt)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$png = $ms.ToArray()
$fs = [System.IO.File]::Create($ico)
$w = New-Object System.IO.BinaryWriter $fs
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]1)
$w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0)
$w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]$png.Length); $w.Write([UInt32]22)
$w.Write($png); $w.Close()

# 快捷方式：用 wscript 打开 start.vbs（不弹黑窗口）
$sh = New-Object -ComObject WScript.Shell
foreach ($l in $links[0..1]) {
  $s = $sh.CreateShortcut($l)
  $s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $s.Arguments = '"' + (Join-Path $here 'start.vbs') + '"'
  $s.WorkingDirectory = $Root
  $s.IconLocation = $ico
  $s.Description = '智能躯体：你说一句话，它在你电脑上把事做完'
  $s.Save()
}
Write-Host '  已在桌面和开始菜单放好「智能躯体」。'
