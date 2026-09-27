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
    discipline: 'cs2',
    league: 'Gamers Club Liga Série A',
    homeTeam: 'BESTIA Academy',
    awayTeam: 'Rush',
    startsAt: '2026-09-23T18:00:00.000Z',
    status: 'notstarted',
    providerRawStatus: 'notstarted',
    phase: 'prematch',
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

test('API-Sport accepts CS2 and Dota 2 but rejects games outside the current scope', () => {
  const totalsOnly = structuredClone(match);
  totalsOnly.oddsBk.betboom.markets = [{ hasArgument: true, stakeKeys: ['over', 'under'], stakes: [] }];
  assert.equal(mapApiSportWinnerQuotes(totalsOnly, { bookmakers: ['betboom'] }).length, 0);

  const dota = structuredClone(match);
  dota.category.name = 'Dota 2';
  assert.equal(mapApiSportEvent(dota).discipline, 'dota2');
  assert.equal(mapApiSportWinnerQuotes(dota, { bookmakers: ['betboom'] }).length, 2);

  const lol = structuredClone(match);
  lol.category.name = 'League of Legends';
  assert.equal(mapApiSportEvent(lol), null);

  const mapWinner = structuredClone(match);
  mapWinner.oddsBk.betboom.markets[0].name = { en: 'Map 1 Winner' };
  mapWinner.oddsBk.betboom.markets[0].oddsStage = 'map1';
  assert.deepEqual(mapApiSportWinnerQuotes(mapWinner, { bookmakers: ['betboom'] }), []);
});

test('API-Sport independently maps only the supported esports bookmakers', () => {
  const fixture = structuredClone(match);
  fixture.oddsBk.pari = structuredClone(fixture.oddsBk.betboom);
  fixture.oddsBk.marathon = structuredClone(fixture.oddsBk.melbet);
  const quotes = mapApiSportWinnerQuotes(fixture);
  assert.deepEqual([...new Set(quotes.map((quote) => quote.bookmakerSlug))], ['betboom', 'melbet', 'pari', 'marathon']);
  const connector = new ApiSportBookmakerConnector({ apiKey: 'test', bookmakers: ['unsupported', 'pari'] });
  assert.deepEqual(connector.getStatus().bookmakers, ['PARI']);
});

test('API-Sport rejects inactive, missing, and malformed bookmaker odds safely', () => {
  const inactive = structuredClone(match);
  inactive.oddsBk.betboom.isBettingActive = false;
  assert.deepEqual(mapApiSportWinnerQuotes(inactive, { bookmakers: ['betboom'] }), []);
  assert.deepEqual(mapApiSportWinnerQuotes({ ...match, oddsBk: undefined }, { bookmakers: ['betboom'] }), []);
  const malformed = structuredClone(match);
  malformed.oddsBk.betboom.markets[0].stakes[0].factor = 'not-a-number';
  assert.equal(mapApiSportWinnerQuotes(malformed, { bookmakers: ['betboom'] }).length, 1);
});

test('API-Sport preserves bookmaker and line freshness metadata', () => {
  const fixture = structuredClone(match);
  fixture.oddsBk.betboom.updatedAt = 1_100;
  fixture.oddsBk.betboom.markets[0].stakes[0].lines = [{ argument: null, factor: 1.7, dateUpdateMs: 1_500 }];
  delete fixture.oddsBk.betboom.markets[0].stakes[0].factor;
  const [quote] = mapApiSportWinnerQuotes(fixture, { bookmakers: ['betboom'], observedAt: 2_000 });
  assert.equal(quote.sourceTimestamp, 1_500);
  assert.equal(quote.sourceUpdatedAt, 1_500);
  assert.equal(quote.bookmakerUpdatedAt, 1_100);
  assert.equal(quote.lineUpdatedAt, 1_500);
  assert.equal(quote.receivedAt, 2_000);
  assert.equal(quote.quoteAgeMs, 500);
  assert.notEqual(quote.referenceOnly, true);
  assert.notEqual(quote.mappingOnly, true);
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

test('API-Sport maps supported live quotes with an explicit live phase', () => {
  const live = structuredClone(match);
  live.status = 'inprogress';
  const quotes = mapApiSportWinnerQuotes(live);
  assert.equal(quotes.length, 4);
  assert.ok(quotes.every((quote) => quote.phase === 'live' && quote.providerRawStatus === 'inprogress'));
});

test('API-Sport fails closed for terminal and unknown statuses', () => {
  for (const status of ['finished', 'cancelled', 'deleted', 'abandoned', 'unknown']) {
    const fixture = structuredClone(match);
    fixture.status = status;
    assert.equal(mapApiSportEvent(fixture), null);
    assert.deepEqual(mapApiSportWinnerQuotes(fixture), []);
  }
});

test('API-Sport preserves stable event identity across prematch and live phases', () => {
  const prematch = mapApiSportEvent(match);
  const live = mapApiSportEvent({ ...match, status: 'inprogress' });
  assert.equal(prematch.id, live.id);
  assert.equal(prematch.providerEventId, live.providerEventId);
  assert.equal(prematch.phase, 'prematch');
  assert.equal(live.phase, 'live');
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
  assert.equal(applyApiSportStreamMessage(cache, { type: 'match_deleted', matchId: match.id }, 4_000), true);
  assert.equal(cache.has(String(match.id)), false);
});

test('API-Sport REST URL requests bookmaker odds for exactly the supported esports books', () => {
  const connector = new ApiSportBookmakerConnector({ apiKey: 'test' });
  const url = new URL(connector.buildUrl('2030-01-02'));
  assert.equal(url.pathname, '/v2/esports/matches');
  assert.equal(url.searchParams.get('with_bk_odds'), 'true');
  assert.equal(url.searchParams.get('bookmaker_ids'), 'betboom,melbet,pari,marathon');
});

test('API-Sport realtime uses one esports sport subscription with bookmaker odds', async () => {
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
    action: 'subscribe', type: 'sport', sportSlug: 'esports', withBkOdds: true
  }]);
  assert.equal(connector.getStatus().realtime, false);
  socket.emit('message', { data: JSON.stringify({ type: 'subscribed' }) });
  socket.emit('message', { data: JSON.stringify({ type: 'match_snapshot', matchId: match.id, data: fixture }) });
  assert.equal(connector.getStatus().realtime, true);
  assert.equal(connector.getStatus().streamSubscribed, true);
  connector.stopRealtime();
});

test('API-Sport disconnect blocks streamed quotes until snapshot resync', async () => {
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
  const connector = new ApiSportBookmakerConnector({ apiKey: 'test', horizonDays: 1, fetchJson: async () => [fixture], webSocketFactory: () => socket });
  await connector.getEvents();
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  socket.emit('message', { data: JSON.stringify({ type: 'match_snapshot', matchId: match.id, data: fixture }) });
  assert.equal(connector.getStatus().streamReady, true);
  socket.emit('close');
  assert.equal(connector.getStatus().streamReady, false);
  assert.equal(connector.getStatus().realtime, false);
  assert.equal(connector.getStatus().streamNeedsResync, true);
  assert.equal(connector.streamMatches.size, 0);
  assert.deepEqual(await connector.getQuotes(), []);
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
