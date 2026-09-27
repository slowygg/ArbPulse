import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiSportBookmakerConnector } from '../connectors/bookmakers/api_sport.js';
import { CompositeBookmakerConnector } from '../connectors/bookmakers/composite.js';
import { OpportunityDetector } from '../opportunities/detector.js';
import { Repository } from '../storage/repositories.js';
import { openDatabase } from '../storage/database.js';
import { settings as defaults } from '../config/settings.js';

const winnerBoard = (updatedAt) => ({
  updatedAt,
  isBettingActive: true,
  markets: [{
    name: { en: 'Match Winner' },
    oddsStage: 'match',
    hasArgument: false,
    stakeKeys: ['w1', 'w2'],
    stakes: [
      { key: 'w1', factor: 2.1, lines: [{ argument: null, factor: 2.1, dateUpdateMs: updatedAt }] },
      { key: 'w2', factor: 1.8, lines: [{ argument: null, factor: 1.8, dateUpdateMs: updatedAt }] }
    ]
  }]
});

function liveFixture(discipline, now, status = 'inprogress') {
  return {
    id: discipline === 'dota2' ? 2002 : 1001,
    status,
    startTimestamp: now - 5 * 60_000,
    category: { name: discipline === 'dota2' ? 'Dota 2' : 'Counter Strike 2' },
    tournament: { name: discipline === 'dota2' ? 'Dota Pro Circuit' : 'ESL Pro League' },
    homeTeam: { name: 'Alpha' },
    awayTeam: { name: 'Beta' },
    hasBkOdds: { betboom: true },
    oddsBk: { betboom: winnerBoard(now) }
  };
}

function polymarketBook(discipline, now) {
  return {
    id: `poly:${discipline}:beta`,
    tokenId: `token:${discipline}:beta`,
    sport: 'esports',
    discipline,
    league: discipline === 'dota2' ? 'Dota Pro Circuit' : 'ESL Pro League',
    homeTeam: 'Alpha',
    awayTeam: 'Beta',
    startsAt: new Date(now - 5 * 60_000).toISOString(),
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

function explicitMappingQuotes(discipline, now) {
  const event = {
    sport: 'esports',
    discipline,
    league: discipline === 'dota2' ? 'Dota Pro Circuit' : 'ESL Pro League',
    homeTeam: 'Alpha',
    awayTeam: 'Beta',
    startsAt: new Date(now - 5 * 60_000).toISOString(),
    market: 'match winner',
    bookmakerName: 'BetBoom',
    sourceName: 'PulseScore',
    explicitOutcomeLabels: true,
    mappingOnly: true,
    referenceOnly: true,
    timestamp: now,
    sourceTimestamp: now,
    receivedTimestamp: now,
    processedTimestamp: now
  };
  return [
    { ...event, id: `mapping:${discipline}:home`, outcome: 'Alpha', odds: 2.05, providerOutcomeRole: 'home' },
    { ...event, id: `mapping:${discipline}:away`, outcome: 'Beta', odds: 1.82, providerOutcomeRole: 'away' }
  ];
}

function detectorHarness({ discipline = 'cs2', status = 'inprogress', bookDiscipline = discipline, includeMapping = true } = {}) {
  const now = Date.now();
  const fixture = liveFixture(discipline, now, status);
  const book = polymarketBook(bookDiscipline, now);
  const apiSport = new ApiSportBookmakerConnector({
    apiKey: 'test-only',
    bookmakers: ['betboom'],
    horizonDays: 1,
    fetchJson: async () => [fixture]
  });
  const mappingConnector = {
    name: 'PulseScore',
    getEvents: async () => [],
    getQuotes: async () => includeMapping ? explicitMappingQuotes(discipline, now) : [],
    getStatus: () => ({ source: 'pulsescore-rest', connected: true, bookmaker: 'BetBoom' })
  };
  const bookmakerConnector = new CompositeBookmakerConnector([apiSport, mappingConnector]);
  const polymarketConnector = {
    getMarkets: async () => [book],
    getOrderBooks: async () => [book]
  };
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const detector = new OpportunityDetector({
    bookmakerConnector,
    polymarketConnector,
    repository,
    getSettings: () => ({ ...defaults, paperMode: true })
  });
  return { database, detector };
}

for (const discipline of ['cs2', 'dota2']) {
  test(`API-Sport ${discipline} live Match Winner reaches the PAPER detector`, async (t) => {
    const { database, detector } = detectorHarness({ discipline });
    t.after(() => database.close());
    const opportunities = await detector.refresh();
    assert.equal(detector.getSourceEvents().bookmaker.length, 1);
    assert.equal(detector.getSourceEvents().bookmaker[0].phase, 'live');
    assert.equal(detector.getSourceEvents().bookmaker[0].discipline, discipline);
    const executable = opportunities.find((opportunity) => opportunity.status === 'EXECUTABLE');
    assert.ok(executable);
    assert.equal(executable.phase, 'live');
    assert.equal(executable.discipline, discipline);
    assert.equal(executable.providerRawStatus, 'inprogress');
    const quality = detector.repository.listOpportunityQuality();
    assert.equal(quality.records[0].phase, 'live');
    assert.equal(quality.records[0].discipline, discipline);
    assert.equal(quality.records[0].rawArbRoiPct, executable.rawArbRoiPct);
    assert.equal(quality.records[0].executableGuaranteedRoiPct, executable.executableGuaranteedRoiPct);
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

test('API-Sport live positional odds remain non-actionable without orientation evidence', async (t) => {
  const { database, detector } = detectorHarness({ includeMapping: false });
  t.after(() => database.close());
  const opportunities = await detector.refresh();
  assert.ok(opportunities.length > 0);
  assert.ok(opportunities.every((opportunity) => opportunity.status === 'UNVERIFIED_MAPPING'));
});
