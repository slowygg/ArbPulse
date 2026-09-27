import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ODDSCORP_PROBE_CONTRACT,
  parseBookmakerDiscoveryResponse,
  probeApiSportAccess,
  redactProviderSecrets
} from '../diagnostics/provider_access.js';

const secret = 'provider-secret-value';
const checkedAt = Date.parse('2030-01-01T10:00:00Z');

const apiSportMatch = {
  id: 42,
  status: 'notstarted',
  startTimestamp: Date.parse('2030-01-01T12:00:00Z'),
  category: { name: 'Counter-Strike 2' },
  tournament: { name: 'CS2 Test League' },
  homeTeam: { name: 'Alpha' },
  awayTeam: { name: 'Bravo' },
  hasBkOdds: { betboom: true },
  oddsBk: {
    betboom: {
      isBettingActive: true,
      markets: [{
        id: 702,
        name: 'Result (2 way)',
        hasArgument: false,
        stakeKeys: ['W1', 'W2'],
        stakes: [
          { key: 'W1', factor: 1.8, changedAt: checkedAt - 1_000 },
          { key: 'W2', factor: 2.1, changedAt: checkedAt - 1_000 }
        ]
      }]
    }
  }
};

const response = (status, payload, { malformed = false } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => {
    if (malformed) throw new SyntaxError('Unexpected token');
    return payload;
  }
});

const run = (fetchImpl, apiKey = secret) => probeApiSportAccess({
  apiKey,
  bookmakers: ['betboom'],
  fetchImpl,
  now: () => checkedAt
});

test('API-Sport probe accepts HTTP 200 and summarizes fixtures and quotes', async () => {
  let requestedUrl;
  let authorization;
  const result = await run(async (url, options) => {
    requestedUrl = url;
    authorization = options.headers.Authorization;
    return response(200, { matches: [apiSportMatch] });
  });

  assert.equal(authorization, secret);
  assert.equal(requestedUrl.includes(secret), false);
  assert.equal(result.authStatus, 'AUTH_OK');
  assert.equal(result.authenticated, true);
  assert.equal(result.connected, true);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.eventsFetched, 1);
  assert.equal(result.quotesFetched, 2);
  assert.equal(result.actionableQuoteCount, 2);
  assert.equal(result.referenceQuoteCount, 0);
  assert.equal(result.mappingOnlyQuoteCount, 0);
  assert.deepEqual(result.details.bookmakerIdsObserved, ['betboom']);
  assert.deepEqual(result.details.marketIdsObserved, ['702']);
  assert.equal(result.details.prematchEventCount, 1);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

for (const [httpStatus, authStatus] of [
  [401, 'AUTH_REJECTED'],
  [403, 'ENTITLEMENT_OR_FORBIDDEN'],
  [429, 'RATE_LIMITED'],
  [500, 'PROVIDER_ERROR']
]) {
  test(`API-Sport probe classifies HTTP ${httpStatus} as ${authStatus}`, async () => {
    const result = await run(async () => response(httpStatus, { message: `Provider failure ${httpStatus}` }));
    assert.equal(result.httpStatus, httpStatus);
    assert.equal(result.authStatus, authStatus);
    assert.equal(result.connected, false);
  });
}

test('API-Sport probe classifies timeout without exposing credentials', async () => {
  const timeout = new Error(`Timeout while using ${secret}`);
  timeout.name = 'TimeoutError';
  const result = await run(async () => { throw timeout; });
  assert.equal(result.authStatus, 'TIMEOUT');
  assert.equal(result.errorCode, 'TIMEOUT');
  assert.equal(result.lastError.includes(secret), false);
});

test('API-Sport probe rejects malformed JSON as a provider response error', async () => {
  const result = await run(async () => response(200, null, { malformed: true }));
  assert.equal(result.authStatus, 'AUTH_OK');
  assert.equal(result.status, 'MALFORMED_RESPONSE');
  assert.equal(result.errorCode, 'MALFORMED_JSON');
  assert.equal(result.connected, false);
});

test('API-Sport probe fails closed when the credential is missing', async () => {
  let calls = 0;
  const result = await run(async () => { calls += 1; }, '');
  assert.equal(calls, 0);
  assert.equal(result.configured, false);
  assert.equal(result.credentialPresent, false);
  assert.equal(result.authStatus, 'NOT_CONFIGURED');
  assert.equal(result.errorCode, 'MISSING_CREDENTIAL');
});

test('provider redaction removes explicit secrets and credential query parameters', () => {
  const source = `request failed: https://vendor.example/events?token=${secret}&sport=cs2 Authorization=${secret}`;
  const redacted = redactProviderSecrets(source, [secret]);
  assert.equal(redacted.includes(secret), false);
  assert.match(redacted, /token=%5Bredacted%5D|token=\[redacted\]/);
  assert.match(redacted, /Authorization=\[redacted\]/i);
});

test('future ODDSCORP contract discovers bookmaker IDs from a mocked response', () => {
  const bookmakers = parseBookmakerDiscoveryResponse({
    data: [
      { id: 'dynamic-a', name: 'Dynamic A' },
      { bookmaker_id: 'dynamic-b', title: 'Dynamic B' }
    ]
  });
  assert.equal(ODDSCORP_PROBE_CONTRACT.bookmakersPath, '/bookmakers');
  assert.equal(ODDSCORP_PROBE_CONTRACT.eventsPath, '/events');
  assert.equal(ODDSCORP_PROBE_CONTRACT.bookmakerIdSource, '/bookmakers');
  assert.deepEqual(bookmakers, [
    { id: 'dynamic-a', name: 'Dynamic A' },
    { id: 'dynamic-b', name: 'Dynamic B' }
  ]);
});
