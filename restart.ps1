# Restart the assistant and record the reason in data/restart-reason.json; the chat shows it after startup.
# The chat window is part of the app, so a separate WMI process does the kill/start and launches via explorer (no elevation).
#   powershell -File restart.ps1 -Reason "what changed" [-Delay 20]
param([string]$Reason = 'no reason given', [int]$Delay = 20)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$obj = @{ reason = $Reason; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $here 'data\restart-reason.json'), $obj, (New-Object Text.UTF8Encoding($false)))
$job = @"
Start-Sleep $Delay
Get-CimInstance Win32_Process | Where-Object { `$_.Name -eq 'electron.exe' -and `$_.CommandLine -match 'volt-pet' } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep 3
Start-Process explorer.exe -ArgumentList '$here\start.vbs'
"@
$tmp = Join-Path $env:TEMP 'volt-restart-job.ps1'
Set-Content -Path $tmp -Value $job -Encoding UTF8
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$tmp`"" }
"перезапуск через $Delay с, причина: $Reason (код $($r.ReturnValue))"
