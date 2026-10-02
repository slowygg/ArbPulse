import { calculateArbitrage } from '../arbitrage/calculator.js';
import { resolveBookmakerLink } from '../bookmaker/link_resolver.js';
import { matchEvents } from '../matching/event_matcher.js';
import { matchMarkets } from '../matching/market_matcher.js';
import { normalizeMarketType } from '../normalization/markets.js';
import { normalizeTeamName } from '../normalization/teams.js';
import {
  startScan,
  endScan,
  abortScan,
  incrementFunnelCounter,
  recordRejectionReason,
  recordOpportunityStatus,
  RejectionReason
} from '../diagnostics/funnel.js';

function sourceTime(record) {
  return Object.hasOwn(record ?? {}, 'sourceTimestamp') ? record.sourceTimestamp : record?.timestamp;
}

function finiteTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const timestamp = Number(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isFreshSourceRecord(record, now, maxQuoteAgeMs) {
  const timestamp = Number(sourceTime(record));
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now && now - timestamp <= maxQuoteAgeMs;
}

function matchedEventIdentity(record) {
  if (record?.eventId) return `event:${record.eventId}`;
  if (record?.conditionId) return `condition:${record.conditionId}`;
  const teams = [normalizeTeamName(record?.homeTeam), normalizeTeamName(record?.awayTeam)].sort();
  const startsAt = Date.parse(record?.startsAt);
  return `${record?.discipline ?? record?.sport ?? 'unknown'}|${teams.join('|')}|${Number.isFinite(startsAt) ? startsAt : 'unknown'}`;
}

export class OpportunityDetector {
  constructor({ bookmakerConnector, polymarketConnector, repository, getSettings, onDecision = null }) {
    this.bookmakerConnector = bookmakerConnector;
    this.polymarketConnector = polymarketConnector;
    this.repository = repository;
    this.getSettings = getSettings;
    this.onDecision = onDecision;
    this.current = new Map();
    this.sourceEvents = { bookmaker: [], polymarket: [], commonEventCount: 0 };
    this.lastDiagnosticsSyncAt = 0;
    this.refreshRequest = null;
    this.lastRefreshTiming = null;
  }

  async refresh(options = {}) {
    if (this.refreshRequest) return this.refreshRequest;
    this.refreshRequest = this.refreshOnce(options);
    try { return await this.refreshRequest; }
    finally { this.refreshRequest = null; }
  }

  async refreshOnce({ scopedQuotes = null, polymarketTokenIds = null } = {}) {
    const startedAt = Date.now();
    startScan();
    try {
      const isBookmakerScoped = Array.isArray(scopedQuotes) && scopedQuotes.length > 0;
      const isPolymarketScoped = Array.isArray(polymarketTokenIds) && polymarketTokenIds.length > 0;
      if (isBookmakerScoped || isPolymarketScoped) return await this.refreshScoped({ scopedQuotes, polymarketTokenIds, startedAt });

      const polymarketMarkets = await this.polymarketConnector.getMarkets();
      const bookmakerEvents = await this.bookmakerConnector.getEvents({ events: polymarketMarkets });
      const matchedEventsCount = bookmakerEvents.filter((bookmakerEvent) =>
        polymarketMarkets.some((market) => matchEvents(bookmakerEvent, market))).length;
      const unmatchedEventsCount = bookmakerEvents.length - matchedEventsCount;
      incrementFunnelCounter('bookmakerEvents', bookmakerEvents.length);
      incrementFunnelCounter('bookmakerEventsMatched', matchedEventsCount);
      incrementFunnelCounter('bookmakerEventsUnmatched', unmatchedEventsCount);
      incrementFunnelCounter('eventCandidatePairs', bookmakerEvents.length * polymarketMarkets.length);
      recordRejectionReason(RejectionReason.NO_MATCHING_EVENT, unmatchedEventsCount);

      this.sourceEvents = {
        bookmaker: bookmakerEvents.map((event) => ({ ...event })),
        polymarket: polymarketMarkets.map((event) => ({ ...event })),
        commonEventCount: matchedEventsCount
      };

      const orderbooks = await this.polymarketConnector.getOrderBooks({ events: bookmakerEvents });
      incrementFunnelCounter('polymarketBooksFetched', orderbooks.length);
      const bookmakerQuotes = await this.bookmakerConnector.getQuotes({ events: orderbooks });
      incrementFunnelCounter('bookmakerQuotesFetched', bookmakerQuotes.length);

      const now = Date.now();
      const settings = this.getSettings();
      const workTiming = {};
      const drafts = this.buildDrafts(bookmakerQuotes, orderbooks, now, workTiming);
      const draftsBuiltAt = Date.now();
      this.onDecision?.({ quotes: bookmakerQuotes, books: orderbooks, drafts, now, scope: 'full' });
      if (this.repository.recordSourceSnapshots) this.repository.recordSourceSnapshots(bookmakerQuotes, orderbooks);
      else {
        for (const quote of bookmakerQuotes) this.repository.recordQuote(quote.bookmakerName ?? this.bookmakerConnector.name, quote);
        for (const book of orderbooks) this.repository.recordOrderBook(book);
      }
      const disappearanceGraceMs = Math.max(settings.maxQuoteAgeMs * 3, 3_000);
      const trackedOpportunities = this.repository.syncOpportunities(drafts, now, { disappearanceGraceMs });
      const criticalPersistenceFinishedAt = Date.now();
      recordUnavailableWinnerMarkets({ bookmakerEvents, bookmakerQuotes, orderbooks });
      if (now - this.lastDiagnosticsSyncAt >= 10_000) {
        this.repository.syncDiagnostics(buildDiagnostics({ bookmakerEvents, bookmakerQuotes, orderbooks, drafts, now }), now);
        this.lastDiagnosticsSyncAt = now;
      }
      this.current = new Map(trackedOpportunities.map((opportunity) => [opportunity.id, opportunity]));

      this.lastRefreshTiming = {
        scope: 'full', startedAt, marketDataReadyAt: now, lookupFinishedAt: now,
        draftsBuiltAt,
        matchingMs: workTiming.matchingMs ?? null,
        calculatorMs: workTiming.calculatorMs ?? null,
        calculatorFinishedAt: draftsBuiltAt,
        criticalPersistenceFinishedAt,
        scanFinishedAt: criticalPersistenceFinishedAt
      };

      endScan();
      return this.repository.listOpportunities();
    } catch (error) {
      abortScan();
      throw error;
    }
  }

  async refreshScoped({ scopedQuotes, polymarketTokenIds, startedAt }) {
    const isBookmakerScoped = Array.isArray(scopedQuotes) && scopedQuotes.length > 0;
    const orderbooks = isBookmakerScoped
      ? await this.getRelevantCachedOrFreshBooks(scopedQuotes)
      : this.polymarketConnector.getCachedOrderBooks?.({ tokenIds: polymarketTokenIds }) ?? [];
    const bookmakerQuotes = isBookmakerScoped
      ? scopedQuotes
      : this.bookmakerConnector.getNormalizedQuotes?.() ?? [];
    const marketDataReadyAt = Date.now();
    const now = marketDataReadyAt;
    const workTiming = {};
    const drafts = this.buildDrafts(bookmakerQuotes, orderbooks, now, workTiming);
    const draftsBuiltAt = Date.now();
    const changedOpportunities = this.repository.syncOpportunities(drafts, now, {
      disappearanceGraceMs: Math.max(this.getSettings().maxQuoteAgeMs * 3, 3_000),
      preserveUnseen: true,
      scopedOnly: true
    });
    for (const opportunity of changedOpportunities) this.current.set(opportunity.id, opportunity);
    const criticalPersistenceFinishedAt = Date.now();
    this.lastRefreshTiming = {
      scope: isBookmakerScoped ? 'bookmaker-delta' : 'polymarket-delta',
      startedAt,
      marketDataReadyAt,
      draftsBuiltAt,
      lookupFinishedAt: marketDataReadyAt,
      matchingMs: workTiming.matchingMs ?? null,
      calculatorMs: workTiming.calculatorMs ?? null,
      calculatorFinishedAt: draftsBuiltAt,
      criticalPersistenceFinishedAt,
      scanFinishedAt: criticalPersistenceFinishedAt
    };
    endScan();
    return [...this.current.values()];
  }

  async getRelevantCachedOrFreshBooks(scopedQuotes) {
    // A realtime lookup must not make an unrelated Gamma market-list request
    // when the already loaded market index is sufficient. Fall back to the
    // existing public loader for connectors that do not expose a cache yet.
    const markets = this.polymarketConnector.getCachedMarkets?.()
      ?? await this.polymarketConnector.getMarkets();
    const tokenIds = markets
      .filter((market) => scopedQuotes.some((quote) => matchEvents(quote, market)))
      .map((market) => market.tokenId)
      .filter(Boolean);
    const cached = this.polymarketConnector.getCachedOrderBooks?.({ tokenIds }) ?? [];
    // A cached complete book retains its original provider timestamp. It is
    // safe to use when fresh; otherwise the existing connector refresh path
    // is retained, preserving the 15-second source-freshness requirement.
    const now = Date.now();
    const fresh = cached.filter((book) => isFreshSourceRecord(book, now, this.getSettings().maxQuoteAgeMs));
    return tokenIds.length > 0 && fresh.length === tokenIds.length
      ? fresh
      : this.polymarketConnector.getOrderBooks({ events: scopedQuotes });
  }

  buildDrafts(bookmakerQuotes, orderbooks, now = Date.now(), workTiming = null) {
    const settings = this.getSettings();
    const drafts = [];
    const reconciledQuotes = reconcilePositionalOutcomeMappings(bookmakerQuotes, orderbooks);
    const selectedQuotes = selectPreferredBookmakerQuotes(reconciledQuotes);
    const maxQuoteAgeMs = settings.maxQuoteAgeMs;
    const freshBookmakerQuotes = selectedQuotes.filter((quote) => isFreshSourceRecord(quote, now, maxQuoteAgeMs)).length;
    const staleBookmakerQuotes = selectedQuotes.length - freshBookmakerQuotes;
    const freshPolymarketBooks = orderbooks.filter((book) => isFreshSourceRecord(book, now, maxQuoteAgeMs)).length;
    const stalePolymarketBooks = orderbooks.length - freshPolymarketBooks;
    incrementFunnelCounter('bookmakerQuoteCandidates', selectedQuotes.length);
    incrementFunnelCounter('bookmakerQuotesFresh', freshBookmakerQuotes);
    incrementFunnelCounter('bookmakerQuotesStale', staleBookmakerQuotes);
    incrementFunnelCounter('polymarketBookCandidates', orderbooks.length);
    incrementFunnelCounter('polymarketBooksFresh', freshPolymarketBooks);
    incrementFunnelCounter('polymarketBooksStale', stalePolymarketBooks);
    recordRejectionReason(RejectionReason.STALE_QUOTES, staleBookmakerQuotes + stalePolymarketBooks);
    incrementFunnelCounter('verificationCandidates', selectedQuotes.length);

    let matchingMs = 0;
    let calculatorMs = 0;
    for (const quote of selectedQuotes) {
      const matchingStartedAt = Date.now();
      const verification = assessBookmakerQuote(
        quote,
        reconciledQuotes,
        settings.maxIndependentImpliedProbabilityDelta
      );
      incrementFunnelCounter(verification.verified ? 'quotesVerifiedIndependent' : 'quotesVerificationFailed');
      if (!verification.verified) recordRejectionReason(RejectionReason.UNVERIFIED);
      if (typeof quote.orientationVerified === 'boolean' || quote.requiresIndependentOrientation === true) {
        incrementFunnelCounter('mappingCandidates');
        incrementFunnelCounter(quote.orientationVerified === true ? 'mappingsVerified' : 'mappingsUnverified');
        if (quote.orientationVerified !== true) recordRejectionReason(RejectionReason.UNVERIFIED_MAPPING);
      }

      const eventMatches = orderbooks.filter((orderbook) => matchEvents(quote, orderbook));
      const eventIdentities = new Set(eventMatches.map(matchedEventIdentity));
      if (eventIdentities.size > 1) {
        // Multiple same-participant fixtures inside the provider tolerance are
        // ambiguous. Do not guess which rematch the quote belongs to.
        recordRejectionReason(RejectionReason.TIME_WINDOW_MISMATCH);
        continue;
      }
      let eventMatched = false;
      let marketMatched = false;
      let oppositeOutcomeMatched = false;
      for (const orderbook of eventMatches) {
        eventMatched = true;
        if (!matchMarkets(quote.market, orderbook.market)) continue;
        marketMatched = true;
        if (!oppositeOutcomes(quote, orderbook)) continue;
        oppositeOutcomeMatched = true;
        matchingMs += Date.now() - matchingStartedAt;
        const bookmakerFresh = isFreshSourceRecord(quote, now, maxQuoteAgeMs);
        const polymarketFresh = isFreshSourceRecord(orderbook, now, maxQuoteAgeMs);
        if (bookmakerFresh) incrementFunnelCounter('matchedPairsFreshBookmaker');
        if (polymarketFresh) incrementFunnelCounter('matchedPairsFreshPolymarket');
        if (bookmakerFresh && polymarketFresh) incrementFunnelCounter('matchedPairsFreshBoth');
        const calculatorStartedAt = Date.now();
        const calculation = calculateArbitrage({
          bankRub: settings.bankRub,
          odds: quote.odds,
          asks: orderbook.asks,
          bookmakerMaxStakeRub: quote.maxStakeRub,
          bookmakerStakeStepRub: quote.stakeStepRub,
          maxBankPerOpportunityRub: settings.maxBankPerOpportunityRub,
          maxSingleOrderRub: settings.maxSingleOrderRub,
          usdcRubRate: settings.usdcRubRate,
          polymarketFeeRate: settings.polymarketFeeRate,
          minExecutableEdge: settings.minExecutableEdge,
          maxExecutableEdge: settings.maxExecutableEdge,
          minPotentialProfitRub: settings.minPotentialProfitRub,
          minExecutableStakeRub: settings.minExecutableStakeRub,
          now,
          bookmakerTimestamp: sourceTime(quote),
          polymarketTimestamp: sourceTime(orderbook),
          receivedTimestamp: Math.max(quote.receivedTimestamp, orderbook.receivedTimestamp),
          processedTimestamp: now,
          maxQuoteAgeMs: settings.maxQuoteAgeMs
        });
        calculatorMs += Date.now() - calculatorStartedAt;
        // Participant identity and independent price corroboration are separate
        // safety properties. Price similarity can never prove which team W1/W2
        // represents; only explicit orientation evidence may lift this block.
        const orientationBlocked = quote.requiresIndependentOrientation === true && quote.orientationVerified !== true;
        const status = orientationBlocked && !['INVALID', 'STALE'].includes(calculation.state)
          ? 'UNVERIFIED_MAPPING'
          : calculation.state;
        const reason = orientationBlocked
          ? 'Соответствие P1/P2 командам не подтверждено идентификатором участника или документированным контрактом провайдера. Исполнение заблокировано.'
          : calculation.reason;
        recordOpportunityStatus({ ...calculation, status });
        drafts.push({
          matchKey: `${quote.bookmakerSlug ?? quote.bookmakerName ?? this.bookmakerConnector.name}|${quote.id}|${orderbook.id}|${normalizeMarketType(quote.market)}`,
          eventId: quote.id,
          providerEventId: quote.providerEventId ?? null,
          bookmakerSlug: quote.bookmakerSlug ?? null,
          bookmakerMarketId: quote.marketId ?? null,
          outcomeId: quote.outcomeId ?? quote.providerOutcomeKey ?? null,
          bookmakerOutcomeKey: quote.outcomeId ?? quote.providerOutcomeKey ?? null,
          // Immutable evidence id of the exact bookmaker quote version that
          // produced this candidate, when the runtime already recorded one.
          bookmakerQuoteEventId: quote.quoteEventId ?? null,
          marketId: orderbook.id,
          polymarketEventId: orderbook.eventId ?? null,
          polymarketMarketId: orderbook.marketId ?? orderbook.conditionId ?? orderbook.id?.split(':')[0] ?? null,
          sport: quote.sport,
          sportId: quote.sportId ?? null,
          discipline: quote.discipline ?? null,
          phase: quote.phase ?? null,
          providerRawStatus: quote.providerRawStatus ?? quote.status ?? null,
          league: quote.league,
          homeTeam: quote.homeTeam,
          awayTeam: quote.awayTeam,
          startsAt: quote.startsAt,
          sourceMode: /mock/i.test(quote.sourceName ?? this.bookmakerConnector.getStatus?.().source ?? '') || /mock/i.test(orderbook.source ?? '') ? 'mock' : quote.sourceName && orderbook.source === 'polymarket-live' ? 'live' : 'unknown',
          marketType: normalizeMarketType(quote.market),
          bookmakerLink: resolveBookmakerLink({
            bookmakerSlug: quote.bookmakerSlug,
            providerEventId: quote.providerEventId,
            marketId: quote.marketId,
            outcomeId: quote.outcomeId ?? quote.providerOutcomeKey,
            homeTeam: quote.homeTeam,
            awayTeam: quote.awayTeam,
            league: quote.league,
            phase: quote.phase,
            sourceUrl: quote.sourceUrl ?? quote.eventUrl ?? quote.url
          }),
          bookmaker: {
            name: quote.bookmakerName ?? this.bookmakerConnector.name,
            slug: quote.bookmakerSlug ?? null,
            sourceName: quote.sourceName ?? null,
            outcome: quote.outcome,
            odds: quote.odds,
            url: quote.url,
            link: resolveBookmakerLink({
              bookmakerSlug: quote.bookmakerSlug,
              providerEventId: quote.providerEventId,
              marketId: quote.marketId,
              outcomeId: quote.outcomeId ?? quote.providerOutcomeKey,
              homeTeam: quote.homeTeam,
              awayTeam: quote.awayTeam,
              league: quote.league,
              phase: quote.phase,
              sourceUrl: quote.sourceUrl ?? quote.eventUrl ?? quote.url
            }),
            verification,
            independentQuoteVerified: verification.verified,
            orientationVerified: quote.orientationVerified === true,
            orientationEvidence: quote.orientationEvidence ?? 'NONE',
            orientationObservationId: quote.orientationObservationId ?? null,
            orientationVerifiedAt: quote.orientationVerifiedAt ?? null,
            orientationConflict: quote.orientationConflict ?? null,
            explicitOutcomeLabels: quote.explicitOutcomeLabels === true,
            providerOutcomeRole: quote.providerOutcomeRole ?? null,
            mappingVerification: quote.mappingVerification ?? null,
            mappingScore: quote.mappingScore ?? null
          },
          polymarket: { outcome: orderbook.outcome, tokenId: orderbook.tokenId, asks: orderbook.asks },
          sourceTimestamps: { bookmaker: sourceTime(quote), polymarket: sourceTime(orderbook) },
          observedTimestamps: { bookmaker: sourceTime(quote), polymarket: sourceTime(orderbook) },
          receivedTimestamps: { bookmaker: finiteTimestamp(quote.receivedTimestamp), polymarket: finiteTimestamp(orderbook.receivedTimestamp) },
          ...calculation,
          bookmakerStakeStepRub: quote.stakeStepRub,
          calculationState: calculation.state,
          status,
          reason
        });
      }
      if (eventMatched) {
        incrementFunnelCounter('marketCandidates');
        incrementFunnelCounter(marketMatched ? 'marketsMatched' : 'marketsUnmatched');
        if (!marketMatched) recordRejectionReason(RejectionReason.NO_MATCHING_MARKET);
        else if (!oppositeOutcomeMatched) recordRejectionReason(RejectionReason.NO_OPPOSITE_OUTCOME);
      }
    }
    if (workTiming) {
      workTiming.matchingMs = matchingMs;
      workTiming.calculatorMs = calculatorMs;
    }
    return drafts;
  }

  async revalidate(id) {
    const previous = this.get(id);
    if (!previous || previous.lifecycleStatus === 'DISAPPEARED') return null;
    const requireIndependentSource = this.getSettings().paperMode !== true;
    // A targeted read must not mark unrelated opportunities as disappeared.
    const [quotes, books] = await Promise.all([
      this.bookmakerConnector.getQuotes({
        events: [previous],
        bookmakerName: previous.bookmaker.name,
        ...(requireIndependentSource ? {} : { sourceName: previous.bookmaker.sourceName }),
        force: true
      }),
      this.polymarketConnector.getOrderBooks({ events: [previous], tokenIds: [previous.polymarket.tokenId], force: true })
    ]);
    const draft = this.buildDrafts(quotes, books).find((candidate) => candidate.matchKey === previous.matchKey);
    return draft ? { ...previous, ...draft, id } : null;
  }

  get(id) {
    return this.current.get(id) ?? this.repository.getOpportunity(id);
  }

  list(options) {
    return this.repository.listOpportunities(options);
  }

  getSourceEvents() {
    return {
      bookmaker: this.sourceEvents.bookmaker.map((event) => ({ ...event })),
      polymarket: this.sourceEvents.polymarket.map((event) => ({ ...event })),
      commonEventCount: this.sourceEvents.commonEventCount
    };
  }

  getLastRefreshTiming() {
    return this.lastRefreshTiming ? { ...this.lastRefreshTiming } : null;
  }
}

export function assessBookmakerQuote(quote, quotes = [], maxProbabilityDelta = 0.08) {
  const sourceName = String(quote?.sourceName ?? '').trim();
  const outcome = normalizeTeamName(quote?.outcome);
  const probability = Number(quote?.odds) > 1 ? 1 / Number(quote.odds) : NaN;
  const candidates = quotes.filter((candidate) => {
    if (candidate === quote || !sourceName || String(candidate?.sourceName ?? '').trim() === sourceName) return false;
    if (candidate?.mappingOnly === true) return false;
    if (!Number.isFinite(probability) || Number(candidate?.odds) <= 1) return false;
    return normalizeTeamName(candidate?.outcome) === outcome
      && matchEvents(quote, candidate)
      && matchMarkets(quote?.market, candidate?.market);
  }).map((candidate) => ({
    sourceName: String(candidate.sourceName),
    bookmakerName: candidate.bookmakerName ?? null,
    odds: Number(candidate.odds),
    probabilityDelta: Math.abs(probability - 1 / Number(candidate.odds))
  })).sort((left, right) => left.probabilityDelta - right.probabilityDelta);
  const reference = candidates[0] ?? null;
  const limit = Number.isFinite(Number(maxProbabilityDelta)) ? Number(maxProbabilityDelta) : 0.08;
  return {
    verified: Boolean(reference && reference.probabilityDelta <= limit),
    status: reference && reference.probabilityDelta <= limit ? 'VERIFIED' : 'UNVERIFIED',
    sourceCount: new Set([sourceName, ...candidates.map((candidate) => candidate.sourceName)].filter(Boolean)).size,
    maxProbabilityDelta: limit,
    reference
  };
}

/**
 * Prefer an explicit home/away feed over positional P1/P2 feeds for the same
 * bookmaker, event and outcome. Reference-only consensus lines are retained
 * for verification but can never become executable opportunity legs.
 */
export function selectPreferredBookmakerQuotes(quotes = []) {
  const actionable = quotes.filter((quote) => !quote?.referenceOnly)
    .sort((left, right) => (Number(right.sourcePriority) || 0) - (Number(left.sourcePriority) || 0));
  const selected = [];
  for (const quote of actionable) {
    const duplicate = selected.some((candidate) =>
      String(candidate.bookmakerName ?? '').toLowerCase() === String(quote.bookmakerName ?? '').toLowerCase()
      && normalizeTeamName(candidate.outcome) === normalizeTeamName(quote.outcome)
      && matchEvents(candidate, quote)
      && matchMarkets(candidate.market, quote.market));
    if (!duplicate) selected.push(quote);
  }
  return selected;
}

/**
 * API-Sport exposes anonymous P1/P2 lines while its event team order can differ
 * from the bookmaker board. Resolve only clear inversions by comparing the
 * complete, de-vigged two-way line with the complete Polymarket pair. This is
 * a display/matching correction, not independent price verification: the quote
 * remains blocked from execution until another odds source confirms it.
 */
export function reconcilePositionalOutcomeMappings(quotes = [], orderbooks = [], {
  maxSwappedScore = 0.16,
  minImprovement = 0.16
} = {}) {
  const reconciled = quotes.map((quote) => ({ ...quote }));
  const positional = reconciled.filter((quote) => quote.requiresIndependentOrientation === true && quote.providerOutcomeRole);
  const visited = new Set();
  for (const quote of positional) {
    const key = `${quote.sourceName}|${quote.bookmakerName}|${quote.id.split(':match-winner:')[0]}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const pair = positional.filter((candidate) =>
      candidate.sourceName === quote.sourceName
      && candidate.bookmakerName === quote.bookmakerName
      && matchEvents(candidate, quote)
      && matchMarkets(candidate.market, quote.market));
    if (pair.length !== 2) continue;
    const roles = new Map(pair.map((candidate) => [candidate.providerOutcomeRole, candidate]));
    const first = roles.get('w1') ?? roles.get('home');
    const second = roles.get('w2') ?? roles.get('away');
    if (!first || !second) continue;
    const explicitPair = reconciled.filter((candidate) =>
      candidate.mappingOnly === true
      && candidate.explicitOutcomeLabels === true
      && candidate.bookmakerName === quote.bookmakerName
      && candidate.sourceName !== quote.sourceName
      && matchEvents(candidate, quote)
      && matchMarkets(candidate.market, quote.market));
    const explicitRoles = new Map(explicitPair.map((candidate) => [candidate.providerOutcomeRole, candidate]));
    const explicitHome = explicitRoles.get('home');
    const explicitAway = explicitRoles.get('away');
    if (explicitHome && explicitAway) {
      first.outcome = explicitHome.outcome;
      second.outcome = explicitAway.outcome;
      for (const candidate of [first, second]) {
        candidate.homeTeam = explicitHome.homeTeam;
        candidate.awayTeam = explicitHome.awayTeam;
        candidate.requiresIndependentOrientation = false;
        candidate.orientationVerified = true;
        candidate.orientationEvidence = 'EXPLICIT_MAPPING_SOURCE';
        candidate.mappingVerification = `explicit:${explicitHome.sourceName}`;
        candidate.mappingScore = null;
      }
      continue;
    }
    const books = orderbooks.filter((book) => matchEvents(first, book) && matchMarkets(first.market, book.market));
    const prices = new Map(books.map((book) => [normalizeTeamName(book.outcome), Number(book.asks?.[0]?.price)]));
    const firstTeam = normalizeTeamName(first.outcome);
    const secondTeam = normalizeTeamName(second.outcome);
    const firstPrice = prices.get(firstTeam);
    const secondPrice = prices.get(secondTeam);
    if (![firstPrice, secondPrice].every((price) => Number.isFinite(price) && price > 0)) continue;
    const bookmakerTotal = 1 / Number(first.odds) + 1 / Number(second.odds);
    const marketTotal = firstPrice + secondPrice;
    if (!(bookmakerTotal > 0) || !(marketTotal > 0)) continue;
    const bookmakerFirst = (1 / Number(first.odds)) / bookmakerTotal;
    const marketFirst = firstPrice / marketTotal;
    const currentScore = 2 * Math.abs(bookmakerFirst - marketFirst);
    const swappedScore = 2 * Math.abs((1 - bookmakerFirst) - marketFirst);
    if (swappedScore > maxSwappedScore || currentScore - swappedScore < minImprovement) continue;
    const firstOutcome = first.outcome;
    first.outcome = second.outcome;
    second.outcome = firstOutcome;
    for (const candidate of [first, second]) {
      candidate.mappingVerification = 'polymarket-pair-reconciled';
      candidate.mappingScore = { current: currentScore, swapped: swappedScore };
    }
  }
  return reconciled;
}

const diagnosticRank = new Map([
  ['EXECUTABLE', 5],
  ['VERIFIED', 4],
  ['STALE', 3],
  ['THEORETICAL', 2],
  ['SUSPICIOUS', 1],
  ['UNVERIFIED_MAPPING', 1],
  ['INVALID', 1]
]);

const diagnosticReason = (draft) => {
  if (draft.status === 'EXECUTABLE') return ['EXECUTABLE', 'Вилка прошла проверку edge, ликвидности и свежести.'];
  if (draft.status === 'STALE') return ['STALE_QUOTES', 'Котировка старше разрешённого лимита.'];
  if (draft.status === 'SUSPICIOUS') return ['EDGE_OUTLIER', 'Слишком большой edge: нужна независимая сверка исходов и котировок.'];
  if (draft.status === 'UNVERIFIED_MAPPING') return ['UNVERIFIED_MAPPING', 'Связка заблокирована: источник P1/P2 не подтверждён независимыми именованными исходами.'];
  if (draft.status === 'VERIFIED') return ['BELOW_THRESHOLD', 'Связка рассчитана, но прибыль или edge ниже установленного порога.'];
  if (draft.status === 'THEORETICAL') return ['INSUFFICIENT_LIQUIDITY', 'Недостаточно ликвидности Polymarket после лимитов и округления.'];
  return ['INVALID_MARKET', 'Котировка или стакан содержат неполные данные.'];
};

function recordUnavailableWinnerMarkets({ bookmakerEvents = [], bookmakerQuotes = [], orderbooks = [] }) {
  for (const event of bookmakerEvents) {
    if (!orderbooks.some((orderbook) => matchEvents(event, orderbook))) continue;
    const bookmakers = event.bookmakers?.length ? event.bookmakers : [event.sourceName ?? 'Bookmaker'];
    for (const bookmaker of bookmakers) {
      const { reasonCode } = classifyWinnerAvailability(event, bookmaker, bookmakerQuotes);
      if (reasonCode) recordRejectionReason(reasonCode);
    }
  }
}

function classifyWinnerAvailability(event, bookmaker, bookmakerQuotes) {
  const winnerQuotes = bookmakerQuotes.filter((quote) =>
    (quote.bookmakerName ?? bookmaker) === bookmaker
    && matchEvents(event, quote)
    && matchMarkets(quote.market, 'match winner'));
  const actionableQuotes = winnerQuotes.filter((quote) => quote.referenceOnly !== true && quote.mappingOnly !== true);
  if (actionableQuotes.length) return { actionableQuotes, reasonCode: null };
  if (winnerQuotes.some((quote) => quote.referenceOnly === true || quote.mappingOnly === true)) {
    return { actionableQuotes, reasonCode: RejectionReason.REFERENCE_ONLY_ODDS };
  }
  return {
    actionableQuotes,
    reasonCode: event.oddsAvailable?.[bookmaker] === false
      ? RejectionReason.NO_BOOKMAKER_ODDS
      : RejectionReason.NO_WINNER_MARKET
  };
}

export function buildDiagnostics({ bookmakerEvents = [], bookmakerQuotes = [], orderbooks = [], drafts = [], now = Date.now() }) {
  const diagnostics = new Map();
  for (const event of bookmakerEvents) {
    const matchingOrderbooks = orderbooks.filter((orderbook) => matchEvents(event, orderbook));
    if (!matchingOrderbooks.length) continue;
    const bookmakers = event.bookmakers?.length ? event.bookmakers : [event.sourceName ?? 'Bookmaker'];
    for (const bookmaker of bookmakers) {
      const availability = classifyWinnerAvailability(event, bookmaker, bookmakerQuotes);
      const quotes = availability.actionableQuotes;
      const matchingDrafts = drafts.filter((draft) => draft.bookmaker?.name === bookmaker && matchEvents(event, draft));
      let status = 'BLOCKED';
      let reasonCode;
      let reason;
      let bestDraft = null;
      if (!quotes.length) {
        if (availability.reasonCode === RejectionReason.NO_BOOKMAKER_ODDS) {
          reasonCode = 'NO_BOOKMAKER_ODDS';
          reason = `${bookmaker} сейчас не публикует котировки на этот матч.`;
        } else if (availability.reasonCode === RejectionReason.REFERENCE_ONLY_ODDS) {
          reasonCode = 'REFERENCE_ONLY_ODDS';
          reason = `${bookmaker} отдаёт рынок победителя только как справочную линию, недоступную для исполнения.`;
        } else {
          reasonCode = 'NO_WINNER_MARKET';
          reason = `${bookmaker} не отдаёт активный рынок победителя П1/П2.`;
        }
      } else if (!matchingDrafts.length) {
        reasonCode = 'NO_OPPOSITE_OUTCOME';
        reason = 'Не найден противоположный исход Polymarket для хеджирования.';
      } else {
        bestDraft = [...matchingDrafts].sort((left, right) => (diagnosticRank.get(right.status) ?? 0) - (diagnosticRank.get(left.status) ?? 0))[0];
        status = bestDraft.status;
        [reasonCode, reason] = diagnosticReason(bestDraft);
      }
      const diagnosticKey = `${bookmaker}|${event.id}`;
      diagnostics.set(diagnosticKey, {
        diagnosticKey,
        bookmaker,
        sourceName: event.sourceName ?? null,
        eventId: event.id,
        sport: event.sport,
        league: event.league,
        homeTeam: event.homeTeam,
        awayTeam: event.awayTeam,
        startsAt: event.startsAt,
        status,
        reasonCode,
        reason,
        quoteCount: quotes.length,
        polymarketOutcomeCount: matchingOrderbooks.length,
        executableEdge: bestDraft?.executableEdge ?? null,
        potentialProfitRub: bestDraft?.potentialProfitRub ?? null,
        checkedAt: now
      });
    }
  }
  return [...diagnostics.values()];
}

function oppositeOutcomes(bookmakerQuote, polymarketOrderbook) {
  const bookmakerOutcome = normalizeTeamName(bookmakerQuote.outcome);
  const polymarketOutcome = normalizeTeamName(polymarketOrderbook.outcome);
  const teams = new Set([
    normalizeTeamName(bookmakerQuote.homeTeam),
    normalizeTeamName(bookmakerQuote.awayTeam)
  ]);
  return teams.has(bookmakerOutcome) && teams.has(polymarketOutcome) && bookmakerOutcome !== polymarketOutcome;
}
