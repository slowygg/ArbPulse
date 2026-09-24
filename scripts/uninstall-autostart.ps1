$ErrorActionPreference = 'Stop'
$taskName = 'ArbPulse'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if ($null -eq $task) {
    Write-Host 'ArbPulse autostart is not installed.' -ForegroundColor Yellow
    exit 0
}

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
Write-Host 'ArbPulse autostart was removed.' -ForegroundColor Green
