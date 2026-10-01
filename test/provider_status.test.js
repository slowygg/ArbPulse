import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSportBookmakerConnector } from '../connectors/bookmakers/api_sport.js';
import { bookmakerProviderModel, meaningfulProviderTransition, polymarketProviderModel } from '../web/provider-status.js';

const futureMatch = () => ({
  id: 42,
  status: 'notstarted',
  startTimestamp: Date.now() + 60_000,
  category: { name: 'Counter Strike' },
  tournament: { name: 'Test League' },
  homeTeam: { id: 1, name: 'Alpha' },
  awayTeam: { id: 2, name: 'Beta' },
  oddsBk: {
    betboom: {
      isBettingActive: true,
      markets: [{
        name: { en: 'Result' },
        stakeKeys: ['w1', 'w2'],
        stakes: [{ teamId: 1, factor: 2.2 }, { teamId: 2, factor: 1.7 }]
      }]
    }
  }
});

test('API-Sport without a key remains PAUSED / NOT_CONFIGURED across refreshes', async () => {
  const connector = new ApiSportBookmakerConnector({ apiKey: '', fetchJson: () => assert.fail('no request expected') });
  assert.deepEqual(await connector.getEvents(), []);
  assert.deepEqual(await connector.getEvents(), []);
  const status = connector.getStatus();
  assert.equal(status.status, 'PAUSED');
  assert.equal(status.statusReason, 'NOT_CONFIGURED');
  assert.equal(status.configured, false);
  assert.equal(status.credentialPresent, false);
  assert.equal(bookmakerProviderModel(status).label, 'PAUSED');
});

test('auth rejection and elapsed cooldown stay PAUSED until a retry succeeds', async () => {
  let succeeds = false;
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'local-test-key',
    horizonDays: 1,
    fetchJson: async () => {
      if (succeeds) return [futureMatch()];
      throw Object.assign(new Error('Unauthorized'), { httpStatus: 401, code: 'AUTH_REJECTED', retryAfterMs: 1 });
    }
  });
  await connector.getEvents();
  assert.equal(connector.getStatus().status, 'PAUSED');
  connector.requestGate.retryAt = 0;
  assert.equal(connector.getStatus().status, 'PAUSED', 'an expired timer must not create a false OFFLINE transition');
  succeeds = true;
  await connector.getEvents();
  assert.equal(connector.getStatus().status, 'ONLINE');
});

test('a configured request in flight reports RETRYING and recovery reports ONLINE', async () => {
  let resolveFetch;
  const waiting = new Promise((resolve) => { resolveFetch = resolve; });
  const connector = new ApiSportBookmakerConnector({ apiKey: 'local-test-key', horizonDays: 1, fetchJson: () => waiting });
  const refresh = connector.getEvents();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connector.getStatus().status, 'RETRYING');
  assert.equal(connector.getStatus().retryInFlight, true);
  resolveFetch([futureMatch()]);
  await refresh;
  assert.equal(connector.getStatus().status, 'ONLINE');
});

test('a configured network failure reports OFFLINE and not PAUSED', async () => {
  const connector = new ApiSportBookmakerConnector({
    apiKey: 'local-test-key', horizonDays: 1,
    fetchJson: async () => { throw new Error('network timeout'); }
  });
  await connector.getEvents();
  const status = connector.getStatus();
  assert.equal(status.status, 'OFFLINE');
  assert.equal(status.lastErrorClass, 'NETWORK_ERROR');
  assert.equal(bookmakerProviderModel(status).label, 'OFFLINE');
});

test('provider UI separates transport state from data freshness', () => {
  const model = polymarketProviderModel({ status: 'ONLINE', connected: true, realtime: true, transportConnected: true, freshBookCount: 0, dataStatus: 'EMPTY' });
  assert.equal(model.label, 'REALTIME');
  assert.match(model.detail, /0 fresh books/);
  assert.match(model.detail, /EMPTY/);
});

test('bookmaker cards use bookmaker names while aggregate keeps API-Sport identity', () => {
  const aggregate = bookmakerProviderModel({ source: 'api-sport-websocket', status: 'ONLINE', connected: true, realtime: true, fixtureCount: 4, quoteCount: 8 });
  const pari = bookmakerProviderModel({ source: 'api-sport-websocket', bookmaker: 'PARI', status: 'ONLINE', connected: true, realtime: true, fixtureCount: 2, actionableQuoteCount: 3, freshQuoteCount: 2 });
  assert.equal(aggregate.name, 'API-Sport');
  assert.match(aggregate.detail, /aggregate provider/);
  assert.equal(pari.name, 'PARI');
  assert.match(pari.detail, /3 quotes/);
  assert.match(pari.detail, /2 fresh/);
});

test('activity transitions ignore stable duplicate states', () => {
  assert.equal(meaningfulProviderTransition(undefined, 'PAUSED'), null);
  assert.equal(meaningfulProviderTransition('PAUSED', 'PAUSED'), null);
  assert.equal(meaningfulProviderTransition('PAUSED', 'RETRYING'), 'PAUSED → RETRYING');
  assert.equal(meaningfulProviderTransition('RETRYING', 'ONLINE'), 'RETRYING → ONLINE');
});
