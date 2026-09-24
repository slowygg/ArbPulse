import { readFileSync } from 'node:fs';

loadDotEnv();

const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
const chatId = process.env.TELEGRAM_CHAT_ID ?? '';
if (!token || !chatId) {
  console.error('Telegram notifications are not configured.');
  process.exitCode = 1;
} else {
  try {
    const bot = await telegramRequest('getMe');
    const message = await telegramRequest('sendMessage', {
      chat_id: chatId,
      text: 'ArbPulse test: notifications are connected. PAPER MODE is enabled.',
      disable_web_page_preview: true
    });
    console.log(JSON.stringify({
      connected: true,
      botUsername: bot.username ?? null,
      testMessageId: message.message_id ?? null,
      paperMode: process.env.ARBPULSE_PAPER_MODE !== 'false',
      liveTradingEnabled: process.env.ARBPULSE_LIVE_TRADING_ENABLED === 'true'
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({
      connected: false,
      error: String(error?.message ?? error ?? 'Unknown Telegram connection error.').slice(0, 500)
    }, null, 2));
    process.exitCode = 1;
  }
}

async function telegramRequest(method, body) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok !== true) {
        throw new Error(payload.description ?? `Telegram API returned HTTP ${response.status}.`);
      }
      return payload.result;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  throw new Error(`Telegram API was unavailable after 3 attempts: ${String(lastError?.message ?? lastError)}`);
}

function loadDotEnv() {
  const contents = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}
