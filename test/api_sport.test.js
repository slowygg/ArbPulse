import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSportBookmakerConnector, OrientationEvidence, applyApiSportStreamMessage, mapApiSportEvent, mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';
import { MATCH_WINNER_MARKET_ID } from '../normalization/markets.js';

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

test('WS delta updates current normalized cache before PM recalculation and preserves immutable quote id', () => {
  const connector = new ApiSportBookmakerConnector({ bookmakers: ['melbet'], onOddsDelta: ({ winnerQuotes }) => {
    winnerQuotes[0].quoteEventId = 'IMMUTABLE-Q';
  } });
  const current = structuredClone(match);
  connector.streamMatches.set(String(current.id), current);
  connector.recordWsOddsDeltaTiming({ matchId: current.id }, 10000);
  const cache = connector.getNormalizedQuotes();
  assert.equal(cache.length, 2);
  assert.equal(cache[0].quoteEventId, 'IMMUTABLE-Q');
  assert.equal(cache[0].sourceTimestamp, 1000);
  current.oddsBk.melbet.isBettingActive = false;
  connector.recordWsOddsDeltaTiming({ matchId: current.id }, 10001);
  assert.equal(connector.getNormalizedQuotes().length, 0, 'suspended board removes old quotes');
});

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
  assert.ok(quotes.every((quote) => quote.orientationVerified === false));
  assert.ok(quotes.every((quote) => quote.orientationEvidence === OrientationEvidence.NONE));
  assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === true));
  assert.ok(quotes.every((quote) => quote.marketId === MATCH_WINNER_MARKET_ID));
});

test('API-Sport preserves an explicit provider market identity', () => {
  const explicit = structuredClone(match);
  explicit.oddsBk.melbet.markets[0].id = 'provider-result-2-way';
  const quotes = mapApiSportWinnerQuotes(explicit, { bookmakers: ['melbet'] });
  assert.ok(quotes.every((quote) => quote.marketId === 'provider-result-2-way'));
});

test('API-Sport verifies orientation from explicit provider participant IDs only when they match the event', () => {
  const explicit = structuredClone(match);
  explicit.homeTeam.id = 101;
  explicit.awayTeam.id = 202;
  explicit.oddsBk.betboom.markets[0].stakes[0].teamId = 101;
  explicit.oddsBk.betboom.markets[0].stakes[1].teamId = 202;
  const quotes = mapApiSportWinnerQuotes(explicit, { bookmakers: ['betboom'] });
  assert.deepEqual(quotes.map((quote) => [quote.outcome, quote.orientationVerified, quote.orientationEvidence]), [
    ['BESTIA Academy', true, OrientationEvidence.PROVIDER_TEAM_ID],
    ['Rush', true, OrientationEvidence.PROVIDER_TEAM_ID]
  ]);
  assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === false));

  const mismatch = structuredClone(explicit);
  mismatch.oddsBk.betboom.markets[0].stakes[0].teamId = 999;
  const [blocked] = mapApiSportWinnerQuotes(mismatch, { bookmakers: ['betboom'] });
  assert.equal(blocked.orientationVerified, false);
  assert.equal(blocked.orientationEvidence, OrientationEvidence.NONE);
  assert.equal(blocked.orientationConflict, 'TEAM_ID_MISMATCH');
  assert.equal(blocked.requiresIndependentOrientation, true);
});

