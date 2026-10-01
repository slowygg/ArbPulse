import test from 'node:test';
import assert from 'node:assert/strict';
import { OpportunityDetector, assessBookmakerQuote, reconcilePositionalOutcomeMappings } from '../opportunities/detector.js';
import { Repository } from '../storage/repositories.js';
import { openDatabase } from '../storage/database.js';
import { settings as defaults } from '../config/settings.js';

test('detector revalidation forces only the selected sources and preserves unrelated observations', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const now = Date.now();
  const event = { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', startsAt: new Date(now + 3_600_000).toISOString(), market: 'winner', timestamp: now, receivedTimestamp: now, processedTimestamp: now };
  const quote = { ...event, id: 'quote', outcome: 'Alpha', bookmakerName: 'BetBoom', bookmakerSlug: 'betboom', sourceName: 'API-Sport', odds: 2, maxStakeRub: 10_000, stakeStepRub: 10, url: 'https://betboom.ru/' };
  const book = { ...event, id: 'market', outcome: 'Beta', tokenId: 'beta', source: 'polymarket-live', asks: [{ price: 0.41, shares: 1_000 }] };
  const calls = [];
  let block = false;
  let paperMode = true;
  const detector = new OpportunityDetector({ repository, getSettings: () => ({ ...defaults, bankRub: 100_000, paperMode, usdcRubRate: 80 }),
    bookmakerConnector: { name: 'API-Sport', getEvents: async () => [{ ...event, id: 'fixture', bookmakers: ['BetBoom'] }], getQuotes: async (options) => { calls.push(['quotes', options]); if (block) throw new Error('quota'); return [quote]; } },
    polymarketConnector: { getMarkets: async () => [book], getOrderBooks: async (options) => { calls.push(['books', options]); return [book]; } }
  });
  const [opportunity] = await detector.refresh();
  assert.equal(opportunity.status, 'EXECUTABLE');
  const updatedBefore = repository.getOpportunity(opportunity.id).updateCount;
  calls.length = 0;
  const fresh = await detector.revalidate(opportunity.id);
  assert.equal(fresh.id, opportunity.id);
  assert.equal(fresh.status, 'EXECUTABLE');
  assert.ok(calls.every(([, options]) => options.force && options.events.length === 1));
  assert.equal(calls.find(([method]) => method === 'quotes')[1].sourceName, 'API-Sport');
  assert.deepEqual(calls.find(([method]) => method === 'books')[1].tokenIds, ['beta']);
  assert.equal(repository.getOpportunity(opportunity.id).updateCount, updatedBefore);
  paperMode = false;
  calls.length = 0;
  await detector.revalidate(opportunity.id);
  assert.equal(calls.find(([method]) => method === 'quotes')[1].sourceName, undefined);
  paperMode = true;
  block = true;
  await assert.rejects(detector.revalidate(opportunity.id), /quota/);
  database.close();
});

test('a Polymarket delta rescan uses cached token evidence and does not disappear unrelated opportunities', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const now = Date.now();
  const event = { sport: 'esports', discipline: 'cs2', phase: 'live', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', startsAt: new Date(now + 3_600_000).toISOString(), market: 'winner', timestamp: now, sourceTimestamp: now, receivedTimestamp: now };
  const quote = { ...event, id: 'quote:a', outcome: 'Alpha', odds: 2.4, bookmakerName: 'PARI', bookmakerSlug: 'pari', sourceName: 'API-Sport', maxStakeRub: 10_000, stakeStepRub: 10, orientationVerified: true };
  const book = { ...event, id: 'market:a', outcome: 'Beta', tokenId: 'beta', source: 'polymarket-live', asks: [{ price: 0.35, shares: 1_000 }] };
  let fullReads = 0;
  const detector = new OpportunityDetector({ repository, getSettings: () => ({ ...defaults, usdcRubRate: 80 }),
    bookmakerConnector: {
      name: 'API-Sport', getEvents: async () => [{ ...event, id: 'fixture' }], getQuotes: async () => { fullReads += 1; return [quote]; },
      getNormalizedQuotes: () => [quote]
    },
    polymarketConnector: {
      getMarkets: async () => [book], getOrderBooks: async () => [book], getCachedOrderBooks: ({ tokenIds }) => tokenIds.includes('beta') ? [book] : []
    }
  });
  const [initial] = await detector.refresh();
  await detector.refresh({ polymarketTokenIds: ['beta'] });
  assert.equal(fullReads, 1, 'token-scoped refresh must not re-fetch all bookmaker quotes');
  assert.equal(repository.getOpportunity(initial.id).lifecycleStatus, 'ACTIVE');
  assert.equal(detector.getLastRefreshTiming().scope, 'polymarket-delta');
  database.close();
});

