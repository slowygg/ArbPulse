import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authorizeOperatorRequest, operatorCredentialConfigured, requiresOperatorAuthorization } from '../app/operator_auth.js';

const token = 'a1'.repeat(32);
const credential = (value = token) => `Basic ${Buffer.from(`operator:${value}`).toString('base64')}`;
const request = (headers = {}, method = 'POST') => ({ method, headers: {
  host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787',
  'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
  'x-arbpulse-operator-action': '1', authorization: credential(), ...headers
} });
const check = (req, secret = token) => authorizeOperatorRequest(req, { token: secret, port: 8787 });

test('real operator routes are protected while PAPER rehearsal keeps its existing flow', () => {
  const real = { paperMode: false, liveTradingEnabled: true };
  const paper = { paperMode: true, liveTradingEnabled: false };
  for (const path of ['/api/canary', '/api/canary/preflight', '/api/canary/c1/book-accepted',
    '/api/canary/c1/confirm-real-pm', '/api/canary/c1/reconcile', '/api/preparation/window',
    '/api/shadow/prepare-trade', '/api/execution/prepare', '/api/execution/e1/confirm',
    '/api/preparation/orientation', '/api/settings']) {
    assert.equal(requiresOperatorAuthorization(path === '/api/canary' ? 'GET' : 'POST', path, real), true, path);
    assert.equal(requiresOperatorAuthorization('POST', path, paper), false, path);
  }
  assert.equal(requiresOperatorAuthorization('GET', '/api/health', real), false);
  assert.equal(requiresOperatorAuthorization('PUT', '/api/settings', real), true);
  assert.equal(requiresOperatorAuthorization('POST', '/api/future-sensitive-route', real), true);
  const main = readFileSync(new URL('../app/main.js', import.meta.url), 'utf8');
  assert.match(main, /requiresOperatorAuthorization\(request\.method, url\.pathname, settings\)/);
  assert.match(main, /server\.listen\(settings\.port, '127\.0\.0\.1'/);
});

test('missing, weak, forged or malformed credentials cannot authorize real actions', () => {
  assert.equal(operatorCredentialConfigured(token), true);
  assert.equal(operatorCredentialConfigured('guess-me'), false);
  assert.deepEqual(check(request(), ''), { ok: false, status: 503, error: 'OPERATOR_AUTH_NOT_CONFIGURED' });
  for (const authorization of [undefined, 'Bearer forged', credential('b2'.repeat(32)), 'Basic !!!', credential('guess-me')]) {
    const result = check(request({ authorization }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
    assert.equal(JSON.stringify(result).includes(token), false);
  }
  assert.deepEqual(check(request()), { ok: true });
});

test('cross-origin, CSRF form, missing Origin, and DNS rebinding fail before credential use', () => {
  const cases = [
    request({ origin: 'http://evil.example' }),
    request({ 'sec-fetch-site': 'cross-site' }),
    request({ origin: undefined }),
    request({ 'x-arbpulse-operator-action': undefined }),
    request({ 'content-type': 'application/x-www-form-urlencoded' }),
    request({ host: 'evil.example:8787', origin: 'http://evil.example:8787' }),
    request({ origin: 'null' }),
    request({ origin: 'http://127.0.0.1:8788' })
  ];
  for (const forged of cases) assert.equal(check(forged).status, 403);
  assert.equal(check(request({ origin: undefined }, 'GET')).ok, true);
  assert.equal(check(request({ origin: 'http://evil.example' }, 'GET')).status, 403);
  assert.equal(check(request({ 'sec-fetch-site': 'cross-site' }, 'GET')).status, 403);
});