test('API-Sport verifies explicit participant names and explicit home/away keys without trusting W1/W2', () => {
  const named = structuredClone(match);
  named.oddsBk.betboom.markets[0].stakes[0].teamName = 'BESTIA Academy';
  named.oddsBk.betboom.markets[0].stakes[1].teamName = 'Rush';
  assert.ok(mapApiSportWinnerQuotes(named, { bookmakers: ['betboom'] })
    .every((quote) => quote.orientationEvidence === OrientationEvidence.PROVIDER_TEAM_NAME));

  const sided = structuredClone(match);
  sided.oddsBk.betboom.markets[0].stakeKeys = ['home_win', 'away_win'];
  sided.oddsBk.betboom.markets[0].stakes = [
    { key: 'home_win', name: { en: 'Home Win' }, factor: 1.7 },
    { key: 'away_win', name: { en: 'Away Win' }, factor: 2.02 }
  ];
  assert.ok(mapApiSportWinnerQuotes(sided, { bookmakers: ['betboom'] })
    .every((quote) => quote.orientationEvidence === OrientationEvidence.PROVIDER_EXPLICIT_HOME_AWAY));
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

test('API-Sport does not manufacture or clamp source timestamps', () => {
  const missing = structuredClone(match);
  delete missing.oddsBk.betboom.updatedAt;
  assert.equal(mapApiSportWinnerQuotes(missing, { bookmakers: ['betboom'], observedAt: 2_000 })[0].sourceTimestamp, null);

  const future = structuredClone(match);
  future.oddsBk.betboom.updatedAt = 3_000;
  const [quote] = mapApiSportWinnerQuotes(future, { bookmakers: ['betboom'], observedAt: 2_000 });
  assert.equal(quote.sourceTimestamp, 3_000);
  assert.equal(quote.quoteAgeMs, 0);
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

test('API-Sport preserves Marathon object-keyed W1/W2 quotes when the stake array is reversed', () => {
  const marathon = structuredClone(match);
  marathon.oddsBk = {
    marathon: {
      updatedAt: 1_500,
      isBettingActive: true,
      markets: {
        result: {
          name: { en: 'Result (2 way)' }, hasArgument: false, stakeKeys: ['w1', 'w2'],
          stakes: {
            w2: { name: { en: 'Win2' }, factor: 6.6 },
            w1: { name: { en: 'Win1' }, factor: 1.078 }
          }
        }
      }
    }
  };
  const quotes = mapApiSportWinnerQuotes(marathon, { bookmakers: ['marathon'], observedAt: 2_000 });
  assert.deepEqual(quotes.map((quote) => [quote.providerOutcomeKey, quote.outcomeId, quote.odds]), [
    ['w2', 'w2', 6.6], ['w1', 'w1', 1.078]
  ]);
  // The raw provider key is known; the participant represented by that key is not.
  assert.ok(quotes.every((quote) => quote.outcome === null));
  assert.ok(quotes.every((quote) => quote.orientationVerified === false && quote.orientationEvidence === OrientationEvidence.NONE));
  assert.ok(quotes.every((quote) => quote.requiresIndependentOrientation === true));
});

test('API-Sport rejects an explicit source key that contradicts its own label', () => {
  const contradictory = structuredClone(match);
  contradictory.oddsBk = {
    marathon: {
      isBettingActive: true,
      markets: {
        result: {
          name: { en: 'Result (2 way)' }, hasArgument: false, stakeKeys: ['w1', 'w2'],
          stakes: {
            w1: { name: { en: 'Win2' }, factor: 2.1 },
            w2: { name: { en: 'Win1' }, factor: 1.8 }
          }
        }
      }
    }
  };
  assert.deepEqual(mapApiSportWinnerQuotes(contradictory, { bookmakers: ['marathon'] }), []);
});

test('API-Sport retains the conservative positional fallback when no explicit source key exists', () => {
  const fallback = structuredClone(match);
  const quotes = mapApiSportWinnerQuotes(fallback, { bookmakers: ['melbet'] });
  assert.deepEqual(quotes.map((quote) => quote.providerOutcomeKey), ['w1', 'w2']);
  assert.deepEqual(quotes.map((quote) => quote.outcome), ['BESTIA Academy', 'Rush']);
  assert.ok(quotes.every((quote) => quote.orientationVerified === false));
});

test('API-Sport never falls back from map/period markets to Match Winner', () => {
  const variants = [
    { name: { en: 'Map 1 Winner' }, oddsStage: 'map1' },
    { name: { en: 'Map 2 Winner' }, oddsStage: 'map2' },
    { name: { en: 'Series Map Handicap' }, oddsStage: 'match' },
    { name: { en: 'Round Winner' }, oddsStage: 'round1' },
    { name: { en: 'Winner' }, oddsStage: 'map' },
    { name: { en: 'Map Winner' }, oddsStage: null }
  ];
  for (const variant of variants) {
    const fixture = structuredClone(match);
    Object.assign(fixture.oddsBk.betboom.markets[0], variant);
    assert.deepEqual(mapApiSportWinnerQuotes(fixture, { bookmakers: ['betboom'] }), []);
  }

  const reordered = structuredClone(match);
  const mapMarket = structuredClone(reordered.oddsBk.betboom.markets[0]);
  mapMarket.name = { en: 'Map 1 Winner' };
  mapMarket.oddsStage = 'map1';
  reordered.oddsBk.betboom.markets = [mapMarket, reordered.oddsBk.betboom.markets[0]];
  assert.equal(mapApiSportWinnerQuotes(reordered, { bookmakers: ['betboom'] }).length, 2);
  reordered.oddsBk.betboom.markets.reverse();
  assert.equal(mapApiSportWinnerQuotes(reordered, { bookmakers: ['betboom'] }).length, 2);
});

test('API-Sport rejects draw-inclusive and wrong-scope winner markets', () => {
  const drawInclusive = structuredClone(match);
  drawInclusive.oddsBk.betboom.markets[0].stakeKeys = ['w1', 'x', 'w2'];
  drawInclusive.oddsBk.betboom.markets[0].stakes = [
    { key: 'w1', factor: 2.1 }, { key: 'x', name: { en: 'Draw' }, factor: 3.2 }, { key: 'w2', factor: 2.5 }
  ];
  assert.deepEqual(mapApiSportWinnerQuotes(drawInclusive, { bookmakers: ['betboom'] }), []);

  for (const [name, stage] of [['Series Handicap', 'match'], ['Total Maps', 'match'], ['Round Moneyline', 'round1']]) {
    const wrongScope = structuredClone(match);
    wrongScope.oddsBk.betboom.markets[0].name = { en: name };
    wrongScope.oddsBk.betboom.markets[0].oddsStage = stage;
    assert.deepEqual(mapApiSportWinnerQuotes(wrongScope, { bookmakers: ['betboom'] }), []);
  }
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
    type: 'match_delta', matchId: match.id, timestamp: 3_000, changes: { updated: { oddsBk: { betboom: replacement } } }
  }, 3_000), true);
  assert.deepEqual(cache.get(String(match.id)).oddsBk.betboom, replacement);
  assert.equal(cache.get(String(match.id)).receivedTimestamp, 3_000);
  assert.equal(applyApiSportStreamMessage(cache, { type: 'match_deleted', matchId: match.id }, 4_000), true);
  assert.equal(cache.has(String(match.id)), false);
});

test('API-Sport stream ignores an older delta after a newer provider update', () => {
  const cache = new Map();
  assert.equal(applyApiSportStreamMessage(cache, {
    type: 'match_snapshot', matchId: match.id, timestamp: 2_000, data: match
  }, 2_000), true);
  assert.equal(applyApiSportStreamMessage(cache, {
    type: 'match_delta', matchId: match.id, timestamp: 3_000,
    changes: { updated: { status: 'inprogress' } }
  }, 3_000), true);
  assert.equal(applyApiSportStreamMessage(cache, {
    type: 'match_delta', matchId: match.id, timestamp: 2_500,
    changes: { updated: { status: 'notstarted' } }
  }, 4_000), false);
  assert.equal(cache.get(String(match.id)).status, 'inprogress');
  assert.equal(cache.get(String(match.id)).receivedTimestamp, 3_000);
});

test('API-Sport stream rejects an unsequenced delta once a baseline exists', () => {
  const cache = new Map([[String(match.id), { ...match, receivedTimestamp: 2_000, streamTimestamp: 2_000 }]]);
  assert.equal(applyApiSportStreamMessage(cache, {
    type: 'match_delta', matchId: match.id, changes: { updated: { status: 'inprogress' } }
  }, 3_000), false);
  assert.equal(cache.get(String(match.id)).status, match.status);
});

test('API-Sport REST URL requests bookmaker odds for exactly the supported esports books', () => {
  const connector = new ApiSportBookmakerConnector({ apiKey: 'test' });
  const url = new URL(connector.buildUrl('2030-01-02'));
  assert.equal(url.pathname, '/v2/esports/matches');
  assert.equal(url.searchParams.get('with_bk_odds'), 'true');
  assert.equal(url.searchParams.get('bookmaker_ids'), 'betboom,melbet,pari,marathon');
});

test('API-Sport REST accounting is bounded, reasoned, and excludes WebSocket frames', async () => {
  class Socket {
    constructor() { this.readyState = 1; this.events = new Map(); }
    addEventListener(type, handler) { this.events.set(type, handler); }
    send() {}
    close() { this.readyState = 3; }
    emit(type, data = {}) { this.events.get(type)?.(data); }
  }
  const fixture = structuredClone(match);
  fixture.startTimestamp = Date.now() + 60_000;
  const socket = new Socket();
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test-key', horizonDays: 1, restRequestLogLimit: 1,
    fetchJson: async () => [fixture], webSocketFactory: () => socket
  });
  await connector.getEvents();
  await connector.getQuotes({ force: true });
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  socket.emit('message', { data: JSON.stringify({ type: 'subscribed' }) });
  socket.emit('message', { data: JSON.stringify({
    type: 'match_delta', matchId: fixture.id, timestamp: Date.now(),
    changes: { updated: { oddsBk: fixture.oddsBk } }
  }) });
  const diagnostics = connector.getRestRequestDiagnostics();
  assert.equal(diagnostics.restRequestsSession, 2);
  assert.equal(diagnostics.byReason.BOOTSTRAP, 1);
  assert.equal(diagnostics.byReason.MANUAL_REFRESH, 1);
  assert.equal(diagnostics.recent.length, 1);
  assert.equal(diagnostics.recent[0].endpoint, '/v2/esports/matches');
  assert.equal(diagnostics.recent[0].success, true);
  assert.equal(diagnostics.targetedEventRefreshSupported, false);
  assert.equal(diagnostics.wsFrames, 3);
  assert.equal(diagnostics.restRequestsSession, 2, 'WebSocket frames never increment REST accounting');
  connector.stopRealtime();
});

