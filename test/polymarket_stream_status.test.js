import test from 'node:test';
import assert from 'node:assert/strict';
import { PolymarketPublicMarketDataConnector } from '../connectors/polymarket/market_data.js';
import { meaningfulProviderTransition, polymarketProviderModel } from '../web/provider-status.js';

const market = { id: '1', conditionId: 'condition', outcomes: ['Alpha', 'Beta'], clobTokenIds: ['a', 'b'], sportsMarketType: 'moneyline', gameStartTime: '2030-01-01T18:00:00Z', sports: { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta' } };
const subscribed = [{ tokenId: 'a' }, { tokenId: 'b' }];
const rotated = [{ tokenId: 'b' }, { tokenId: 'c' }];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSocket {
  readyState = 0;
  events = new Map();
  addEventListener(type, fn) { this.events.set(type, fn); }
  emit(type, data) { this.events.get(type)?.(data); }
  send() {}
  close() { this.readyState = 3; this.emit('close'); }
}

async function setup(options = {}) {
  const sockets = [];
  const connector = new PolymarketPublicMarketDataConnector({
    ...options,
    fetchJson: async (url) => {
      if (url.includes('/markets?')) return [market];
      return { asset_id: new URL(url).searchParams.get('token_id'), timestamp: '1000', asks: [{ price: '0.4', size: '100' }] };
    },
    webSocketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }
  });
  await connector.getOrderBooks();
  test.after(() => connector.stopRealtime());
  return { connector, sockets };
}

function openSocket(socket) { socket.readyState = 1; socket.emit('open'); }
function remoteClose(socket) { socket.readyState = 3; socket.emit('close'); }

/** Mirrors web/app.js providerModels(): a healthy Polymarket reports REALTIME/ONLINE, otherwise OFFLINE. */
function label(status) { return status.connected ? (status.realtime ? 'REALTIME' : 'ONLINE') : 'OFFLINE'; }

/** Mirrors web/app.js recordProviderActivity(): only label changes are recorded. */
function recorder() {
  const samples = [];
  return {
    sample(status) {
      samples.push(label(status));
      return label(status);
    },
    transitions() {
      const result = [];
      for (let index = 1; index < samples.length; index += 1) {
        if (samples[index - 1] !== samples[index]) result.push(`${samples[index - 1]} → ${samples[index]}`);
      }
      return result;
    }
  };
}

test('connected socket with the same subscription reports ONLINE', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  const before = connector.getStatus();
  assert.equal(before.connected, true);
  assert.equal(before.transportConnected, true);
  connector.ensureMarketStream(subscribed);
  assert.equal(sockets.length, 1, 'an unchanged subscription must not rebuild the socket');
  assert.equal(connector.getStatus().connected, true);
});

test('controlled subscription rotation never reports OFFLINE', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  const seen = recorder();
  seen.sample(connector.getStatus());
  connector.ensureMarketStream(rotated);
  assert.equal(sockets.length, 2, 'a changed subscription rebuilds the socket');
  assert.equal(sockets[0].readyState, 3, 'the previous socket is closed by the planned swap');
  seen.sample(connector.getStatus());
  assert.equal(connector.getStatus().connected, true, 'planned replacement must stay connected');
  assert.equal(connector.getStatus().realtime, true);
  assert.deepEqual(seen.transitions(), [], 'the rotation must not appear in the activity stream');
});

test('replacement socket opening keeps the provider ONLINE', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  const seen = recorder();
  seen.sample(connector.getStatus());
  connector.ensureMarketStream(rotated);
  seen.sample(connector.getStatus());
  openSocket(sockets[1]);
  seen.sample(connector.getStatus());
  assert.equal(connector.getStatus().connected, true);
  assert.equal(connector.getStatus().realtime, true);
  assert.equal(connector.streamConnected, true);
  assert.deepEqual(seen.transitions(), []);
});

