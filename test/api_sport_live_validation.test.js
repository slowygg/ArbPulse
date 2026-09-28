import test from 'node:test';
import assert from 'node:assert/strict';
import { runApiSportLiveValidation, summarizeApiSportLivePayload } from '../diagnostics/api_sport_live_validation.js';

const fixture = (bookmaker = 'betboom') => ({
  id: 11, status: 'inprogress', startTimestamp: Date.parse('2030-01-01T00:00:00Z'),
  category: { name: 'Counter Strike' }, tournament: { name: 'Test' },
  homeTeam: { id: 1, name: 'Alpha' }, awayTeam: { id: 2, name: 'Beta' },
  oddsBk: { [bookmaker]: { updatedAt: 100, isBettingActive: true, markets: [{ slug: 'match-winner', stakeKeys: ['w1', 'w2'], stakes: [{ teamId: 1, key: 'w1', factor: 2.1 }, { teamId: 2, key: 'w2', factor: 1.8 }] }] } }
});

test('live validation summarizes only bounded structural evidence', () => {
  const result = summarizeApiSportLivePayload([fixture()]);
  assert.equal(result.eventsFetched, 1);
  assert.equal(result.cs2Count, 1);
  assert.equal(result.liveCount, 1);
  assert.equal(result.bookmakers.betboom.quotes, 2);
  assert.equal(result.bookmakers.betboom.explicitParticipantIdentityObserved, true);
  assert.deepEqual(result.bookmakers.betboom.outcomeKeysObserved, ['w1', 'w2']);
  assert.equal('factor' in result.structuralEvidence[0], false);
});

test('live validation does no network work without a credential', async () => {
  const result = await runApiSportLiveValidation({ apiKey: '', fetchImpl: () => assert.fail('no request expected') });
  assert.equal(result.authStatus, 'NOT_CONFIGURED');
  assert.equal(result.networkRequests, 0);
});

test('live validation hard-caps requests and never returns the credential', async () => {
  const secret = 'local-test-secret';
  let calls = 0;
  const result = await runApiSportLiveValidation({
    apiKey: secret, maxRequests: 99, now: () => Date.parse('2030-01-01T00:00:00Z'),
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.equal(options.headers.Authorization, secret);
      return { ok: true, status: 200, json: async () => [fixture(calls === 1 ? 'betboom' : 'pari')] };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.networkRequests, 2);
  assert.equal(result.requestLimit, 2);
  assert.equal(result.authStatus, 'AUTH_OK');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.bookmakers.betboom.events, 1);
  assert.equal(result.bookmakers.pari.events, 1);
});
