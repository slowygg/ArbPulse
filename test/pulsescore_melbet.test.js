import test from 'node:test';
import assert from 'node:assert/strict';
import { PulseScoreMelbetConnector, mapPulseScoreEvent, mapPulseScoreWinnerQuotes } from '../connectors/bookmakers/pulsescore_melbet.js';

const event = {
  eventId: '4001',
  sport: 'esports',
  league: 'Counter-Strike 2',
  home: 'K27',
  away: 'CYBERSHOKE Esports',
  live: false,
  startTime: '2030-09-24T15:00:00Z',
  markets: [{
    canonicalMarket: 'OTHER',
    rawName: 'Result (2 way)',
    period: 'FULL_TIME',
    isActive: true,
    selections: [
      { canonicalOutcome: 'HOME', rawName: 'Win1', odds: 1.55, isActive: true },
      { canonicalOutcome: 'AWAY', rawName: 'Win2', odds: 2.3, isActive: true }
    ]
  }]
};

test('PulseScore maps explicit MelBet HOME/AWAY labels as mapping-only references', () => {
  assert.equal(mapPulseScoreEvent(event).homeTeam, 'K27');
  const quotes = mapPulseScoreWinnerQuotes(event, { observedAt: Date.parse('2030-09-24T10:00:00Z') });
  assert.deepEqual(quotes.map((quote) => [quote.providerOutcomeRole, quote.outcome, quote.odds]), [
    ['home', 'K27', 1.55],
    ['away', 'CYBERSHOKE Esports', 2.3]
  ]);
  assert.ok(quotes.every((quote) => quote.referenceOnly && quote.mappingOnly && quote.explicitOutcomeLabels));
});

test('PulseScore connector caches its free-tier request and never exposes the key in the URL', async () => {
  let calls = 0;
  let requestUrl;
  const connector = new PulseScoreMelbetConnector({
    apiKey: 'secret-key',
    fetchJson: async (url, key) => {
      calls += 1;
      requestUrl = url;
      assert.equal(key, 'secret-key');
      return { events: [event] };
    }
  });
  assert.equal((await connector.getEvents()).length, 1);
  assert.equal((await connector.getQuotes()).length, 2);
  assert.equal(calls, 1);
  assert.equal(requestUrl.includes('secret-key'), false);
  assert.equal(connector.getStatus().connected, true);
});
