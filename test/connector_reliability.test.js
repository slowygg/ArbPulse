import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestGate, retryAfterMs } from '../connectors/request_gate.js';
import { OddsPapiPinnacleConnector } from '../connectors/bookmakers/oddspapi_pinnacle.js';
import { CompositeBookmakerConnector } from '../connectors/bookmakers/composite.js';
import { PolymarketPublicMarketDataConnector, applyMarketStreamEvent } from '../connectors/polymarket/market_data.js';

const market = { id: '1', conditionId: 'condition', outcomes: ['Alpha', 'Beta'], clobTokenIds: ['a', 'b'], sportsMarketType: 'moneyline', gameStartTime: '2030-01-01T18:00:00Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta' } };
function pmHarness(options = {}) {
  const calls = [];
  let failing = false;
  const connector = new PolymarketPublicMarketDataConnector({
    ...options,
    fetchJson: async (url) => {
      calls.push(url);
      if (url.includes('/markets?')) return [market];
      if (failing) throw new Error('network unavailable');
      return { asset_id: new URL(url).searchParams.get('token_id'), timestamp: '1000', asks: [{ price: '0.4', size: '100' }] };
    }
  });
  return { connector, calls, fail: () => { failing = true; } };
}

test('explicit empty target lists never fetch every market or bookmaker quote', async () => {
  const { connector, calls } = pmHarness();
  assert.deepEqual(await connector.getOrderBooks({ events: [] }), []);
  assert.equal(calls.length, 0);
  const bookmaker = new OddsPapiPinnacleConnector({ apiKey: 'test', fetchJson: () => assert.fail('no request expected') });
  assert.deepEqual(await bookmaker.getQuotes({ events: [] }), []);
});

test('an open stream does not rejuvenate cached prices; stale books receive REST refreshes', async () => {
  const { connector, calls } = pmHarness();
  const first = await connector.getOrderBooks();
  connector.streamConnected = true;
  for (const book of connector.bookCache.values()) book.receivedTimestamp = 1_000;
  const cached = await connector.getOrderBooks();
  assert.equal(cached[0].timestamp, 1_000);
  assert.equal(cached[0].receivedTimestamp, 1_000);
  assert.equal(calls.length, 3);
  for (const token of ['a', 'b']) connector.bookFetchedAt.set(token, Date.now() - 20_000);
  const updated = await connector.getOrderBooks();
  assert.equal(calls.length, 5);
  assert.ok(updated[0].timestamp >= first[0].timestamp);
});

test('targeted forced CLOB reads bypass cache and fail closed on network errors', async () => {
  const { connector, calls, fail } = pmHarness();
  await connector.getOrderBooks();
  const fresh = await connector.getOrderBooks({ tokenIds: ['a'], force: true });
  assert.equal(fresh.length, 1);
  assert.equal(calls.length, 4);
  fail();
  await assert.rejects(connector.getOrderBooks({ tokenIds: ['a'], force: true }), /unavailable/);
});

test('a mismatched CLOB token cannot be returned under another market identity', async () => {
  const connector = new PolymarketPublicMarketDataConnector({ fetchJson: async (url) => url.includes('/markets?') ? [market] : { asset_id: 'wrong', asks: [{ price: 0.4, size: 10 }] } });
  assert.deepEqual(await connector.getOrderBooks(), []);
  assert.equal(connector.bookCache.size, 0);
});

test('a stream delta without a full snapshot is not an executable book', () => {
  const cache = new Map();
  applyMarketStreamEvent(cache, { event_type: 'price_change', price_changes: [{ asset_id: 'x', side: 'SELL', price: '.3', size: '100' }] });
  assert.equal(cache.size, 0);
});

