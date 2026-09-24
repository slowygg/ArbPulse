$ErrorActionPreference = 'Stop'
$taskName = 'ArbPulse'
$projectRoot = Split-Path -Parent $PSScriptRoot
$environmentFile = Join-Path $projectRoot '.env'
$watchdogScript = Join-Path $PSScriptRoot 'run-arbpulse-watchdog.ps1'

if (-not (Test-Path -LiteralPath $environmentFile)) {
    throw 'Local .env was not found. Configure ArbPulse before installing autostart.'
}
if (-not (Test-Path -LiteralPath $watchdogScript)) {
    throw "Watchdog script was not found: $watchdogScript"
}

function Get-LocalSetting([string]$Name) {
    $prefix = "$Name="
    $line = Get-Content -LiteralPath $environmentFile |
        Where-Object { $_.Trim().StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
        Select-Object -Last 1
    if ($null -eq $line) { return $null }
    return $line.Substring($line.IndexOf('=') + 1).Trim().Trim('"').Trim("'")
}

$paperMode = Get-LocalSetting 'ARBPULSE_PAPER_MODE'
$liveTrading = Get-LocalSetting 'ARBPULSE_LIVE_TRADING_ENABLED'
if ($paperMode -ne 'true' -or $liveTrading -eq 'true') {
    throw 'Autostart installation is allowed only when ARBPULSE_PAPER_MODE=true and ARBPULSE_LIVE_TRADING_ENABLED is not true.'
}

$powerShellExecutable = (Get-Command powershell.exe -ErrorAction Stop).Source
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdogScript`""
$action = New-ScheduledTaskAction -Execute $powerShellExecutable -Argument $arguments -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Keeps the local ArbPulse scanner running after Windows logon.' `
    -Force | Out-Null

Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 1
$task = Get-ScheduledTask -TaskName $taskName
Write-Host "ArbPulse autostart installed. Task state: $($task.State)" -ForegroundColor Green
Write-Host 'PAPER MODE remains required by the installer.' -ForegroundColor Yellow
