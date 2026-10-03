import { normalizeTeamName } from '../normalization/teams.js';

/** Canonical PAPER verification against current caches. No transport, DB or executor. */
export function verifyPaperSnapshot({ expected, row, quotes, getBook, calculateDrafts, linkSnapshot, settings, now, connected }) {
  const fail = (reason, detail = null) => ({ pass: false, state: reason, reason, detail, paperOnly: true });
  if (settings.paperMode !== true || settings.liveTradingEnabled !== false || settings.autoExecution !== false) return fail('OTHER', 'PAPER_REQUIRED');
  if (!connected) return fail('OTHER', 'SOURCE_DISCONNECTED');
  const identity = expected?.preparedIdentity;
  if (!identity || !row || row.identity.preparationId !== identity.preparationId) return fail('ORIENTATION_INVALID', 'EXACT_IDENTITY_MISSING');
  const key = expected.bookmakerOutcomeKey;
  if (quotes.filter(q => (q.providerOutcomeKey ?? q.outcomeId) === key).length > 1) return fail('BOOKMAKER_CHANGED', 'AMBIGUOUS_CURRENT_QUOTE');
  const q = quotes.find(q => (q.providerOutcomeKey ?? q.outcomeId) === key);
  if (!q || q.isBettingActive === false) return fail('BOOKMAKER_CHANGED', 'QUOTE_MISSING_OR_INACTIVE');
  if (!row.identity.orientationVerified || !q.orientationVerified || q.requiresIndependentOrientation === true
    || (q.orientationEvidence === 'MANUAL_EVENT_VERIFICATION' && !q.orientationObservationId) || q.orientationEvidence !== expected.bookmaker.orientationEvidence
    || q.orientationObservationId !== expected.bookmaker.orientationObservationId) return fail('ORIENTATION_INVALID');
  if (String(q.providerEventId) !== String(identity.providerEventId) || q.bookmakerSlug !== identity.bookmakerSlug
    || String(q.marketId ?? 'match-winner') !== String(identity.marketId)
    || normalizeTeamName(q.homeTeam) !== identity.normalizedTeams.home || normalizeTeamName(q.awayTeam) !== identity.normalizedTeams.away
    || normalizeTeamName(q.outcome) !== normalizeTeamName(expected.bookmaker.outcome)) return fail('ORIENTATION_INVALID', 'IDENTITY_CHANGED');
  const fresh = stamp => Number.isFinite(stamp) && stamp > 0 && stamp <= now && now - stamp <= settings.maxQuoteAgeMs;
  if (!fresh(q.sourceTimestamp)) return fail('STALE_BOOKMAKER');
  if (q.sourceTimestamp !== expected.sourceTimestamps.bookmaker || q.receivedTimestamp !== expected.receivedTimestamps.bookmaker) return fail('BOOKMAKER_CHANGED', 'OBSERVATION_VERSION_CHANGED');
  const tokenId = row.identity.oppositeTokens?.[key];
  if (tokenId !== expected.polymarket.tokenId || row.identity.polymarketEventId !== identity.polymarketEventId
    || row.identity.polymarketMarketId !== identity.polymarketMarketId) return fail('ORIENTATION_INVALID', 'OPPOSITE_OUTCOME_CHANGED');
  const market = row.markets.find(m => m.tokenId === tokenId), book = getBook(tokenId);
  const pmStamp = book?.sourceTimestamp ?? book?.timestamp;
  if (!book || !fresh(pmStamp)) return fail('STALE_PM');
  // A new immutable PM book version is not, by itself, an economic failure.
  // Rebuild the exact planned size against the current in-memory book below;
  // the returned snapshot will carry the new immutable version.  Bookmaker
  // versions remain strict because the bookmaker leg is not re-priced here.
  const pmVersionChanged = pmStamp !== expected.sourceTimestamps.polymarket
    || book.receivedTimestamp !== expected.receivedTimestamps.polymarket
    || (expected.polymarketBookEventId != null && book.bookEventId !== expected.polymarketBookEventId);
  if (book.conditionId && market?.conditionId && book.conditionId !== market.conditionId) return fail('PM_CHANGED', 'MARKET_IDENTITY_CHANGED');
  if (!market || !Array.isArray(book.asks) || !book.asks.some(a => Number(a.shares) > 0 && Number(a.price) > 0)) return fail('LIQUIDITY_CHANGED');
  const p = calculateDrafts([q], [{ ...market, ...book, tokenId, id: market.id, sourceTimestamp: pmStamp }], now)
    .find(p => p.bookmakerOutcomeKey === key && p.polymarket?.tokenId === tokenId);
  if (!p) return fail('EDGE_GONE');
  if (p.rawArbRoiPct < settings.minOpportunityEdge * 100) return fail('EDGE_GONE');
  if (q.odds !== expected.bookmaker.odds) return fail('BOOKMAKER_CHANGED', 'ODDS_CHANGED');
  if (!Number.isFinite(p.vwap)) return fail('VWAP_CHANGED');
  if (p.status !== 'EXECUTABLE') return fail(/liquidity|depth|fillable/i.test(p.reason ?? p.sizingPreviewUnavailableReason ?? '') ? 'LIQUIDITY_CHANGED' : 'SIZING_INVALID', p.reason ?? p.status);
  for (const field of ['bookmakerStakeRub', 'polymarketShares', 'polymarketCostRub', 'feesRub', 'workingCapitalRub']) {
    if (!Number.isFinite(p[field]) || !Number.isFinite(expected[field]) || Math.abs(p[field] - expected[field]) > 1e-7) return fail('SIZING_INVALID', field);
  }
  const current = { ...p, preparedIdentity: row.identity, candidateId: expected.candidateId, decisionAt: now,
    ages: { bookmaker: now - q.sourceTimestamp, polymarket: now - pmStamp } };
  const linked = { ...current, ...linkSnapshot(current) };
  if (!linked.bookmakerQuoteEventId || !expected.bookmakerQuoteEventId) return fail('OTHER', 'BOOKMAKER_LINKAGE_MISSING');
  if (linked.bookmakerQuoteEventId !== expected.bookmakerQuoteEventId) return fail('BOOKMAKER_CHANGED', 'VERSION_CHANGED');
  if (!linked.polymarketBookEventId || !expected.polymarketBookEventId) return fail('OTHER', 'PM_LINKAGE_MISSING');
  if (linked.bookmakerQuoteLinkage !== 'EXACT' || linked.polymarketBookLinkage !== 'EXACT') return fail('OTHER', 'LINKAGE_NOT_EXACT');
  return {
    pass: true,
    state: 'VERIFY_PASS',
    paperOnly: true,
    snapshot: linked,
    pmVersionChanged,
    revalidation: {
      oldBookVersion: expected.polymarketBookEventId ?? null,
      newBookVersion: linked.polymarketBookEventId ?? null,
      oldBestAsk: expected.bestAsk ?? null,
      newBestAsk: linked.bestAsk ?? null,
      oldVwap: expected.vwap ?? null,
      newVwap: linked.vwap ?? null,
      oldExecutableRoiPct: expected.previewRoiPct ?? null,
      newExecutableRoiPct: linked.previewRoiPct ?? null,
      oldGuaranteedProfitRub: expected.guaranteedProfitRub ?? null,
      newGuaranteedProfitRub: linked.guaranteedProfitRub ?? null
    }
  };
}
