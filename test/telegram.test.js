import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { TelegramNotifier } from '../notifications/telegram.js';
import { renderOpportunityCard } from '../notifications/opportunity-card.js';

test('Telegram notifier sends an executable opportunity once per cooldown', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', baseUrl: 'https://arbpulse.example/', cooldownMs: 60_000,
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const opportunity = {
    id: 'ARB-1', status: 'EXECUTABLE', homeTeam: 'Alpha', awayTeam: 'Bravo',
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    executableEdge: 0.031, potentialProfitRub: 420,
    bookmaker: { name: 'BetBoom', outcome: 'Alpha', odds: 1.9, url: 'https://betboom.ru/' },
    polymarket: { outcome: 'Bravo' }
  };

  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_000_000), ['ARB-1']);
  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_010_000), []);
  assert.equal(requests.length, 1);
  assert.match(String(requests[0].url), /sendPhoto$/);
  assert.equal(JSON.parse(requests[0].body.get('reply_markup')).inline_keyboard.length, 2);
  assert.match(requests[0].body.get('caption'), /Alpha — Bravo/);
  assert.equal(notifier.getStatus().lastDeliveryMode, 'photo');
});

test('Telegram notifier omits the local dashboard button rejected by Telegram', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', baseUrl: 'http://localhost:8787', cooldownMs: 60_000, minAlertEdge: 0.01,
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const opportunity = {
    id: 'ARB-LOCAL', status: 'EXECUTABLE', homeTeam: 'Alpha', awayTeam: 'Bravo',
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    executableEdge: 0.01, potentialProfitRub: 100,
    bookmaker: { name: 'MelBet', outcome: 'Alpha', odds: 2, url: '' },
    polymarket: { outcome: 'Bravo' }
  };

  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_000_000), ['ARB-LOCAL']);
  assert.equal(requests[0].body.get('reply_markup'), null);
});

test('Telegram notifier falls back to text when card rendering fails', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    cardRenderer: async () => { throw new Error('renderer unavailable'); },
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const opportunity = {
    id: 'ARB-FALLBACK', status: 'EXECUTABLE', homeTeam: 'Alpha', awayTeam: 'Bravo',
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    executableEdge: 0.01, potentialProfitRub: 100,
    bookmaker: { name: 'MelBet', outcome: 'Alpha', odds: 2, url: '' },
    polymarket: { outcome: 'Bravo' }
  };

  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_000_000), ['ARB-FALLBACK']);
  assert.match(requests[0].url, /sendMessage$/);
  assert.equal(notifier.getStatus().lastDeliveryMode, 'text-fallback');
  assert.match(notifier.getStatus().lastMediaError, /renderer unavailable/);
});

test('opportunity card renders as a 1200 by 800 PNG', async () => {
  const buffer = await renderOpportunityCard({
    id: 'ARB-PREVIEW', sport: 'CS2', homeTeam: 'ENCE', awayTeam: 'Kamui',
    observedTimestamps: { bookmaker: Date.parse('2026-09-17T19:43:00Z') },
    executableEdge: 0.3262, potentialProfitRub: 5_894, deployedRub: 18_071,
    bookmakerStakeRub: 6_400, polymarketCostUsdc: 137.3, vwap: 0.487,
    bookmaker: { name: 'BetBoom', outcome: 'ENCE', odds: 2.82 },
    polymarket: { outcome: 'Kamui' }
  });
  const metadata = await sharp(buffer).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, 1200);
  assert.equal(metadata.height, 800);
});

test('Telegram bot answers commands only in the configured private chat', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', statusProvider: () => 'STATUS OK',
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }
  });
  assert.equal(await notifier.handleUpdate({ message: { text: '/status', chat: { id: 42, type: 'private' } } }), true);
  assert.equal(requests[0].body.text, 'STATUS OK');
  assert.equal(await notifier.handleUpdate({ message: { text: '/test', chat: { id: 99, type: 'private' } } }), false);
  assert.equal(requests.length, 1);
});

test('Telegram preview command sends a generated photo', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options.body });
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 2 } }) };
    }
  });

  assert.equal(await notifier.handleUpdate({ message: { text: '/preview', chat: { id: 42, type: 'private' } } }), true);
  assert.match(requests[0].url, /sendPhoto$/);
  assert.match(requests[0].body.get('caption'), /\[DEMO\]/);
});

test('Telegram alert controls update and persist the minimum edge', async () => {
  const requests = [];
  const saved = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', minAlertEdge: 0.02,
    onAlertPreferencesChange: (preferences) => saved.push(preferences),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ ok: true, result: true }) };
    }
  });

  const handled = await notifier.handleUpdate({ callback_query: {
    id: 'callback-1', data: 'alerts:edge:0.05',
    message: { message_id: 7, chat: { id: 42, type: 'private' } }
  } });
  assert.equal(handled, true);
  assert.deepEqual(saved, [{ enabled: true, verifiedEnabled: true, testCandidatesEnabled: true, minEdge: 0.05, bookmakers: [], disciplines: [], phases: [] }]);
  assert.match(requests[0].url, /answerCallbackQuery$/);
  assert.match(requests[1].url, /editMessageText$/);
  assert.match(requests[1].body.text, /5\.0%/);
  assert.equal(notifier.getStatus().minAlertEdge, 0.05);
});

test('Telegram notifier honors pause and minimum edge settings', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', minAlertEdge: 0.03, cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const opportunity = {
    id: 'ARB-FILTER', status: 'EXECUTABLE', homeTeam: 'Alpha', awayTeam: 'Bravo',
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    executableEdge: 0.02, potentialProfitRub: 200,
    bookmaker: { name: 'MelBet', outcome: 'Alpha', odds: 2, url: '' }, polymarket: { outcome: 'Bravo' }
  };

  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_000_000), []);
  notifier.setAlertPreferences({ enabled: false, minEdge: 0.01 });
  opportunity.executableEdge = 0.04;
  assert.deepEqual(await notifier.notifyExecutables([opportunity], 1_000_000), []);
  assert.equal(requests.length, 0);
});