test('API-Sport REST accounting records failures without endpoint secrets', async () => {
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'secret-not-for-output', horizonDays: 1,
    fetchJson: async () => { throw new Error('network timeout for secret-not-for-output'); }
  });
  await connector.getEvents();
  const diagnostics = connector.getRestRequestDiagnostics();
  assert.equal(diagnostics.recent.length, 1);
  assert.equal(diagnostics.recent[0].success, false);
  assert.equal(diagnostics.recent[0].errorClass, 'NETWORK_ERROR');
  assert.equal(JSON.stringify(diagnostics), JSON.stringify(diagnostics).replace(/secret-not-for-output/g, ''));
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
  const timing = [];
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test', horizonDays: 1, fetchJson: async () => [fixture], webSocketFactory: () => socket,
    onOddsDelta: (entry) => timing.push(entry)
  });
  await connector.getEvents();
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  assert.deepEqual(socket.sent, [{
    action: 'subscribe', type: 'sport', sportSlug: 'esports', withBkOdds: true
  }]);
  assert.equal(connector.getStatus().realtime, false);
  socket.emit('message', { data: JSON.stringify({ type: 'subscribed' }) });
  assert.equal(connector.getStatus().realtime, true);
  assert.equal(connector.getStatus().streamSubscribed, true);
  assert.equal(connector.streamMatches.get(String(fixture.id)).receivedTimestamp, connector.streamTargets.get(String(fixture.id)).receivedTimestamp);
  socket.emit('message', { data: JSON.stringify({
    type: 'match_delta', matchId: match.id, timestamp: Date.now(),
    changes: { updated: { status: 'inprogress', oddsBk: fixture.oddsBk } }
  }) });
  assert.equal(connector.streamMatches.get(String(fixture.id)).status, 'inprogress');
  const status = connector.getStatus();
  assert.equal(status.restRequestsSession, 1);
  assert.equal(status.restRequestsToday, 1);
  assert.equal(status.wsFrames, 3);
  assert.equal(status.wsAcks, 1);
  assert.equal(status.wsOddsDeltas, 1);
  assert.equal(timing.length, 1);
  assert.ok(Number.isFinite(timing[0].receivedAt));
  assert.equal(timing[0].quoteCacheUpdatedAt, timing[0].receivedAt);
  assert.equal(status.recentWsOddsDeltaTiming.length, 1);
  assert.equal(status.bookmakerCoverage.BetBoom.configured, true);
  assert.ok(status.bookmakerCoverage.BetBoom.quotes >= 2);
  connector.stopRealtime();
});

