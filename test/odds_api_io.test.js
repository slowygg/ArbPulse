import test from 'node:test';
import assert from 'node:assert/strict';
import { OddsApiIoConnector, mapOddsApiIoEvent, mapOddsApiIoWinnerQuotes } from '../connectors/bookmakers/odds_api_io.js';
import { mapEsportsOddsEvent, mapEsportsOddsQuotes } from '../connectors/bookmakers/esports_odds.js';
import { selectPreferredBookmakerQuotes } from '../opportunities/detector.js';

const oddsApiEvent = {
  id: 7001,
  sport: { name: 'Esports', slug: 'esports' },
  league: { name: 'CS2' },
  home: 'K27',
  away: 'CYBERSHOKE Esports',
  date: '2030-09-24T15:00:00Z',
  status: 'pending'
};

test('Odds-API.io maps explicit MelBet home and away labels without positional guessing', () => {
  assert.equal(mapOddsApiIoEvent(oddsApiEvent).homeTeam, 'K27');
  const quotes = mapOddsApiIoWinnerQuotes({
    ...oddsApiEvent,
    urls: { MelBet: 'https://melbet.example/k27-cybershoke' },
    bookmakers: { MelBet: [{ name: 'ML', odds: [{ home: '1.48', away: '2.45' }], updatedAt: '2030-09-24T10:00:00Z' }] }
  }, { observedAt: Date.parse('2030-09-24T10:00:01Z') });
  assert.deepEqual(quotes.map((quote) => [quote.outcome, quote.odds]), [
    ['K27', 1.48],
    ['CYBERSHOKE Esports', 2.45]
  ]);
  assert.ok(quotes.every((quote) => quote.explicitOutcomeLabels && quote.sourcePriority === 100));
});

test('explicit MelBet feed replaces API-Sport P1/P2 mapping for the same teams', () => {
  const event = { sport: 'esports', league: 'CS2', homeTeam: 'CYBERSHOKE Esports', awayTeam: 'K27', startsAt: '2030-09-24T15:00:00Z', market: 'match winner' };
  const apiSport = [
    { ...event, id: 'api:w1', outcome: 'CYBERSHOKE Esports', odds: 1.55, bookmakerName: 'MelBet', sourceName: 'API-Sport', sourcePriority: 10 },
    { ...event, id: 'api:w2', outcome: 'K27', odds: 2.3, bookmakerName: 'MelBet', sourceName: 'API-Sport', sourcePriority: 10 }
  ];
  const exact = mapOddsApiIoWinnerQuotes({
    ...oddsApiEvent,
    bookmakers: { MelBet: [{ name: 'ML', odds: [{ home: '1.48', away: '2.45' }] }] }
  });
  const selected = selectPreferredBookmakerQuotes([...apiSport, ...exact]);
  assert.deepEqual(selected.map((quote) => [quote.sourceName, quote.outcome, quote.odds]), [
    ['Odds-API.io', 'K27', 1.48],
    ['Odds-API.io', 'CYBERSHOKE Esports', 2.45]
  ]);
});

test('Odds-API.io WebSocket invalidates a changed MelBet quote for the next scan', async () => {
  class FakeSocket extends EventTarget {
    readyState = 0;
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    emit(type, data) { this.dispatchEvent(new MessageEvent(type, { data })); }
  }
  let socket;
  let streamUrl;
  const connector = new OddsApiIoConnector({
    apiKey: 'test-key',
    fetchJson: async () => [oddsApiEvent],
    webSocketFactory: (url) => {
      streamUrl = new URL(url);
      socket = new FakeSocket();
      return socket;
    }
  });
  await connector.getEvents();
  assert.equal(streamUrl.searchParams.get('markets'), 'ML');
  assert.equal(streamUrl.searchParams.get('sport'), 'esports');
  socket.readyState = 1;
  socket.dispatchEvent(new Event('open'));
  connector.quoteCache.set('7001', { fetchedAt: Date.now(), quotes: [{ odds: 1.55 }] });
  socket.emit('message', JSON.stringify({ type: 'updated', id: 7001, bookie: 'MelBet' }));
  assert.equal(connector.quoteCache.has('7001'), false);
  assert.equal(connector.getStatus().realtime, true);
  connector.stopRealtime();
});

test('EsportsOdds maps named eo_market lines as reference-only consensus', () => {
  const match = {
    id: 'match-1', team_a_name: 'K27', team_b_name: 'CYBERSHOKE',
    tournament_name: 'CS2', scheduled_at: '2030-09-24T15:00:00Z', status: 'scheduled'
  };
  assert.equal(mapEsportsOddsEvent(match).referenceOnly, true);
  const quotes = mapEsportsOddsQuotes(match, { data: [
    { source: 'eo_market', outcome_key: 'home', label: 'K27', price: 1.5, book_count: 4 },
    { source: 'eo_model', outcome_key: 'away', label: 'CYBERSHOKE', price: 2.4 }
  ] });
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].outcome, 'K27');
  assert.equal(quotes[0].referenceOnly, true);
  assert.equal(selectPreferredBookmakerQuotes(quotes).length, 0);
});