test('a real unexpected socket close reports OFFLINE exactly once', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  const seen = recorder();
  seen.sample(connector.getStatus());
  remoteClose(sockets[0]);
  seen.sample(connector.getStatus());
  assert.equal(connector.getStatus().connected, false, 'a real close must surface immediately');
  seen.sample(connector.getStatus());
  seen.sample(connector.getStatus());
  assert.deepEqual(seen.transitions(), ['REALTIME → OFFLINE']);
});

test('a successful reconnect after a real outage reports ONLINE exactly once', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  remoteClose(sockets[0]);
  const seen = recorder();
  seen.sample(connector.getStatus());
  connector.ensureMarketStream(subscribed);
  assert.equal(sockets.length, 2);
  seen.sample(connector.getStatus(), 'reconnecting socket stays OFFLINE until it opens');
  assert.equal(connector.getStatus().connected, false, 'no grace window may hide an ongoing outage');
  openSocket(sockets[1]);
  seen.sample(connector.getStatus());
  seen.sample(connector.getStatus());
  assert.deepEqual(seen.transitions(), ['OFFLINE → REALTIME']);
});

test('zero fresh books with a connected socket keeps transport ONLINE', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  for (const book of connector.bookCache.values()) book.receivedTimestamp = Date.now() - 60_000;
  connector.marketsLoadedAt = Date.now() - 60_000;
  const status = connector.getStatus();
  assert.equal(status.freshBookCount, 0);
  assert.equal(status.transportConnected, true);
  assert.equal(status.connected, true, '0 fresh books is not a transport outage');
  assert.equal(label(status), 'REALTIME');
});

test('Polymarket diagnostics distinguish source time from local receipt time', async () => {
  const { connector } = await setup();
  const status = connector.getStatus();
  assert.equal(status.lastOrderBookSourceAt, 1_000);
  assert.ok(status.lastOrderBookUpdateAt > status.lastOrderBookSourceAt);
  assert.equal(status.staleBookCount, status.orderBookCount);
});

test('a usable Polymarket stream update notifies the local refresh observer without network I/O', async () => {
  const updates = [];
  const { sockets } = await setup({ onOrderBookUpdate: (timing) => updates.push(timing) });
  openSocket(sockets[0]);
  sockets[0].emit('message', { data: JSON.stringify({ event_type: 'price_change', timestamp: '2000', price_changes: [{ asset_id: 'a', side: 'SELL', price: '0.39', size: '25' }] }) });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].source, 'polymarket');
  assert.deepEqual(updates[0].changes.map((change) => change.tokenId), ['a']);
  assert.equal(updates[0].changes[0].sourceTimestamp, 2_000);
});

test('a replacement socket that never opens eventually reports OFFLINE', async () => {
  const { connector, sockets } = await setup({ streamReplacementTimeoutMs: 30 });
  openSocket(sockets[0]);
  connector.ensureMarketStream(rotated);
  assert.equal(connector.getStatus().connected, true, 'the grace window keeps the planned swap stable');
  await sleep(60);
  const status = connector.getStatus();
  assert.equal(status.transportConnected, false, 'a timed-out replacement must not stay connected');
  assert.equal(status.connected, false, 'a failed replacement must surface OFFLINE');
  assert.equal(label(status), 'OFFLINE');
});

test('a market list reload boundary never reports OFFLINE while the source is healthy', async () => {
  const { connector } = await setup();
  connector.ensureMarketStream([]); // no bookmaker events => no stream subscription
  assert.equal(connector.streamTokenSignature, '');
  for (const book of connector.bookCache.values()) book.receivedTimestamp = Date.now() - 120_000;
  connector.marketsLoadedAt = Date.now() - 31_000; // past one cache TTL, reload not finished yet
  assert.equal(connector.getStatus().connected, true, 'a pending routine reload is not an outage');
  assert.equal(label(connector.getStatus()), 'ONLINE');
});