test('replaced stream events cannot disconnect the new socket; empty targets unsubscribe', async () => {
  const sockets = [];
  class Socket {
    readyState = 0;
    events = new Map();
    addEventListener(type, fn) { this.events.set(type, fn); }
    emit(type, data) { this.events.get(type)?.(data); }
    send() {}
    close() { this.readyState = 3; this.emit('close'); }
  }
  const { connector } = pmHarness({ webSocketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  await connector.getOrderBooks();
  sockets[0].readyState = 1;
  sockets[0].emit('open');
  connector.ensureMarketStream([{ tokenId: 'a' }]);
  sockets[1].readyState = 1;
  sockets[1].emit('open');
  sockets[0].emit('close');
  assert.equal(connector.streamConnected, true);
  await connector.getOrderBooks({ events: [] });
  assert.equal(connector.streamSocket, null);
  assert.equal(connector.streamConnected, false);
  assert.equal(connector.heartbeat, null);
});

test('provider gate serializes calls and honors Retry-After without request storms', async () => {
  let now = 1_000;
  const gate = new RequestGate({ now: () => now });
  let calls = 0;
  const failure = () => { calls += 1; throw Object.assign(new Error('HTTP 429'), { retryAfterMs: 90_000 }); };
  const results = await Promise.allSettled([gate.run(failure), gate.run(failure)]);
  assert.ok(results.every((result) => result.status === 'rejected'));
  assert.equal(calls, 1);
  assert.equal(gate.retryAt, 91_000);
  now = 91_001;
  assert.equal(await gate.run(() => 42), 42);
  assert.equal(gate.blocked, false);
  assert.equal(retryAfterMs('30', now), 30_000);
  assert.equal(retryAfterMs(new Date(200_000).toUTCString(), 100_000), 100_000);
});

test('OddsPapi quota exhaustion stops all sports and subsequent scan retries', async () => {
  let calls = 0;
  const connector = new OddsPapiPinnacleConnector({ apiKey: 'test', requestGapMs: 0, fetchJson: async () => { calls += 1; throw new Error('Request limit exceeded'); } });
  await assert.rejects(connector.getEvents(), /limit/);
  await connector.getEvents();
  await connector.getQuotes();
  assert.equal(calls, 1);
  assert.equal(connector.getStatus().retryPaused, true);
  assert.ok(connector.getStatus().nextRetryAt > Date.now() + 50 * 60_000);
});

test('composite forced revalidation selects the source and propagates its failure', async () => {
  let unrelatedCalls = 0;
  const composite = new CompositeBookmakerConnector([
    { name: 'Pinnacle', getStatus: () => ({ source: 'oddspapi-rest' }), getQuotes: async () => { throw new Error('quota'); } },
    { name: 'BetBoom', getStatus: () => ({ source: 'api-sport-rest' }), getQuotes: async () => { unrelatedCalls += 1; return []; } }
  ]);
  await assert.rejects(composite.getQuotes({ sourceName: 'OddsPapi', force: true }), /quota/);
  assert.equal(unrelatedCalls, 0);
  assert.deepEqual(await composite.getQuotes({ sourceName: 'OddsPapi' }), []);
});

test('composite reports fetched and executable quote capabilities per provider', async () => {
  const connector = {
    name: 'MelBet',
    getStatus: () => ({ source: 'pulsescore-rest', connected: true }),
    getQuotes: async () => [
      { id: 'reference', referenceOnly: true },
      { id: 'mapping', mappingOnly: true },
      { id: 'actionable' }
    ]
  };
  const composite = new CompositeBookmakerConnector([connector]);

  await composite.getQuotes({});
  const status = composite.getStatus();

  assert.equal(status.quotesFetched, 3);
  assert.equal(status.referenceQuoteCount, 1);
  assert.equal(status.mappingOnlyQuoteCount, 1);
  assert.equal(status.actionableQuoteCount, 1);
  assert.equal(status.sources[0].quotesFetched, 3);
  assert.equal(status.sources[0].referenceQuoteCount, 1);
  assert.equal(status.sources[0].mappingOnlyQuoteCount, 1);
  assert.equal(status.sources[0].actionableQuoteCount, 1);
});
