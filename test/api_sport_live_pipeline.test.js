import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSportBookmakerConnector } from '../connectors/bookmakers/api_sport.js';
import { OpportunityDetector } from '../opportunities/detector.js';
import { Repository } from '../storage/repositories.js';
import { openDatabase } from '../storage/database.js';
import { settings as defaults } from '../config/settings.js';
import { MATCH_WINNER_MARKET_ID } from '../normalization/markets.js';

const BOOKMAKERS = ['betboom', 'melbet', 'pari', 'marathon'];

function winnerBoard(updatedAt, orientation = 'ids') {
  const identity = orientation === 'ids'
    ? [{ teamId: 'team-alpha' }, { teamId: 'team-beta' }]
    : orientation === 'names'
      ? [{ teamName: 'Alpha' }, { teamName: 'Beta' }]
      : orientation === 'mismatched-ids'
        ? [{ teamId: 'wrong-alpha' }, { teamId: 'wrong-beta' }]
        : orientation === 'ambiguous-names'
          ? [{ teamName: 'Unknown' }, { teamName: 'Unknown' }]
          : [{}, {}];
  return {
    updatedAt,
    isBettingActive: true,
    markets: [{
      name: { en: 'Match Winner' },
      oddsStage: 'match',
      hasArgument: false,
      stakeKeys: ['w1', 'w2'],
      stakes: [
        { key: 'w1', factor: 2.1, ...identity[0], lines: [{ argument: null, factor: 2.1, dateUpdateMs: updatedAt }] },
        { key: 'w2', factor: 1.8, ...identity[1], lines: [{ argument: null, factor: 1.8, dateUpdateMs: updatedAt }] }
      ]
    }]
  };
}

function fixture({ discipline, now, status = 'inprogress', bookmaker = 'betboom', orientation = 'ids' }) {
  const live = status === 'inprogress';
  return {
    id: `${discipline === 'dota2' ? 2 : 1}${BOOKMAKERS.indexOf(bookmaker) + 1}01`,
    status,
    startTimestamp: live ? now - 5 * 60_000 : now + 60 * 60_000,
    category: { name: discipline === 'dota2' ? 'Dota 2' : 'Counter Strike 2' },
    tournament: { name: discipline === 'dota2' ? 'Dota Pro Circuit' : 'ESL Pro League' },
    homeTeam: { id: 'team-alpha', name: 'Alpha' },
    awayTeam: { id: 'team-beta', name: 'Beta' },
    hasBkOdds: { [bookmaker]: true },
    oddsBk: { [bookmaker]: winnerBoard(now, orientation) }
  };
}

function polymarketBook({ discipline, now, status = 'inprogress' }) {
  const live = status === 'inprogress';
  return {
    id: `poly:${discipline}:beta:${live ? 'live' : 'prematch'}`,
    tokenId: `token:${discipline}:beta:${live ? 'live' : 'prematch'}`,
    sport: 'esports',
    discipline,
    phase: live ? 'live' : 'prematch',
    league: discipline === 'dota2' ? 'Dota Pro Circuit' : 'ESL Pro League',
    homeTeam: 'Alpha',
    awayTeam: 'Beta',
    startsAt: new Date(live ? now - 5 * 60_000 : now + 60 * 60_000).toISOString(),
    market: 'match winner',
    outcome: 'Beta',
    asks: [{ price: 0.48, shares: 1_000 }],
    timestamp: now,
    sourceTimestamp: now,
    receivedTimestamp: now,
    processedTimestamp: now,
    source: 'polymarket-live'
  };
}

function detectorHarness({ discipline = 'cs2', status = 'inprogress', bookmaker = 'betboom', orientation = 'ids', bookDiscipline = discipline } = {}) {
  const now = Date.now();
  const match = fixture({ discipline, now, status, bookmaker, orientation });
  const book = polymarketBook({ discipline: bookDiscipline, now, status });
  const apiSport = new ApiSportBookmakerConnector({
    apiKey: 'test-only',
    bookmakers: [bookmaker],
    horizonDays: 1,
    fetchJson: async () => [match]
  });
  const polymarketConnector = {
    getMarkets: async () => [book],
    getOrderBooks: async () => [book]
  };
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const detector = new OpportunityDetector({
    bookmakerConnector: apiSport,
    polymarketConnector,
    repository,
    getSettings: () => ({ ...defaults, bankRub: 100_000, paperMode: true, usdcRubRate: 80 })
  });
  return { database, detector };
}

