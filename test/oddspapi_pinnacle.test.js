import test from 'node:test';
import assert from 'node:assert/strict';
import { mapPinnacleWinnerQuotes } from '../connectors/bookmakers/oddspapi_pinnacle.js';

test('OddsPapi Pinnacle winner market maps to one quote per team', () => {
  const fixture = {
    fixtureId: 'id-cs2', sportId: 17, tournamentName: 'ESL Pro League',
    participant1Name: 'Team Spirit', participant2Name: 'Natus Vincere', startsAt: '2026-09-23T18:00:00.000Z'
  };
  const payload = { bookmakerOdds: { pinnacle: {
    bookmakerIsActive: true, suspended: false, fixturePath: 'https://pinnacle.example/event',
    markets: { '171': { marketActive: true, outcomes: {
      '171': { players: { '0': { active: true, price: 1.8, limit: 500, changedAt: '2026-09-23T17:59:59.000Z' } } },
      '172': { players: { '0': { active: true, price: 2.1, limit: 400, changedAt: '2026-09-23T17:59:59.000Z' } } }
    } } }
  } } };
  const quotes = mapPinnacleWinnerQuotes(fixture, payload, { observedAt: 1_000, maxStakeRub: 9_000 });
  assert.equal(quotes.length, 2);
  assert.deepEqual(quotes.map((quote) => quote.outcome), ['Team Spirit', 'Natus Vincere']);
  assert.deepEqual(quotes.map((quote) => quote.odds), [1.8, 2.1]);
  assert.equal(quotes[0].maxStakeRub, 9_000);
  assert.equal(quotes[0].providerLimit, 500);
  assert.equal(quotes[0].timestamp, 1_000);
});

test('OddsPapi mapping accepts a fixture already normalized by the connector', () => {
  const fixture = {
    id: 'id-cs2-normalized', sportId: 17, marketId: '171', league: 'CS2',
    homeTeam: 'Team Quazar', awayTeam: 'Misa eSports', startsAt: '2026-09-23T08:00:00.000Z'
  };
  const payload = { bookmakerOdds: { pinnacle: {
    bookmakerIsActive: true, suspended: false,
    markets: { '171': { marketActive: true, outcomes: {
      '171': { players: { '0': { active: true, price: 1.352 } } },
      '172': { players: { '0': { active: true, price: 3.06 } } }
    } } }
  } } };
  const quotes = mapPinnacleWinnerQuotes(fixture, payload, { observedAt: 2_000 });
  assert.deepEqual(quotes.map((quote) => quote.outcome), ['Team Quazar', 'Misa eSports']);
});
