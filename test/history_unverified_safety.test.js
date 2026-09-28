import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/database.js';
import { Repository } from '../storage/repositories.js';

const draft = (changes = {}) => ({
  matchKey: 'betboom-event-1|polymarket-market-1|MATCH_WINNER',
  eventId: 'betboom-event-1',
  marketId: 'polymarket-market-1',
  homeTeam: 'Alpha',
  awayTeam: 'Beta',
  marketType: 'winner',
  sourceMode: 'live',
  qualityVersion: 2,
  bookmaker: { name: 'BetBoom', odds: 2.1 },
  bestAsk: 0.4,
  vwap: 0.405,
  executableEdge: 0.3616,
  rawArbRoiPct: 36.16,
  executableGuaranteedRoiPct: 36.16,
  executableGuaranteedProfit: 1_800,
  potentialProfitRub: 1_800,
  maxExecutableRub: 10_000,
  bookmakerStakeRub: 5_000,
  polymarketCostUsdc: 62.5,
  ...changes
});

test('an unverified mapping exposes orientationVerified=false so History cannot claim a payout', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  repository.syncOpportunities([draft({
    status: 'UNVERIFIED_MAPPING',
    bookmaker: { name: 'BetBoom', odds: 2.1, orientationVerified: false, orientationEvidence: 'NONE' }
  })], 1_000);

  const [record] = repository.listOpportunityQuality().records;
  assert.equal(record.orientationVerified, false);
  assert.equal(record.orientationEvidence, 'NONE');
  assert.equal(record.status, 'UNVERIFIED_MAPPING');

  // The raw / theoretical figures must survive untouched.
  assert.equal(record.rawArbRoiPct, 36.16);
  assert.equal(record.executableGuaranteedRoiPct, 36.16);
  assert.equal(record.executableGuaranteedProfit, 1_800);

  database.close();
});

test('a provider-verified orientation keeps its guaranteed figures visible', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  repository.syncOpportunities([draft({
    status: 'EXECUTABLE',
    bookmaker: { name: 'BetBoom', odds: 2.1, orientationVerified: true, orientationEvidence: 'PROVIDER_TEAM_ID' }
  })], 1_000);

  const [record] = repository.listOpportunityQuality().records;
  assert.equal(record.orientationVerified, true);
  assert.equal(record.orientationEvidence, 'PROVIDER_TEAM_ID');
  assert.equal(record.status, 'EXECUTABLE');
  assert.equal(record.rawArbRoiPct, 36.16);

  database.close();
});

test('an explicit false orientation wins over a previously verified snapshot', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);

  repository.syncOpportunities([draft({
    status: 'EXECUTABLE',
    bookmaker: { name: 'BetBoom', odds: 2.1, orientationVerified: true, orientationEvidence: 'PROVIDER_TEAM_ID' }
  })], 1_000);
  repository.syncOpportunities([draft({
    status: 'UNVERIFIED_MAPPING',
    bookmaker: { name: 'BetBoom', odds: 1.9, orientationVerified: false, orientationEvidence: 'NONE' }
  })], 2_000);

  const [record] = repository.listOpportunityQuality().records;
  assert.equal(record.orientationVerified, false);
  assert.equal(record.status, 'UNVERIFIED_MAPPING');

  database.close();
});
