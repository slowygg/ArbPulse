import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesBookmakerFilter, matchesDisciplineFilter, matchesAlertFilters, inferDiscipline, KNOWN_BOOKMAKERS, KNOWN_DISCIPLINES } from '../utils/alert-filters.js';

// Test helper to create a minimal opportunity
function makeOpportunity(overrides = {}) {
  return {
    sport: 'esports',
    league: 'CS2',
    homeTeam: 'Team A',
    awayTeam: 'Team B',
    startsAt: new Date(Date.now() + 3600000).toISOString(),
    bookmaker: {
      name: 'BetBoom',
      sourceName: 'API-Sport',
      outcome: 'Team A',
      odds: 2.0,
      url: 'https://betboom.com/event'
    },
    ...overrides
  };
}

test('filter logic: bookmaker match by name', () => {
  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.ok(matchesBookmakerFilter(opp, ['BetBoom']));
  assert.ok(matchesBookmakerFilter(opp, ['betboom'])); // case insensitive
});

test('filter logic: bookmaker match by sourceName', () => {
  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.ok(matchesBookmakerFilter(opp, ['API-Sport']));
  assert.ok(matchesBookmakerFilter(opp, ['api-sport'])); // case insensitive
});

test('filter logic: non-matching bookmaker returns false', () => {
  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.ok(!matchesBookmakerFilter(opp, ['PARI']));
  assert.ok(!matchesBookmakerFilter(opp, ['MelBet']));
});

test('filter logic: empty bookmakers array allows all', () => {
  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.ok(matchesBookmakerFilter(opp, []));
  assert.ok(matchesBookmakerFilter(opp, undefined));
});

test('filter logic: CS2 discipline inference from sourceName API-Sport', () => {
  const opp = makeOpportunity({ discipline: 'cs2', bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.equal(inferDiscipline(opp), 'cs2');
  assert.ok(matchesDisciplineFilter(opp, ['cs2']));
});

test('filter logic: Dota 2 discipline uses explicit API-Sport metadata', () => {
  const opp = makeOpportunity({ discipline: 'dota2', bookmaker: { name: 'PARI', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.equal(inferDiscipline(opp), 'dota2');
  assert.ok(matchesDisciplineFilter(opp, ['dota2']));
  assert.ok(!matchesDisciplineFilter(opp, ['cs2']));
});

test('filter logic: unknown discipline returns null and fails filter', () => {
  const opp = makeOpportunity({
    sport: 'football',
    league: 'Premier League',
    bookmaker: { name: 'SomeBookie', sourceName: 'Unknown', outcome: 'Team A', odds: 2, url: '' }
  });
  assert.equal(inferDiscipline(opp), null);
  assert.ok(!matchesDisciplineFilter(opp, ['cs2']));
});

test('filter logic: empty disciplines array allows all', () => {
  const opp = makeOpportunity({ bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' } });
  assert.ok(matchesDisciplineFilter(opp, []));
  assert.ok(matchesDisciplineFilter(opp, undefined));
});

test('filter logic: combined filters - both must match', () => {
  const opp = makeOpportunity({
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  assert.ok(matchesAlertFilters(opp, { bookmakers: ['BetBoom'], disciplines: ['cs2'] }));
  assert.ok(!matchesAlertFilters(opp, { bookmakers: ['PARI'], disciplines: ['cs2'] }));
  assert.ok(!matchesAlertFilters(opp, { bookmakers: ['BetBoom'], disciplines: ['dota2'] }));
});

test('filter logic: combined filters - empty allows all', () => {
  const opp = makeOpportunity({
    bookmaker: { name: 'BetBoom', sourceName: 'API-Sport', outcome: 'Team A', odds: 2, url: '' }
  });
  assert.ok(matchesAlertFilters(opp, { bookmakers: [], disciplines: [] }));
  assert.ok(matchesAlertFilters(opp, { bookmakers: [], disciplines: ['cs2'] }));
  assert.ok(matchesAlertFilters(opp, { bookmakers: ['BetBoom'], disciplines: [] }));
});

test('filter logic: known bookmakers list includes expected values', () => {
  assert.deepEqual(KNOWN_BOOKMAKERS, ['BetBoom', 'MelBet', 'PARI', 'Marathon']);
});

test('filter logic: known disciplines list includes expected values', () => {
  assert.deepEqual(KNOWN_DISCIPLINES, ['cs2', 'dota2']);
});
