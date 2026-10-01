import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHealthServices, sanitizeHealthText, serializeBookmakerHealth } from '../app/health.js';

test('health serialization exposes provider truth but never credential values', () => {
  const secret = 'do-not-leak-api-key';
  const services = buildHealthServices({
    bookmaker: {
      source: 'api-sport-rest', configured: true, credentialPresent: true, status: 'PAUSED', statusReason: 'AUTH_REJECTED',
      connected: false, transportConnected: false, dataStatus: 'NO_EVENTS', bookmakers: ['BetBoom', 'MelBet', 'PARI', 'Marathon'],
      fixtureCount: 0, quoteCount: 0, apiKey: secret, authorization: `Bearer ${secret}`,
      lastError: `GET https://provider.invalid/data?api_key=${secret} Authorization: Bearer ${secret}`
    },
    polymarket: { status: 'ONLINE', connected: true, transportConnected: true, dataStatus: 'EMPTY', freshBookCount: 0, streamTokenSignature: secret },
    trading: { connected: false, privateKey: secret },
    notifications: { connected: false, botToken: secret }
  });
  const json = JSON.stringify(services);
  assert.equal(json.includes(secret), false);
  assert.equal(services.bookmaker.credentialPresent, true);
  assert.deepEqual(services.bookmaker.bookmakers, ['BetBoom', 'MelBet', 'PARI', 'Marathon']);
  assert.equal(services.polymarket.transportConnected, true);
  assert.equal('apiKey' in services.bookmaker, false);
  assert.equal('streamTokenSignature' in services.polymarket, false);
  assert.equal('privateKey' in services.trading, false);
  assert.equal('botToken' in services.notifications, false);
});

test('health text redacts URLs, query credentials, headers, and private-key-shaped values', () => {
  const message = 'https://host.invalid/x?token=abc Authorization: Bearer abc x-api-key=abc 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const redacted = sanitizeHealthText(message);
  assert.doesNotMatch(redacted, /host\.invalid|Bearer abc|x-api-key=abc|0xaaaa/);
  assert.match(redacted, /redacted/);
});

test('bookmaker health is an explicit allow-list', () => {
  const result = serializeBookmakerHealth({ status: 'ONLINE', connected: true, arbitraryInternalState: 'hidden', pending: 99 });
  assert.deepEqual(result, { status: 'ONLINE', connected: true });
});

test('bookmaker health exposes bounded raw-market diagnostic summary', () => {
  const result = serializeBookmakerHealth({ rawMarketDiagnostics: { enabled: true, captured: ['betboom'], failed: 0, directory: 'local-only' } });
  assert.deepEqual(result.rawMarketDiagnostics, { enabled: true, captured: ['betboom'], failed: 0, directory: 'local-only' });
});
