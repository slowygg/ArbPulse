import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramNotifier } from '../notifications/telegram.js';

function makeOpportunity(overrides = {}) {
  return {
    id: 'TEST-' + Math.random().toString(36).slice(2),
    status: 'EXECUTABLE',
    lifecycleStatus: 'ACTIVE',
    executableEdge: 0.03,
    potentialProfitRub: 500,
    observedTimestamps: { bookmaker: 999_900, polymarket: 999_900 },
    homeTeam: 'Team A',
    awayTeam: 'Team B',
    sport: 'esports',
    league: 'CS2',
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2.0, url: 'https://betboom.com/event' },
    polymarket: { outcome: 'Team B' },
    ...overrides
  };
}

test('Telegram: filtered bookmaker does not send notification', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    alertBookmakers: ['PARI'], // Only PARI allowed
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  const sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, []);
  assert.equal(requests.length, 0);
});

test('Telegram: filtered discipline does not send notification', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    alertDisciplines: ['dota2'], // Only Dota 2 allowed
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  const opp = makeOpportunity({
    sport: 'esports',
    league: 'CS2',
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  const sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, []);
  assert.equal(requests.length, 0);
});

test('Telegram: matching bookmaker and discipline sends notification', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    alertBookmakers: ['BetBoom'],
    alertDisciplines: ['cs2'],
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  const opp = makeOpportunity({
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  const sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, [opp.id]);
  assert.equal(requests.length, 1);
});

test('Telegram: LIVE and PREMATCH phase filters are enforced independently', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', minAlertEdge: 0.01,
    alertPhases: ['live'],
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const prematch = makeOpportunity({ id: 'PREMATCH', phase: 'prematch' });
  const live = makeOpportunity({ id: 'LIVE', phase: 'live' });
  assert.deepEqual(await notifier.notifyExecutables([prematch, live], 1_000_000), ['LIVE']);
  assert.equal(requests.length, 1);
});

test('Telegram: minEdge still works with filters', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.05,
    alertBookmakers: ['BetBoom'],
    alertDisciplines: ['cs2'],
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  const opp = makeOpportunity({
    executableEdge: 0.03, // Below minAlertEdge of 0.05
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  const sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, []);
  assert.equal(requests.length, 0);
});

test('Telegram: alertsEnabled still works with filters', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    alertsEnabled: false,
    alertBookmakers: ['BetBoom'],
    alertDisciplines: ['cs2'],
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  const opp = makeOpportunity({
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  const sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, []);
  assert.equal(requests.length, 0);
});

test('Telegram: empty filters allow all bookmakers and disciplines', async () => {
  const requests = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', cooldownMs: 60_000, minAlertEdge: 0.01,
    alertBookmakers: [],
    alertDisciplines: [],
    cardRenderer: async () => Buffer.from('png'),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });

  // Test with BetBoom (CS2)
  let opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  let sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, [opp.id]);

  // Test with PARI (Dota 2 from API-Sport metadata)
  requests.length = 0;
  opp = makeOpportunity({
    discipline: 'dota2',
    bookmaker: { name: 'PARI', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  sent = await notifier.notifyExecutables([opp], 1_000_000);
  assert.deepEqual(sent, [opp.id]);
});

test('Telegram: setAlertPreferences updates bookmakers, disciplines, and phases', () => {
  const saved = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', minAlertEdge: 0.02,
    onAlertPreferencesChange: (p) => saved.push(p)
  });

  notifier.setAlertPreferences({ bookmakers: ['BetBoom', 'MelBet'], disciplines: ['cs2'], phases: ['live'] });
  assert.deepEqual(notifier.alertBookmakers, ['BetBoom', 'MelBet']);
  assert.deepEqual(notifier.alertDisciplines, ['cs2']);
  assert.deepEqual(notifier.alertPhases, ['live']);
  assert.deepEqual(saved[saved.length - 1], {
    enabled: true,
    verifiedEnabled: true,
    testCandidatesEnabled: true,
    minEdge: 0.02,
    bookmakers: ['BetBoom', 'MelBet'],
    disciplines: ['cs2'],
    phases: ['live']
  });
});

test('Telegram: getStatus includes bookmakers and disciplines', () => {
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42',
    alertBookmakers: ['BetBoom'],
    alertDisciplines: ['cs2', 'dota2']
  });

  const status = notifier.getStatus();
  assert.deepEqual(status.alertBookmakers, ['BetBoom']);
  assert.deepEqual(status.alertDisciplines, ['cs2', 'dota2']);
});
