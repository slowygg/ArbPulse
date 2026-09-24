$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot '.env'

if (-not (Test-Path -LiteralPath $envPath)) {
  Copy-Item -LiteralPath (Join-Path $projectRoot '.env.example') -Destination $envPath
}

Write-Host 'ArbPulse - Polymarket Google/Magic setup' -ForegroundColor Cyan
Write-Host 'Do not send the private key in chat. The key input below is hidden.' -ForegroundColor Yellow
$wallet = (Read-Host 'Public Profile Wallet (0x...)').Trim()
if ($wallet -notmatch '^0x[0-9a-fA-F]{40}$') {
  throw 'Profile Wallet must be an EVM address: 0x followed by 40 hexadecimal characters.'
}

$secureKey = Read-Host 'Magic private key (hidden input)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
  $privateKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
  if ($privateKey -notmatch '^0x[0-9a-fA-F]{64}$') {
    throw 'Private key must have the format 0x followed by 64 hexadecimal characters.'
  }

  $values = [ordered]@{
    POLYMARKET_ACCOUNT_TYPE = 'magic'
    POLYMARKET_PRIVATE_KEY = $privateKey
    POLYMARKET_WALLET = $wallet
    ARBPULSE_PAPER_MODE = 'true'
    ARBPULSE_LIVE_TRADING_ENABLED = 'false'
  }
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
  Write-Host 'Done. The account was saved locally; PAPER MODE remains enabled.' -ForegroundColor Green
} finally {
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  $privateKey = $null
  $secureKey.Dispose()
}
