import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSportBookmakerConnector, applyApiSportStreamMessage, mapApiSportEvent, mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';

const match = {
  id: 17139693,
  status: 'notstarted',
  startTimestamp: Date.parse('2026-09-23T18:00:00.000Z'),
  category: { name: 'Counter Strike' },
  tournament: { name: 'Gamers Club Liga Série A' },
  homeTeam: { name: 'BESTIA Academy' },
  awayTeam: { name: 'Rush' },
  oddsBk: {
    melbet: {
      updatedAt: 1_000,
      isBettingActive: true,
      markets: [{
        name: { en: 'Result (2 way)' },
        hasArgument: false,
        stakeKeys: ['w1', 'w2'],
        stakes: [
          { name: { en: 'Win1' }, factor: 1.66 },
          { name: { en: 'Win2' }, factor: 2.09 }
        ]
      }]
    },
    betboom: {
      updatedAt: 1_100,
      isBettingActive: true,
      markets: [{
        name: { en: 'Result' },
        hasArgument: false,
        stakeKeys: ['w1', 'w2'],
        stakes: [
          { name: { ru: 'П1' }, factor: 1.7 },
          { name: { ru: 'П2' }, factor: 2.02 }
        ]
      }]
    }
  }
};

test('API-Sport maps a Counter-Strike event into the neutral event schema', () => {
  assert.deepEqual(mapApiSportEvent(match), {
    id: 'api-sport:17139693',
    providerEventId: '17139693',
    sport: 'esports',
    league: 'Gamers Club Liga Série A',
    homeTeam: 'BESTIA Academy',
    awayTeam: 'Rush',
    startsAt: '2026-09-23T18:00:00.000Z',
    status: 'notstarted',
    sourceName: 'API-Sport'
  });
});

test('API-Sport keeps BetBoom and MelBet winner quotes separate', () => {
  const quotes = mapApiSportWinnerQuotes(match, { observedAt: 2_000, maxStakeRub: 8_000 });
  assert.equal(quotes.length, 4);
  assert.deepEqual(quotes.map((quote) => [quote.bookmakerName, quote.outcome, quote.odds]), [
    ['BetBoom', 'BESTIA Academy', 1.7],
    ['BetBoom', 'Rush', 2.02],
    ['MelBet', 'BESTIA Academy', 1.66],
    ['MelBet', 'Rush', 2.09]
  ]);
  assert.equal(quotes[0].maxStakeRub, 8_000);
  assert.equal(quotes[0].sourceTimestamp, 1_100);
  assert.equal(quotes[0].timestamp, 2_000);
});

test('API-Sport ignores totals and non-CS2 events', () => {
  const totalsOnly = structuredClone(match);
  totalsOnly.oddsBk.betboom.markets = [{ hasArgument: true, stakeKeys: ['over', 'under'], stakes: [] }];
  assert.equal(mapApiSportWinnerQuotes(totalsOnly, { bookmakers: ['betboom'] }).length, 0);

  const dota = structuredClone(match);
  dota.category.name = 'Dota 2';
  assert.equal(mapApiSportEvent(dota), null);
});

test('API-Sport never guesses a winner outcome from array position', () => {
  const ambiguous = structuredClone(match);
  ambiguous.oddsBk.betboom.markets[0].stakeKeys = [];
  ambiguous.oddsBk.betboom.markets[0].stakes = [{ factor: 5.5 }, { factor: 1.08 }];
  assert.deepEqual(mapApiSportWinnerQuotes(ambiguous, { bookmakers: ['betboom'] }), []);

  const reversed = structuredClone(match);
  reversed.oddsBk.betboom.markets[0].stakeKeys = ['w2', 'w1'];
  reversed.oddsBk.betboom.markets[0].stakes = [{ key: 'w2', factor: 5.5 }, { key: 'w1', factor: 1.08 }];
  delete reversed.oddsBk.betboom.markets[0].stakes[0].name;
  delete reversed.oddsBk.betboom.markets[0].stakes[1].name;
  assert.deepEqual(
    mapApiSportWinnerQuotes(reversed, { bookmakers: ['betboom'] }).map((quote) => [quote.outcome, quote.odds]),
    [['Rush', 5.5], ['BESTIA Academy', 1.08]]
  );
});

