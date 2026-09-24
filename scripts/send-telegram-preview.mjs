import { readFileSync } from 'node:fs';
import { TelegramNotifier } from '../notifications/telegram.js';

loadDotEnv();

const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
const chatId = process.env.TELEGRAM_CHAT_ID ?? '';
if (!token || !chatId) throw new Error('Telegram notifications are not configured.');

const notifier = new TelegramNotifier({
  token,
  chatId,
  baseUrl: process.env.ARBPULSE_ALERT_BASE_URL
});
const now = Date.now();
const result = await notifier.send({
  id: 'DEMO-TELEGRAM-CARD', sourceMode: 'mock', sport: 'CS2',
  homeTeam: 'ENCE', awayTeam: 'Kamui', executableEdge: 0.0326,
  potentialProfitRub: 589, deployedRub: 18_071,
  bookmakerStakeRub: 6_400, polymarketCostUsdc: 137.3, vwap: 0.487,
  bookmaker: { name: 'BetBoom', outcome: 'ENCE', odds: 2.82, url: '' },
  polymarket: { outcome: 'Kamui' },
  observedTimestamps: { bookmaker: now, polymarket: now }
});

const status = notifier.getStatus();
console.log(JSON.stringify({
  delivered: Boolean(result),
  messageId: result?.message_id ?? null,
  mode: status.lastDeliveryMode,
  mediaError: status.lastMediaError
}, null, 2));

function loadDotEnv() {
  const contents = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}
