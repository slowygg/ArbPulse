const COUNTER_NAMES = Object.freeze([
  'bookmakerEvents',
  'bookmakerEventsMatched',
  'bookmakerEventsUnmatched',
  'eventCandidatePairs',
  'marketCandidates',
  'marketsMatched',
  'marketsUnmatched',
  'bookmakerQuotesFetched',
  'bookmakerQuoteCandidates',
  'bookmakerQuotesFresh',
  'bookmakerQuotesStale',
  'polymarketBooksFetched',
  'polymarketBookCandidates',
  'polymarketBooksFresh',
  'polymarketBooksStale',
  'matchedPairsFreshBookmaker',
  'matchedPairsFreshPolymarket',
  'matchedPairsFreshBoth',
  'mappingCandidates',
  'mappingsVerified',
  'mappingsUnverified',
  'verificationCandidates',
  'quotesVerifiedIndependent',
  'quotesVerificationFailed',
  'positiveOpportunities',
  'theoreticalOnlyOpportunities',
  'executableOpportunities'
]);

export const RejectionReason = Object.freeze({
  NO_MATCHING_EVENT: 'NO_MATCHING_EVENT',
  TEAM_NAME_MISMATCH: 'TEAM_NAME_MISMATCH',
  TIME_WINDOW_MISMATCH: 'TIME_WINDOW_MISMATCH',
  DISCIPLINE_MISMATCH: 'DISCIPLINE_MISMATCH',
  NO_MATCHING_MARKET: 'NO_MATCHING_MARKET',
  NO_WINNER_MARKET: 'NO_WINNER_MARKET',
  REFERENCE_ONLY_ODDS: 'REFERENCE_ONLY_ODDS',
  NO_BOOKMAKER_ODDS: 'NO_BOOKMAKER_ODDS',
  NO_OPPOSITE_OUTCOME: 'NO_OPPOSITE_OUTCOME',
  STALE_QUOTES: 'STALE_QUOTES',
  UNVERIFIED_MAPPING: 'UNVERIFIED_MAPPING',
  UNVERIFIED: 'UNVERIFIED',
  INSUFFICIENT_LIQUIDITY: 'INSUFFICIENT_LIQUIDITY',
  BELOW_THRESHOLD: 'BELOW_THRESHOLD',
  EDGE_OUTLIER: 'EDGE_OUTLIER',
  INVALID_MARKET: 'INVALID_MARKET'
});

const CANONICAL_REASONS = new Set(Object.values(RejectionReason));

export class FunnelCounters {
  constructor() {
    this.counts = Object.fromEntries(COUNTER_NAMES.map((name) => [name, 0]));
    this.rejectionReasons = {};
  }

  increment(name, value = 1) {
    if (!COUNTER_NAMES.includes(name)) throw new Error(`Unknown funnel counter: ${name}`);
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`Invalid funnel increment: ${name}`);
    this.counts[name] += amount;
  }

  recordRejection(reason, value = 1) {
    if (!CANONICAL_REASONS.has(reason)) throw new Error(`Unknown funnel rejection reason: ${reason}`);
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`Invalid funnel rejection increment: ${reason}`);
    if (amount === 0) return;
    this.rejectionReasons[reason] = (this.rejectionReasons[reason] ?? 0) + amount;
  }

  snapshot(startedAt, completedAt = Date.now()) {
    const counts = { ...this.counts };
    return {
      timestamp: completedAt,
      durationMs: Math.max(0, completedAt - startedAt),
      counts,
      rejectionReasons: { ...this.rejectionReasons },
      invariants: evaluateFunnelInvariants(counts)
    };
  }
}

export class FunnelRingBuffer {
  constructor(maxSize = 20) {
    this.maxSize = maxSize;
    this.buffer = [];
  }

  push(snapshot) {
    this.buffer.push(structuredClone(snapshot));
    if (this.buffer.length > this.maxSize) this.buffer.shift();
  }

  getCurrent() {
    return this.buffer.length ? structuredClone(this.buffer.at(-1)) : null;
  }

  getRecent(count = 20) {
    return structuredClone(this.buffer.slice(-count));
  }

  clear() {
    this.buffer.length = 0;
  }
}

let activeScan = null;
const completedScans = new FunnelRingBuffer(20);

export function startScan(startedAt = Date.now()) {
  activeScan = { startedAt, counters: new FunnelCounters() };
}

export function endScan(completedAt = Date.now()) {
  if (!activeScan) return null;
  const snapshot = activeScan.counters.snapshot(activeScan.startedAt, completedAt);
  activeScan = null;
  completedScans.push(snapshot);
  return snapshot;
}

export function abortScan() {
  activeScan = null;
}

export function resetRingBuffer() {
  activeScan = null;
  completedScans.clear();
}

export function getFunnelSummary() {
  return {
    current: completedScans.getCurrent(),
    recent: completedScans.getRecent(20)
  };
}

export function incrementFunnelCounter(name, value = 1) {
  if (!activeScan) return;
  activeScan.counters.increment(name, value);
}

export function recordRejectionReason(reason, value = 1) {
  if (!activeScan) return;
  activeScan.counters.recordRejection(reason, value);
}

export function recordOpportunityStatus(opportunity) {
  if (!activeScan) return;
  const positive = Number(opportunity?.potentialProfitRub) > 0
    || (opportunity?.potentialProfitRub == null && Number(opportunity?.theoreticalEdge) > 0);
  if (!positive) return;
  activeScan.counters.increment('positiveOpportunities');
  if (opportunity.status === 'EXECUTABLE') activeScan.counters.increment('executableOpportunities');
  else activeScan.counters.increment('theoreticalOnlyOpportunities');

  const reason = rejectionReasonForStatus(opportunity.status);
  if (reason) activeScan.counters.recordRejection(reason);
}

export function evaluateFunnelInvariants(counts) {
  return {
    bookmakerEvents: counts.bookmakerEventsMatched + counts.bookmakerEventsUnmatched === counts.bookmakerEvents,
    markets: counts.marketsMatched + counts.marketsUnmatched === counts.marketCandidates,
    bookmakerQuotes: counts.bookmakerQuotesFresh + counts.bookmakerQuotesStale === counts.bookmakerQuoteCandidates,
    polymarketBooks: counts.polymarketBooksFresh + counts.polymarketBooksStale === counts.polymarketBookCandidates,
    mappings: counts.mappingsVerified + counts.mappingsUnverified === counts.mappingCandidates,
    verification: counts.quotesVerifiedIndependent + counts.quotesVerificationFailed === counts.verificationCandidates,
    opportunities: counts.theoreticalOnlyOpportunities + counts.executableOpportunities === counts.positiveOpportunities
  };
}

function rejectionReasonForStatus(status) {
  if (status === 'THEORETICAL') return RejectionReason.INSUFFICIENT_LIQUIDITY;
  if (status === 'VERIFIED') return RejectionReason.BELOW_THRESHOLD;
  if (status === 'SUSPICIOUS') return RejectionReason.EDGE_OUTLIER;
  if (status === 'INVALID') return RejectionReason.INVALID_MARKET;
  return null;
}