test('a fresh cached Polymarket book satisfies a bookmaker delta without a second book fetch', async () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const now = Date.now();
  const event = { sport: 'esports', discipline: 'cs2', phase: 'live', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', startsAt: new Date(now + 3_600_000).toISOString(), market: 'winner', timestamp: now, sourceTimestamp: now, receivedTimestamp: now };
  const quote = { ...event, id: 'quote:a', outcome: 'Alpha', odds: 2.4, bookmakerName: 'PARI', bookmakerSlug: 'pari', sourceName: 'API-Sport', maxStakeRub: 10_000, stakeStepRub: 10, orientationVerified: true };
  const book = { ...event, id: 'market:a', outcome: 'Beta', tokenId: 'beta', source: 'polymarket-live', asks: [{ price: 0.35, shares: 1_000 }] };
  let bookFetches = 0;
  const detector = new OpportunityDetector({ repository, getSettings: () => ({ ...defaults, usdcRubRate: 80 }),
    bookmakerConnector: { name: 'API-Sport' },
    polymarketConnector: {
      getMarkets: async () => [book],
      getCachedOrderBooks: ({ tokenIds }) => tokenIds.includes('beta') ? [book] : [],
      getOrderBooks: async () => { bookFetches += 1; return [book]; }
    }
  });
  await detector.refresh({ scopedQuotes: [quote] });
  assert.equal(bookFetches, 0);
  assert.equal(detector.getLastRefreshTiming().scope, 'bookmaker-delta');
  database.close();
});

