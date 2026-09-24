$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot '.env'

if (-not (Test-Path -LiteralPath $envPath)) {
  Copy-Item -LiteralPath (Join-Path $projectRoot '.env.example') -Destination $envPath
}

Write-Host 'ArbPulse - Telegram notification setup' -ForegroundColor Cyan
Write-Host 'Do not send the bot token in chat. The token input below is hidden.' -ForegroundColor Yellow
$secureToken = Read-Host 'Telegram bot token (hidden input)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
  $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
  if ($token -notmatch '^\d+:[A-Za-z0-9_-]{20,}$') {
    throw 'Telegram bot token format is invalid.'
  }

  $botInfo = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getMe" -Method Get -TimeoutSec 15
  if ($botInfo.ok -ne $true) {
    throw 'Telegram did not accept the bot token.'
  }

  $botUsername = [string]$botInfo.result.username
  Write-Host "Open this exact bot: https://t.me/$botUsername" -ForegroundColor Cyan
  Write-Host 'Press Start and send a NEW message to that bot, not to BotFather.' -ForegroundColor Yellow

  $webhook = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getWebhookInfo" -Method Get -TimeoutSec 15
  if ($webhook.ok -eq $true -and $webhook.result.url) {
    throw 'This bot already has a webhook, so automatic chat detection is unavailable. Remove the webhook or use a new bot.'
  }

  $chatId = $null
  for ($attempt = 1; $attempt -le 3 -and -not $chatId; $attempt++) {
    Read-Host "Attempt $attempt of 3: after sending a NEW message, press Enter here"
    for ($poll = 1; $poll -le 5 -and -not $chatId; $poll++) {
      $updates = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getUpdates" -Method Get -TimeoutSec 15
      if ($updates.ok -ne $true) {
        throw 'Telegram could not return bot updates.'
      }
      $privateChats = @($updates.result | ForEach-Object {
        if ($_.message -and $_.message.chat.type -eq 'private') { $_.message.chat }
        elseif ($_.edited_message -and $_.edited_message.chat.type -eq 'private') { $_.edited_message.chat }
      })
      if ($privateChats.Count -gt 0) {
        $chatId = [string]$privateChats[-1].id
      } else {
        Start-Sleep -Seconds 2
      }
    }
    if (-not $chatId) {
      Write-Warning "No message reached @$botUsername yet. Send another message to the bot and retry."
    }
  }
  if (-not $chatId) {
    throw "No private chat was found for @$botUsername after three attempts."
  }
  Write-Host "Private Telegram chat found: $chatId" -ForegroundColor Green

  $values = [ordered]@{
    TELEGRAM_BOT_TOKEN = $token
    TELEGRAM_CHAT_ID = $chatId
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
  Write-Host 'Done. Telegram settings were saved locally; PAPER MODE remains enabled.' -ForegroundColor Green
} finally {
  if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  $token = $null
  $secureToken.Dispose()
}