test('API-Sport excludes in-play quotes from the pre-match arbitrage feed', () => {
  const live = structuredClone(match);
  live.status = 'inprogress';
  assert.deepEqual(mapApiSportWinnerQuotes(live), []);
});

test('API-Sport stream replaces a complete bookmaker board instead of retaining removed prices', () => {
  const cache = new Map();
  assert.equal(applyApiSportStreamMessage(cache, { type: 'match_delta', matchId: match.id, changes: { updated: {} } }), false);
  assert.equal(applyApiSportStreamMessage(cache, { type: 'match_snapshot', matchId: match.id, data: match }, 2_000), true);
  const replacement = { isBettingActive: false, markets: {} };
  assert.equal(applyApiSportStreamMessage(cache, {
    type: 'match_delta', matchId: match.id, changes: { updated: { oddsBk: { betboom: replacement } } }
  }, 3_000), true);
  assert.deepEqual(cache.get(String(match.id)).oddsBk.betboom, replacement);
  assert.equal(cache.get(String(match.id)).receivedTimestamp, 3_000);
});

test('API-Sport realtime subscribes to discovered matches with bookmaker odds', async () => {
  class Socket {
    constructor() { this.readyState = 1; this.events = new Map(); this.sent = []; }
    addEventListener(type, handler) { this.events.set(type, handler); }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() { this.readyState = 3; }
    emit(type, data = {}) { this.events.get(type)?.(data); }
  }
  const fixture = structuredClone(match);
  fixture.startTimestamp = Date.now() + 60_000;
  const socket = new Socket();
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test', horizonDays: 1, fetchJson: async () => [fixture], webSocketFactory: () => socket
  });
  await connector.getEvents();
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  assert.deepEqual(socket.sent, [{
    action: 'subscribe', type: 'match', sportSlug: 'esports', matchId: match.id, withBkOdds: true
  }]);
  assert.equal(connector.getStatus().realtime, true);
  connector.stopRealtime();
});

test('API-Sport stops requesting after the daily trial quota is exhausted', async () => {
  let requests = 0;
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test-key',
    horizonDays: 3,
    fetchJson: async () => {
      requests += 1;
      throw new Error('You plan is out of usage for today (limit 50 api requests per day for plan "Тестовый")');
    }
  });

  assert.deepEqual(await connector.getEvents(), []);
  assert.deepEqual(await connector.getEvents(), []);
  assert.equal(requests, 1);
  assert.equal(connector.getStatus().quotaBlocked, true);
  assert.ok(connector.getStatus().quotaBlockedUntil > Date.now());
});

test('API-Sport cached quotes keep their original observation time, while preflight forces a read', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const fixture = structuredClone(match);
  delete fixture.oddsBk.betboom.updatedAt;
  let calls = 0;
  const connector = new ApiSportBookmakerConnector({ apiKey: 'test', horizonDays: 1, bookmakers: ['betboom'], fetchJson: async () => { calls += 1; return [fixture]; } });
  const first = await connector.getQuotes();
  t.mock.timers.tick(20_000);
  const cached = await connector.getQuotes();
  assert.equal(calls, 1);
  assert.equal(cached[0].timestamp, first[0].timestamp);
  assert.equal(cached[0].receivedTimestamp, 10_000);
  const fresh = await connector.getQuotes({ force: true });
  assert.equal(calls, 2);
  assert.equal(fresh[0].timestamp, 30_000);
  assert.deepEqual(await connector.getQuotes({ events: [] }), []);
  assert.equal(calls, 2);
});
