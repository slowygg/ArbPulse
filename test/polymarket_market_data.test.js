import test from 'node:test';
import assert from 'node:assert/strict';
import { mapGammaMarket, mapClobOrderBook, applyMarketStreamEvent, PolymarketPublicMarketDataConnector } from '../connectors/polymarket/market_data.js';

test('maps a Gamma sports moneyline market into neutral outcome markets', () => {
  const result = mapGammaMarket({
    id: '703257', question: 'Will Team Spirit win?', slug: 'cs2-spirit-navi-2026-09-23', conditionId: '0xcondition',
    outcomes: '["Team Spirit","NAVI"]', clobTokenIds: '["token-spirit","token-navi"]', sportsMarketType: 'moneyline',
    gameStartTime: '2026-09-23T18:00:00.000Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI' }
  });
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], {
    id: '703257:token-spirit', eventId: '703257', marketId: '703257', eventIdentitySource: 'LEGACY_MARKET_ID', sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI',
    startsAt: '2026-09-23T18:00:00.000Z', market: 'moneyline', outcome: 'Team Spirit', tokenId: 'token-spirit', conditionId: '0xcondition', slug: 'cs2-spirit-navi-2026-09-23', source: 'polymarket-live'
  });
});

test('uses market outcomes as team names when Gamma omits the sports envelope', () => {
  const result = mapGammaMarket({
    id: '88', question: 'BPL: Alpha vs Beta', slug: 'alpha-beta', conditionId: '0x88', outcomes: '["Alpha","Beta"]', clobTokenIds: '["alpha","beta"]',
    sportsMarketType: 'moneyline', gameStartTime: '2026-09-23T18:00:00.000Z', events: [{ title: 'BPL: Alpha vs Beta' }]
  });
  assert.equal(result[0].homeTeam, 'Alpha');
  assert.equal(result[0].awayTeam, 'Beta');
  assert.equal(result[0].league, 'BPL');
});

test('maps CLOB asks to normalized price and share levels', () => {
  const result = mapClobOrderBook({ market: '0xcondition', asset_id: 'token-spirit', timestamp: '1779200000000', asks: [{ price: '0.42', size: '18.5' }, { price: '0.43', size: '22' }] }, 1_779_200_000_100);
  assert.equal(result.timestamp, 1_779_200_000_000);
  assert.deepEqual(result.asks, [{ price: 0.42, shares: 18.5 }, { price: 0.43, shares: 22 }]);
  assert.equal(result.receivedTimestamp, 1_779_200_000_100);
});

test('applies WebSocket book snapshots and SELL price changes to cached asks', () => {
  const cache = new Map();
  applyMarketStreamEvent(cache, { event_type: 'book', asset_id: 'token', market: '0x1', timestamp: '1779200000000', asks: [{ price: '0.41', size: '10' }, { price: '0.42', size: '20' }] }, 1_779_200_000_100);
  applyMarketStreamEvent(cache, { event_type: 'price_change', timestamp: '1779200000100', price_changes: [
    { asset_id: 'token', side: 'SELL', price: '0.41', size: '0' },
    { asset_id: 'token', side: 'SELL', price: '0.405', size: '15' }
  ] }, 1_779_200_000_200);
  assert.deepEqual(cache.get('token').asks, [{ price: 0.405, shares: 15 }, { price: 0.42, shares: 20 }]);
  assert.equal(cache.get('token').timestamp, 1_779_200_000_100);
});

test('public connector caches discovered markets and fetches their CLOB books', async () => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (url.includes('/markets?')) return [{ id: '1', question: 'Will Alpha win?', slug: 'alpha-beta-2026-09-23', conditionId: '0x1', outcomes: '["Alpha","Beta"]', clobTokenIds: '["yes","no"]', sportsMarketType: 'moneyline', gameStartTime: '2026-09-23T18:00:00.000Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta' } }];
    return { market: '0x1', asset_id: new URL(url).searchParams.get('token_id'), timestamp: '1779200000000', asks: [{ price: '0.31', size: '50' }] };
  };
  const connector = new PolymarketPublicMarketDataConnector({ fetchJson, marketLimit: 1, webSocketFactory: null });
  const books = await connector.getOrderBooks();
  assert.equal(books.length, 2);
  assert.equal(books[0].asks[0].price, 0.31);
  assert.equal(calls.filter((url) => url.includes('/markets?')).length, 1);
  assert.ok(calls[0].includes('tag_id=64'));
  assert.ok(calls[0].includes('end_date_min='));
  assert.equal(calls.filter((url) => url.includes('/book?token_id=')).length, 2);
});

test('public connector limits concurrent CLOB book requests', async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const fetchJson = async (url) => {
    if (url.includes('/markets?')) return [
      { id: '1', conditionId: '0x1', outcomes: '["A","B"]', clobTokenIds: '["a","b"]', sportsMarketType: 'moneyline' },
      { id: '2', conditionId: '0x2', outcomes: '["C","D"]', clobTokenIds: '["c","d"]', sportsMarketType: 'moneyline' }
    ];
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { asset_id: new URL(url).searchParams.get('token_id'), asks: [{ price: '0.4', size: '20' }] };
  };
  const connector = new PolymarketPublicMarketDataConnector({ fetchJson, marketLimit: 2, bookConcurrency: 2, webSocketFactory: null });
  await connector.getOrderBooks();
  assert.ok(peakInFlight <= 2);
});

test('public connector retries empty cached books instead of dropping the market indefinitely', async () => {
  let bookCalls = 0;
  const fetchJson = async (url) => {
    if (url.includes('/markets?')) return [{
      id: '1', conditionId: '0x1', outcomes: '["Alpha","Beta"]', clobTokenIds: '["alpha","beta"]',
      sportsMarketType: 'moneyline', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta' }
    }];
    bookCalls += 1;
    const tokenId = new URL(url).searchParams.get('token_id');
    return { asset_id: tokenId, asks: bookCalls <= 2 ? [] : [{ price: '0.4', size: '20' }] };
  };
  const connector = new PolymarketPublicMarketDataConnector({ fetchJson, emptyBookRetryMs: 0, webSocketFactory: null });
  assert.equal((await connector.getOrderBooks()).length, 0);
  assert.equal((await connector.getOrderBooks()).length, 2);
  assert.equal(bookCalls, 4);
});

test('public connector fetches books only for bookmaker-matched markets', async () => {
  const bookTokens = [];
  const fetchJson = async (url) => {
    if (url.includes('/markets?')) return [
      { id: '1', conditionId: '0x1', outcomes: '["Alpha","Beta"]', clobTokenIds: '["a","b"]', sportsMarketType: 'moneyline', gameStartTime: '2026-09-23T18:00:00.000Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta' } },
      { id: '2', conditionId: '0x2', outcomes: '["Gamma","Delta"]', clobTokenIds: '["c","d"]', sportsMarketType: 'moneyline', gameStartTime: '2026-09-23T19:00:00.000Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Gamma', awayTeam: 'Delta' } }
    ];
    const tokenId = new URL(url).searchParams.get('token_id');
    bookTokens.push(tokenId);
    return { asset_id: tokenId, asks: [{ price: '0.4', size: '20' }] };
  };
  const connector = new PolymarketPublicMarketDataConnector({ fetchJson, webSocketFactory: null });
  const books = await connector.getOrderBooks({ events: [{ sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', startsAt: '2026-09-23T18:00:00.000Z' }] });
  assert.deepEqual(bookTokens.sort(), ['a', 'b']);
  assert.equal(books.length, 2);
});
