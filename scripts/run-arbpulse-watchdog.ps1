param(
    [int]$HealthPollSeconds = 15
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$entryPoint = Join-Path $projectRoot 'app\main.js'
$logDirectory = Join-Path $projectRoot 'data\logs'
$stdoutLog = Join-Path $logDirectory 'arbpulse.out.log'
$stderrLog = Join-Path $logDirectory 'arbpulse.err.log'
$supervisorLog = Join-Path $logDirectory 'watchdog.log'
$healthUrl = 'http://localhost:8787/api/health'

if (-not (Test-Path -LiteralPath $entryPoint)) {
    throw "ArbPulse entry point was not found: $entryPoint"
}

$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null

function Write-WatchdogLog([string]$Message) {
    $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -LiteralPath $supervisorLog -Value "[$timestamp] $Message" -Encoding UTF8
}

function Test-ArbPulseHealth {
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $scanHung = $health.runtime.refreshInFlight -and $health.runtime.lastRefreshStartedAt -and ($nowMs - $health.runtime.lastRefreshStartedAt -gt 180000)
        return ($health.status -eq 'ok' -and -not $scanHung)
    }
    catch {
        return $false
    }
}

Write-WatchdogLog "Watchdog started in PAPER-safe mode."
$env:ARBPULSE_PAPER_MODE = 'true'
$env:ARBPULSE_LIVE_TRADING_ENABLED = 'false'
$env:ARBPULSE_AUTO_EXECUTION = 'false'

while ($true) {
    if (Test-ArbPulseHealth) {
        Start-Sleep -Seconds $HealthPollSeconds
        continue
    }

    Write-WatchdogLog 'Health check failed; starting ArbPulse.'
    try {
        $process = Start-Process `
            -FilePath $nodeExecutable `
            -ArgumentList @('"' + $entryPoint + '"') `
            -WorkingDirectory $projectRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $stdoutLog `
            -RedirectStandardError $stderrLog `
            -PassThru
        $failedChecks = 0
        while (-not $process.WaitForExit($HealthPollSeconds * 1000)) {
            if (Test-ArbPulseHealth) { $failedChecks = 0 }
            else { $failedChecks += 1 }
            if ($failedChecks -ge 3) {
                # Only stop the child created here, never an unrelated process on the port.
                Write-WatchdogLog 'Owned server failed three health checks; restarting.'
                $process.Kill()
                $process.WaitForExit(5000) | Out-Null
                break
            }
        }
        Write-WatchdogLog "ArbPulse exited with code $($process.ExitCode); retrying in 5 seconds."
    }
    catch {
        Write-WatchdogLog "Failed to start ArbPulse: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds 5
}