test('API-Sport records shadow-only source-age evidence without changing quote freshness', async () => {
  class Socket {
    constructor() { this.readyState = 1; this.events = new Map(); }
    addEventListener(type, handler) { this.events.set(type, handler); }
    send() {}
    close() { this.readyState = 3; }
    emit(type, data = {}) { this.events.get(type)?.(data); }
  }
  const now = Date.now();
  const fixture = structuredClone(match);
  fixture.startTimestamp = now + 60_000;
  const socket = new Socket();
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test', horizonDays: 1, fetchJson: async () => [fixture], webSocketFactory: () => socket
  });
  await connector.getEvents();
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  socket.emit('message', { data: JSON.stringify({ type: 'subscribed' }) });
  const streamBase = Date.now() + 100;
  const activeBoard = (updatedAt, firstOdds = 1.7) => ({
    isBettingActive: true,
    updatedAt,
    markets: [{
      name: { en: 'Result' }, hasArgument: false, stakeKeys: ['w1', 'w2'],
      stakes: [{ name: { en: 'Win1' }, factor: firstOdds }, { name: { en: 'Win2' }, factor: 2.02 }]
    }]
  });
  const emitBoard = (timestamp, board) => socket.emit('message', { data: JSON.stringify({
    type: 'match_delta', matchId: fixture.id, timestamp, changes: { updated: { oddsBk: { betboom: board } } }
  }) });
  emitBoard(streamBase, activeBoard(now - 1));
  emitBoard(streamBase + 1, activeBoard(now - 20_000));
  emitBoard(streamBase + 2, activeBoard(now - 2, 1.8));
  emitBoard(streamBase + 3, { isBettingActive: false, markets: [] });
  emitBoard(streamBase - 1, activeBoard(now - 1));

  const status = connector.getStatus();
  assert.ok(status.freshnessDiagnostics.winnerQuotesObserved >= 6);
  assert.ok(status.freshnessDiagnostics.sourceAgeDistribution['0-5s'] >= 2);
  assert.ok(status.freshnessDiagnostics.sourceAgeDistribution['15-30s'] >= 2);
  assert.ok(status.freshnessDiagnostics.activeSamePriceOldReobservations >= 2);
  assert.ok(status.freshnessDiagnostics.changedPriceNewTimestamp >= 1);
  assert.equal(status.freshnessDiagnostics.inactiveOrSuspendedBookmakerBoards, 1);
  assert.equal(status.freshnessDiagnostics.outOfOrderDeltas, 1);
  assert.ok(status.freshnessDiagnostics.freshQuoteWindows >= 2);
  assert.ok(status.recentWinnerQuoteObservations.every((entry) => entry.eventId && entry.bookmaker && entry.outcomeKey));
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

