param(
    [string]$ShortcutPath = (Join-Path ([Environment]::GetFolderPath('Desktop')) "AI-期末学习中心.lnk"),
    [string]$TargetPath = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "启动AI期末冲刺工作台.bat"),
    [string]$WorkingDirectory = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
    [string]$IconLocation = ((Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "app\assets\study-hub.ico") + ",0"),
    [string]$Description = "AI 期末冲刺工作台（FSRS-5 间隔重复 / 离线 KaTeX / 模拟考 / 错题本）"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $TargetPath)) {
    throw "Launcher target not found: $TargetPath"
}

$iconFile = ($IconLocation -split ",")[0]
if (-not (Test-Path -LiteralPath $iconFile)) {
    throw "Icon file not found: $iconFile"
}

$shortcutDir = Split-Path -Parent $ShortcutPath
if ($shortcutDir -and -not (Test-Path -LiteralPath $shortcutDir)) {
    New-Item -ItemType Directory -Force -Path $shortcutDir | Out-Null
}

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($ShortcutPath)
$lnk.TargetPath = $TargetPath
$lnk.Arguments = ""
$lnk.WorkingDirectory = $WorkingDirectory
$lnk.IconLocation = $IconLocation
$lnk.Description = $Description
$lnk.WindowStyle = 7
$lnk.Save()

# Read back to verify
$verify = $shell.CreateShortcut($ShortcutPath)
[pscustomobject]@{
    Ok               = $true
    ShortcutPath     = $verify.FullName
    TargetPath       = $verify.TargetPath
    WorkingDirectory = $verify.WorkingDirectory
    IconLocation     = $verify.IconLocation
    Description      = $verify.Description
    WindowStyle      = $verify.WindowStyle
} | ConvertTo-Json -Depth 2