param(
  [string[]]$Times = @("08:30", "18:30"),
  [switch]$Uninstall
)

$TaskName = "FeishuAIRadar"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RunnerPath = Join-Path $ProjectDir "run_silent.ps1"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "已卸载定时任务: $TaskName" -ForegroundColor Yellow
  exit 0
}

# 生成静默运行脚本：自动继承当前 Windows 系统代理（若已开启），并调用 Node 24 原生代理支持
$RunnerCode = @'
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectDir
try {
  $reg = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
  if ($reg -and $reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
    $proxy = $reg.ProxyServer
    if ($proxy -notmatch '^https?://') { $proxy = "http://$proxy" }
    $env:HTTP_PROXY = $proxy
    $env:HTTPS_PROXY = $proxy
  }
} catch {}
$env:NODE_USE_ENV_PROXY = "1"
$LogFile = Join-Path $ProjectDir "radar.log"
& node --use-env-proxy (Join-Path $ProjectDir "radar.mjs") *>> $LogFile
'@
Set-Content -Path $RunnerPath -Value $RunnerCode -Encoding UTF8

$Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerPath`"" -WorkingDirectory $ProjectDir
$Triggers = @()
foreach ($t in $Times) {
  $Triggers += New-ScheduledTaskTrigger -Daily -At $t
}
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Triggers -Settings $Settings -Force | Out-Null
Write-Host "✅ 已创建 Windows 定时任务 [$TaskName]" -ForegroundColor Green
Write-Host "   每天推送时间: $($Times -join ', ')"
Write-Host "   运行日志位置: $(Join-Path $ProjectDir 'radar.log')"
Write-Host "   如需取消，执行: .\setup_schedule.ps1 -Uninstall"