test('a fresh API-Sport odds delta is available from the quote cache before the 15 second freshness limit', async () => {
  class Socket {
    constructor() { this.readyState = 1; this.events = new Map(); }
    addEventListener(type, handler) { this.events.set(type, handler); }
    send() {}
    close() { this.readyState = 3; }
    emit(type, data = {}) { this.events.get(type)?.(data); }
  }
  const now = Date.now();
  const fixture = structuredClone(match);
  fixture.startTimestamp = now + 60_000;
  fixture.oddsBk.betboom.updatedAt = now - 20_000;
  const socket = new Socket();
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'test', horizonDays: 1, bookmakers: ['betboom'], fetchJson: async () => [fixture], webSocketFactory: () => socket
  });
  await connector.getEvents();
  socket.emit('message', { data: JSON.stringify({ type: 'connected' }) });
  socket.emit('message', { data: JSON.stringify({ type: 'subscribed' }) });

  const freshBoard = structuredClone(fixture.oddsBk.betboom);
  freshBoard.updatedAt = now;
  freshBoard.markets[0].stakes = freshBoard.markets[0].stakes.map((stake) => ({
    ...stake,
    lines: [{ argument: null, factor: stake.factor, dateUpdateMs: now }]
  }));
  socket.emit('message', { data: JSON.stringify({
    type: 'match_delta', matchId: fixture.id, timestamp: Date.now() + 100,
    changes: { updated: { oddsBk: { betboom: freshBoard } } }
  }) });

  const quotes = await connector.getQuotes();
  assert.ok(quotes.length > 0);
  assert.ok(quotes.every((quote) => quote.sourceTimestamp === now));
  assert.ok(quotes.every((quote) => Date.now() - quote.sourceTimestamp < 15_000));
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
