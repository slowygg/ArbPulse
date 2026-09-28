import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FunnelCounters,
  FunnelRingBuffer,
  RejectionReason,
  abortScan,
  endScan,
  evaluateFunnelInvariants,
  getFunnelSummary,
  incrementFunnelCounter,
  recordOpportunityStatus,
  recordRejectionReason,
  resetRingBuffer,
  startScan
} from '../diagnostics/funnel.js';

const expectedCounters = [
  'bookmakerEvents', 'bookmakerEventsMatched', 'bookmakerEventsUnmatched', 'eventCandidatePairs',
  'marketCandidates', 'marketsMatched', 'marketsUnmatched',
  'bookmakerQuotesFetched', 'bookmakerQuoteCandidates', 'bookmakerQuotesFresh', 'bookmakerQuotesStale',
  'polymarketBooksFetched', 'polymarketBookCandidates', 'polymarketBooksFresh', 'polymarketBooksStale',
  'matchedPairsFreshBookmaker', 'matchedPairsFreshPolymarket', 'matchedPairsFreshBoth',
  'mappingCandidates', 'mappingsVerified', 'mappingsUnverified',
  'verificationCandidates', 'quotesVerifiedIndependent', 'quotesVerificationFailed',
  'positiveOpportunities', 'theoreticalOnlyOpportunities', 'executableOpportunities'
];

const validCounts = () => ({
  ...Object.fromEntries(expectedCounters.map((name) => [name, 0])),
  bookmakerEvents: 5, bookmakerEventsMatched: 2, bookmakerEventsUnmatched: 3,
  marketCandidates: 4, marketsMatched: 3, marketsUnmatched: 1,
  bookmakerQuoteCandidates: 6, bookmakerQuotesFresh: 5, bookmakerQuotesStale: 1,
  polymarketBookCandidates: 8, polymarketBooksFresh: 6, polymarketBooksStale: 2,
  mappingCandidates: 2, mappingsVerified: 1, mappingsUnverified: 1,
  verificationCandidates: 6, quotesVerifiedIndependent: 4, quotesVerificationFailed: 2,
  positiveOpportunities: 3, theoreticalOnlyOpportunities: 2, executableOpportunities: 1
});

test('funnel exposes only canonical production counters', () => {
  assert.deepEqual(Object.keys(new FunnelCounters().counts), expectedCounters);
});

test('counter increments reject unknown names and invalid amounts', () => {
  const counters = new FunnelCounters();
  counters.increment('bookmakerEvents', 2);
  assert.equal(counters.counts.bookmakerEvents, 2);
  assert.throws(() => counters.increment('matchedEvents'), /Unknown funnel counter/);
  assert.throws(() => counters.increment('bookmakerEvents', -1), /Invalid funnel increment/);
});

test('rejection reason enum contains exactly the canonical codes', () => {
  assert.deepEqual(Object.values(RejectionReason).sort(), [
    'BELOW_THRESHOLD', 'DISCIPLINE_MISMATCH', 'EDGE_OUTLIER', 'INSUFFICIENT_LIQUIDITY',
    'INVALID_MARKET', 'NO_BOOKMAKER_ODDS', 'NO_MATCHING_EVENT', 'NO_MATCHING_MARKET',
    'NO_OPPOSITE_OUTCOME', 'NO_WINNER_MARKET', 'REFERENCE_ONLY_ODDS', 'STALE_QUOTES', 'TEAM_NAME_MISMATCH',
    'TIME_WINDOW_MISMATCH', 'UNVERIFIED', 'UNVERIFIED_MAPPING'
  ]);
});

test('free-form rejection text cannot become an aggregation key', () => {
  const counters = new FunnelCounters();
  assert.throws(() => counters.recordRejection('Below edge or profit threshold.'), /Unknown funnel rejection reason/);
  assert.deepEqual(counters.rejectionReasons, {});
});

test('bookmaker event invariant detects both valid and invalid partitions', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).bookmakerEvents, true);
  counts.bookmakerEventsUnmatched--;
  assert.equal(evaluateFunnelInvariants(counts).bookmakerEvents, false);
});

test('logical market invariant detects both valid and invalid partitions', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).markets, true);
  counts.marketsUnmatched++;
  assert.equal(evaluateFunnelInvariants(counts).markets, false);
});