test('an in-flight market reload keeps the source ONLINE; a stale idle source reports OFFLINE', async () => {
  const { connector } = await setup();
  connector.ensureMarketStream([]); // no bookmaker events => status falls back to the market source
  for (const book of connector.bookCache.values()) book.receivedTimestamp = Date.now() - 120_000;
  connector.marketsLoadedAt = Date.now() - 120_000;
  connector.marketRequest = Promise.resolve([]); // reload currently running
  assert.equal(connector.getStatus().connected, true, 'an in-flight reload is not an outage');
  connector.marketRequest = null;
  assert.equal(connector.getStatus().connected, false, 'a genuinely stale idle source reports OFFLINE');
});

test('a failed market source reload reports OFFLINE until it succeeds again', async () => {
  let marketsFail = false;
  const connector = new PolymarketPublicMarketDataConnector({
    fetchJson: async (url) => {
      if (url.includes('/markets?')) {
        if (marketsFail) throw new Error('gamma down');
        return [market];
      }
      return { asset_id: new URL(url).searchParams.get('token_id'), timestamp: '1000', asks: [{ price: '0.4', size: '100' }] };
    },
    webSocketFactory: () => { throw new Error('no stream expected'); }
  });
  await connector.getMarkets();
  assert.equal(connector.getStatus().connected, true);
  marketsFail = true;
  await assert.rejects(connector.getMarkets({ force: true }), /gamma down/);
  assert.equal(connector.getStatus().connected, false, 'a real source failure must surface OFFLINE');
  assert.equal(label(connector.getStatus()), 'OFFLINE');
  marketsFail = false;
  connector.marketRetryAt = 0; // retry window elapsed
  await connector.getMarkets({ force: true });
  assert.equal(connector.getStatus().connected, true, 'a successful reload restores ONLINE');
});

test('a replacement socket error reports OFFLINE without waiting for the grace window', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  connector.ensureMarketStream(rotated);
  assert.equal(connector.getStatus().connected, true);
  sockets[1].emit('error');
  assert.equal(connector.getStatus().connected, false);
  assert.equal(label(connector.getStatus()), 'OFFLINE');
});

test('standalone socket error recovers OFFLINE to ONLINE exactly once', async () => {
  const { connector, sockets } = await setup();
  openSocket(sockets[0]);
  const labels = [];
  const sample = () => labels.push(polymarketProviderModel(connector.getStatus()).label);
  sample();
  sockets[0].emit('error');
  sample();
  sample();
  connector.ensureMarketStream(subscribed);
  assert.equal(sockets.length, 2, 'a standalone error must detach the failed socket so reconnect can start');
  sample();
  openSocket(sockets[1]);
  sample();
  sample();
  const transitions = labels.slice(1).map((next, index) => meaningfulProviderTransition(labels[index], next)).filter(Boolean);
  assert.deepEqual(transitions, ['REALTIME → OFFLINE', 'OFFLINE → REALTIME']);
});

test('closed stream reconnects independently of REST/full scans and stop prevents restart', async () => {
  const { connector, sockets } = await setup({ reconnectBaseMs: 5 });
  openSocket(sockets[0]);
  const source = connector.bookCache.get('a').timestamp;
  remoteClose(sockets[0]); remoteClose(sockets[0]);
  await sleep(25);
  assert.equal(sockets.length, 2); assert.equal(connector.getStatus().connected, false);
  openSocket(sockets[1]);
  assert.equal(connector.getStatus().connected, true);
  assert.equal(connector.bookCache.get('a').timestamp, source);
  connector.stopRealtime(); await sleep(20);
  connector.ensureMarketStream(subscribed); assert.equal(sockets.length, 2);
});

test('stream subscription starts before slow REST book bootstrap resolves', async () => {
  let release;
  const sockets = [];
  const pending = new Promise((resolve) => { release = resolve; });
  const connector = new PolymarketPublicMarketDataConnector({
    fetchJson: async (url) => url.includes('/markets?') ? [market] : await pending,
    webSocketFactory: () => { const s = new FakeSocket(); sockets.push(s); return s; }
  });
  const request = connector.getOrderBooks();
  await sleep(5);
  assert.equal(sockets.length, 1);
  release({ asset_id: 'a', timestamp: '1000', asks: [] });
  await request; connector.stopRealtime();
});