test('independent bookmaker verification compares the same outcome across distinct feeds', () => {
  const event = { sport: 'esports', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', startsAt: '2030-01-01T12:00:00Z', market: 'winner', outcome: 'Alpha' };
  const target = { ...event, sourceName: 'API-Sport', bookmakerName: 'MelBet', odds: 2 };
  const closePeer = { ...event, sourceName: 'IndependentVerifier', bookmakerName: 'PARI', odds: 1.9 };
  const sameFeed = { ...event, sourceName: 'API-Sport', bookmakerName: 'BetBoom', odds: 2.01 };

  const verified = assessBookmakerQuote(target, [target, closePeer, sameFeed], 0.08);
  assert.equal(verified.verified, true);
  assert.equal(verified.reference.sourceName, 'IndependentVerifier');
  assert.equal(verified.sourceCount, 2);

  assert.equal(assessBookmakerQuote(target, [target, { ...closePeer, odds: 1.2 }], 0.08).verified, false);
  assert.equal(assessBookmakerQuote(target, [target, sameFeed], 0.08).verified, false);
});

test('detector blocks an executable P1/P2 quote until its team mapping is independently verified', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const now = Date.now();
  const event = { sport: 'esports', league: 'CS2', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', startsAt: new Date(now + 3_600_000).toISOString(), market: 'winner', timestamp: now, receivedTimestamp: now };
  const quote = { ...event, id: 'api:w1', outcome: 'CYBERSHOKE', odds: 2, bookmakerName: 'MelBet', bookmakerSlug: 'melbet', sourceName: 'API-Sport', maxStakeRub: 10_000, stakeStepRub: 10, requiresIndependentOrientation: true };
  const book = { ...event, id: 'poly:k27', outcome: 'K27', tokenId: 'k27', source: 'polymarket-live', asks: [{ price: 0.4, shares: 1_000 }], processedTimestamp: now };
  const detector = new OpportunityDetector({ repository, getSettings: () => ({ ...defaults, usdcRubRate: 80 }), bookmakerConnector: {}, polymarketConnector: {} });
  const [draft] = detector.buildDrafts([quote], [book], now);
  assert.equal(draft.status, 'UNVERIFIED_MAPPING');
  assert.match(draft.reason, /P1\/P2/);
  database.close();
});

test('detector fails closed when two rematches are both inside the matching tolerance', () => {
  const database = openDatabase(':memory:');
  const repository = new Repository(database);
  const now = Date.now();
  const base = { sport: 'esports', discipline: 'cs2', phase: 'prematch', league: 'CS2', homeTeam: 'Alpha', awayTeam: 'Beta', market: 'winner' };
  const quote = {
    ...base, id: 'quote', startsAt: new Date(now + 60 * 60_000).toISOString(), outcome: 'Alpha', odds: 2.4,
    bookmakerName: 'BetBoom', bookmakerSlug: 'betboom', sourceName: 'API-Sport', maxStakeRub: 10_000, stakeStepRub: 10,
    timestamp: now, sourceTimestamp: now, receivedTimestamp: now, orientationVerified: true, requiresIndependentOrientation: false
  };
  const book = (eventId, offsetMs) => ({
    ...base, id: `book:${eventId}`, eventId, startsAt: new Date(now + 60 * 60_000 + offsetMs).toISOString(), outcome: 'Beta',
    tokenId: `token:${eventId}`, source: 'polymarket-live', asks: [{ price: 0.35, shares: 1_000 }],
    timestamp: now, sourceTimestamp: now, receivedTimestamp: now
  });
  const detector = new OpportunityDetector({ repository, getSettings: () => ({ ...defaults, minPotentialProfitRub: 0 }), bookmakerConnector: {}, polymarketConnector: {} });
  assert.deepEqual(detector.buildDrafts([quote], [book('first', 0), book('second', 30 * 60_000)], now), []);
  database.close();
});

test('positional team mapping is reconciled per event only when the complete price pairs clearly agree', () => {
  const event = { sport: 'esports', league: 'CS2', startsAt: '2030-01-01T12:00:00Z', market: 'winner', sourceName: 'API-Sport', bookmakerName: 'MelBet', requiresIndependentOrientation: true };
  const k27Quotes = [
    { ...event, id: 'api:k27:match-winner:melbet:w1', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'CYBERSHOKE', odds: 1.55, providerOutcomeRole: 'w1' },
    { ...event, id: 'api:k27:match-winner:melbet:w2', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'K27', odds: 2.3, providerOutcomeRole: 'w2' }
  ];
  const k27Books = [
    { ...event, id: 'poly:cyber', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'CYBERSHOKE', asks: [{ price: 0.41 }] },
    { ...event, id: 'poly:k27', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'K27', asks: [{ price: 0.6 }] }
  ];
  const corrected = reconcilePositionalOutcomeMappings(k27Quotes, k27Books);
  assert.deepEqual(corrected.map((quote) => [quote.outcome, quote.odds]), [['K27', 1.55], ['CYBERSHOKE', 2.3]]);
  assert.ok(corrected.every((quote) => quote.mappingVerification === 'polymarket-pair-reconciled'));

  const imperialQuotes = [
    { ...event, id: 'api:imperial:match-winner:melbet:w1', homeTeam: 'Imperial', awayTeam: 'Galorys', outcome: 'Imperial', odds: 1.25, providerOutcomeRole: 'w1' },
    { ...event, id: 'api:imperial:match-winner:melbet:w2', homeTeam: 'Imperial', awayTeam: 'Galorys', outcome: 'Galorys', odds: 3.55, providerOutcomeRole: 'w2' }
  ];
  const imperialBooks = [
    { ...event, id: 'poly:imperial', homeTeam: 'Imperial', awayTeam: 'Galorys', outcome: 'Imperial', asks: [{ price: 0.71 }] },
    { ...event, id: 'poly:galorys', homeTeam: 'Imperial', awayTeam: 'Galorys', outcome: 'Galorys', asks: [{ price: 0.3 }] }
  ];
  assert.deepEqual(
    reconcilePositionalOutcomeMappings(imperialQuotes, imperialBooks).map((quote) => [quote.outcome, quote.odds]),
    [['Imperial', 1.25], ['Galorys', 3.55]]
  );
});

test('a generic explicit mapping-only feed resolves P1/P2 labels without validating its stale price', () => {
  const base = { sport: 'esports', league: 'CS2', startsAt: '2030-01-01T12:00:00Z', market: 'winner', bookmakerName: 'MelBet' };
  const positional = [
    { ...base, id: 'api:k27:match-winner:melbet:w1', sourceName: 'API-Sport', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'CYBERSHOKE', odds: 1.55, providerOutcomeRole: 'w1', requiresIndependentOrientation: true },
    { ...base, id: 'api:k27:match-winner:melbet:w2', sourceName: 'API-Sport', homeTeam: 'CYBERSHOKE', awayTeam: 'K27', outcome: 'K27', odds: 2.3, providerOutcomeRole: 'w2', requiresIndependentOrientation: true }
  ];
  const exact = [
    { ...base, id: 'mapping:home', sourceName: 'IndependentMapping', homeTeam: 'K27', awayTeam: 'CYBERSHOKE', outcome: 'K27', odds: 1.4, providerOutcomeRole: 'home', explicitOutcomeLabels: true, mappingOnly: true, referenceOnly: true },
    { ...base, id: 'mapping:away', sourceName: 'IndependentMapping', homeTeam: 'K27', awayTeam: 'CYBERSHOKE', outcome: 'CYBERSHOKE', odds: 2.7, providerOutcomeRole: 'away', explicitOutcomeLabels: true, mappingOnly: true, referenceOnly: true }
  ];
  const corrected = reconcilePositionalOutcomeMappings([...positional, ...exact], []);
  assert.deepEqual(corrected.slice(0, 2).map((quote) => [quote.outcome, quote.homeTeam, quote.awayTeam]), [
    ['K27', 'K27', 'CYBERSHOKE'],
    ['CYBERSHOKE', 'K27', 'CYBERSHOKE']
  ]);
  assert.ok(corrected.slice(0, 2).every((quote) => quote.mappingVerification === 'explicit:IndependentMapping' && !quote.requiresIndependentOrientation));
  assert.equal(assessBookmakerQuote(corrected[0], corrected, 0.08).verified, false);
});