test('bookmaker quote freshness invariant uses candidate quotes', () => {
  const counts = validCounts();
  counts.bookmakerQuotesFetched = 10;
  assert.equal(evaluateFunnelInvariants(counts).bookmakerQuotes, true);
  counts.bookmakerQuotesFetched = 100;
  assert.equal(evaluateFunnelInvariants(counts).bookmakerQuotes, true);
  counts.bookmakerQuotesFresh--;
  assert.equal(evaluateFunnelInvariants(counts).bookmakerQuotes, false);
});

test('Polymarket freshness invariant uses candidate books', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).polymarketBooks, true);
  counts.polymarketBooksStale++;
  assert.equal(evaluateFunnelInvariants(counts).polymarketBooks, false);
});

test('mapping invariant partitions every mapping candidate once', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).mappings, true);
  counts.mappingsUnverified++;
  assert.equal(evaluateFunnelInvariants(counts).mappings, false);
});

test('verification invariant partitions every verification candidate once', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).verification, true);
  counts.quotesVerificationFailed--;
  assert.equal(evaluateFunnelInvariants(counts).verification, false);
});

test('positive opportunity invariant partitions theoretical and executable results', () => {
  const counts = validCounts();
  assert.equal(evaluateFunnelInvariants(counts).opportunities, true);
  counts.executableOpportunities++;
  assert.equal(evaluateFunnelInvariants(counts).opportunities, false);
});

test('positive opportunities are partitioned and canonical statuses are aggregated', () => {
  resetRingBuffer();
  startScan(100);
  recordOpportunityStatus({ status: 'EXECUTABLE', potentialProfitRub: 50 });
  recordOpportunityStatus({ status: 'VERIFIED', potentialProfitRub: 10 });
  recordOpportunityStatus({ status: 'THEORETICAL', theoreticalEdge: 0.03 });
  endScan(125);
  const snapshot = getFunnelSummary().current;
  assert.equal(snapshot.counts.positiveOpportunities, 3);
  assert.equal(snapshot.counts.executableOpportunities, 1);
  assert.equal(snapshot.counts.theoreticalOnlyOpportunities, 2);
  assert.deepEqual(snapshot.rejectionReasons, { BELOW_THRESHOLD: 1, INSUFFICIENT_LIQUIDITY: 1 });
});

test('zero and negative opportunities do not enter the positive funnel', () => {
  resetRingBuffer();
  startScan();
  recordOpportunityStatus({ status: 'VERIFIED', potentialProfitRub: 0, theoreticalEdge: 0 });
  recordOpportunityStatus({ status: 'VERIFIED', potentialProfitRub: -20, theoreticalEdge: -0.01 });
  endScan();
  assert.equal(getFunnelSummary().current.counts.positiveOpportunities, 0);
});

test('rejections are counted exactly by the stage that records them', () => {
  resetRingBuffer();
  startScan();
  recordRejectionReason(RejectionReason.STALE_QUOTES, 2);
  recordRejectionReason(RejectionReason.UNVERIFIED_MAPPING);
  endScan();
  assert.deepEqual(getFunnelSummary().current.rejectionReasons, {
    STALE_QUOTES: 2,
    UNVERIFIED_MAPPING: 1
  });
});

test('completed snapshot is immutable from subsequent counter changes', () => {
  const counters = new FunnelCounters();
  counters.increment('bookmakerEvents');
  const snapshot = counters.snapshot(100, 120);
  counters.increment('bookmakerEvents');
  assert.equal(snapshot.counts.bookmakerEvents, 1);
  assert.equal(snapshot.durationMs, 20);
});

test('ring buffer caps at twenty and returns defensive copies', () => {
  const buffer = new FunnelRingBuffer(20);
  for (let index = 0; index < 21; index++) buffer.push({ timestamp: index, counts: {}, rejectionReasons: {}, invariants: {} });
  const recent = buffer.getRecent();
  recent[0].timestamp = 999;
  assert.equal(buffer.getRecent().length, 20);
  assert.equal(buffer.getRecent()[0].timestamp, 1);
});

test('aborted scans never appear as completed live snapshots', () => {
  resetRingBuffer();
  startScan();
  incrementFunnelCounter('bookmakerEvents', 10);
  abortScan();
  assert.equal(getFunnelSummary().current, null);
});

test('summary contains only completed scans and their invariant results', () => {
  resetRingBuffer();
  startScan(1_000);
  endScan(1_015);
  startScan(2_000);
  endScan(2_025);
  const summary = getFunnelSummary();
  assert.equal(summary.recent.length, 2);
  assert.equal(summary.current.durationMs, 25);
  assert.ok(Object.values(summary.current.invariants).every(Boolean));
});
