$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot '.env'

if (-not (Test-Path -LiteralPath $envPath)) {
  Copy-Item -LiteralPath (Join-Path $projectRoot '.env.example') -Destination $envPath
}

Write-Host 'ArbPulse - independent odds sources setup' -ForegroundColor Cyan
Write-Host 'Do not send API keys in chat. Inputs below are hidden. Press Enter to skip a source.' -ForegroundColor Yellow

function Read-HiddenValue([string]$prompt) {
  $secureValue = Read-Host $prompt -AsSecureString
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim() }
  finally {
    if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    $secureValue.Dispose()
  }
}

$pulseScoreKey = Read-HiddenValue 'PulseScore key'
$oddsApiIoKey = Read-HiddenValue 'Odds-API.io key'
$esportsOddsKey = Read-HiddenValue 'EsportsOdds key'
if (-not $pulseScoreKey -and -not $oddsApiIoKey -and -not $esportsOddsKey) {
  throw 'No key was entered. Nothing was changed.'
}
if ($esportsOddsKey -and $esportsOddsKey -notmatch '^eo_live_[0-9a-fA-F]{48}$') {
  throw 'EsportsOdds key format is invalid.'
}

$values = [ordered]@{}
if ($pulseScoreKey) { $values.PULSESCORE_API_KEY = $pulseScoreKey }
if ($oddsApiIoKey) { $values.ODDS_API_IO_KEY = $oddsApiIoKey }
if ($esportsOddsKey) { $values.ESPORTS_ODDS_API_KEY = $esportsOddsKey }
$values.ARBPULSE_PAPER_MODE = 'true'
$values.ARBPULSE_LIVE_TRADING_ENABLED = 'false'

$lines = [Collections.Generic.List[string]](Get-Content -LiteralPath $envPath)
foreach ($entry in $values.GetEnumerator()) {
  $prefix = "$($entry.Key)="
  $index = -1
  for ($lineIndex = 0; $lineIndex -lt $lines.Count; $lineIndex++) {
    if ($lines[$lineIndex].StartsWith($prefix, [StringComparison]::Ordinal)) { $index = $lineIndex; break }
  }
  $line = "$prefix$($entry.Value)"
  if ($index -ge 0) { $lines[$index] = $line } else { $lines.Add($line) }
}
Set-Content -LiteralPath $envPath -Value $lines -Encoding utf8
$pulseScoreKey = $null
$oddsApiIoKey = $null
$esportsOddsKey = $null
Write-Host 'Done. Keys were saved locally; PAPER MODE remains enabled. Restart ArbPulse.' -ForegroundColor Green