for (const discipline of ['cs2', 'dota2']) {
  for (const bookmaker of BOOKMAKERS) {
    test(`API-Sport ${discipline} LIVE ${bookmaker} explicit team IDs reach an actionable PAPER opportunity`, async (t) => {
      const { database, detector } = detectorHarness({ discipline, bookmaker });
      t.after(() => database.close());
      const opportunities = await detector.refresh();
      assert.equal(detector.getSourceEvents().bookmaker.length, 1);
      assert.equal(detector.getSourceEvents().bookmaker[0].phase, 'live');
      assert.equal(detector.getSourceEvents().bookmaker[0].discipline, discipline);
      const opportunity = opportunities.find((candidate) => candidate.status === 'EXECUTABLE');
      assert.ok(opportunity, 'deterministically oriented Match Winner must be actionable in PAPER');
      assert.equal(opportunity.phase, 'live');
      assert.equal(opportunity.bookmaker.orientationVerified, true);
      assert.equal(opportunity.bookmaker.orientationEvidence, 'PROVIDER_TEAM_ID');
      assert.equal(opportunity.bookmaker.independentQuoteVerified, false);
      assert.equal(opportunity.providerRawStatus, 'inprogress');
      assert.equal(opportunity.bookmakerMarketId, MATCH_WINNER_MARKET_ID);
    });
  }
}

for (const discipline of ['cs2', 'dota2']) {
  test(`API-Sport ${discipline} PREMATCH explicit team names reach an actionable PAPER opportunity`, async (t) => {
    const { database, detector } = detectorHarness({ discipline, status: 'notstarted', bookmaker: discipline === 'cs2' ? 'betboom' : 'melbet', orientation: 'names' });
    t.after(() => database.close());
    const opportunities = await detector.refresh();
    const opportunity = opportunities.find((candidate) => candidate.status === 'EXECUTABLE');
    assert.ok(opportunity);
    assert.equal(opportunity.phase, 'prematch');
    assert.equal(opportunity.bookmaker.orientationEvidence, 'PROVIDER_TEAM_NAME');
  });
}

test('undocumented API-Sport W1/W2 stays UNVERIFIED_MAPPING', async (t) => {
  const { database, detector } = detectorHarness({ orientation: 'undocumented' });
  t.after(() => database.close());
  const opportunities = await detector.refresh();
  assert.ok(opportunities.length > 0);
  assert.ok(opportunities.every((opportunity) => opportunity.status === 'UNVERIFIED_MAPPING'));
  assert.ok(opportunities.every((opportunity) => opportunity.bookmaker.orientationEvidence === 'NONE'));
});

for (const orientation of ['ambiguous-names', 'mismatched-ids']) {
  test(`API-Sport ${orientation} fails closed`, async (t) => {
    const { database, detector } = detectorHarness({ orientation });
    t.after(() => database.close());
    const opportunities = await detector.refresh();
    assert.ok(opportunities.length > 0);
    assert.ok(opportunities.every((opportunity) => opportunity.status === 'UNVERIFIED_MAPPING'));
    assert.ok(opportunities.every((opportunity) => opportunity.bookmaker.orientationVerified === false));
  });
}

for (const status of ['finished', 'cancelled', 'unknown']) {
  test(`API-Sport ${status} event cannot reach an opportunity`, async (t) => {
    const { database, detector } = detectorHarness({ status });
    t.after(() => database.close());
    assert.deepEqual(await detector.refresh(), []);
    assert.deepEqual(detector.getSourceEvents().bookmaker, []);
  });
}

test('API-Sport live event cannot match a different esports discipline', async (t) => {
  const { database, detector } = detectorHarness({ discipline: 'cs2', bookDiscipline: 'dota2' });
  t.after(() => database.close());
  assert.deepEqual(await detector.refresh(), []);
});
