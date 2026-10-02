import { join, resolve } from 'node:path';
import { EvidenceJournalWriter } from './writer.js';
import { manualVerificationReady } from '../opportunities/manual_verification_ready.js';
import { normalizeTeamName } from '../normalization/teams.js';

// null/undefined/'' mean "no value", not zero, so timestamps and prices are
// never silently coerced into 0 (which would fabricate a receipt time).
const finite = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) ? null : Number(value);
const compact = (value) => JSON.stringify(value, (_, item) => typeof item === 'number' && !Number.isFinite(item) ? null : item);
const safeArray = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
const sameNumber = (left, right) => finite(left) === finite(right);

function candidateKey(candidate) {
  return String(candidate?.id ?? candidate?.candidateId ?? candidate?.matchKey ?? 'unknown');
}

function phaseOf(candidate) {
  const value = String(candidate?.phase ?? candidate?.providerRawStatus ?? '').toUpperCase();
  return value === 'LIVE' || value === 'PREMATCH' ? value : 'UNKNOWN';
}

function sourceAge(timestamp, now) {
  const value = finite(timestamp);
  return value !== null && value > 0 && value <= now ? now - value : null;
}

function quoteKey(eventId, bookmakerSlug, outcomeKey) {
  if (!eventId || !bookmakerSlug || !outcomeKey) return null;
  return `${eventId}|${String(bookmakerSlug).toLowerCase()}|${String(outcomeKey).toLowerCase()}`;
}

function opportunitySnapshot(candidate, now, depthLevels) {
  const bookmakerTimestamp = finite(candidate?.sourceTimestamps?.bookmaker ?? candidate?.bookmakerTimestamp);
  const polymarketTimestamp = finite(candidate?.sourceTimestamps?.polymarket ?? candidate?.polymarketTimestamp);
  const bookmakerReceived = finite(candidate?.receivedTimestamps?.bookmaker);
  const polymarketReceived = finite(candidate?.receivedTimestamps?.polymarket);
  const bookmakerAgeMs = finite(candidate?.bookmakerQuoteAgeMs) ?? sourceAge(bookmakerTimestamp, now);
  const polymarketAgeMs = finite(candidate?.polymarketBookAgeMs) ?? sourceAge(polymarketTimestamp, now);
  const freshBoth = bookmakerAgeMs !== null && polymarketAgeMs !== null && bookmakerAgeMs <= 15_000 && polymarketAgeMs <= 15_000;
  const asks = safeArray(candidate?.polymarket?.asks, depthLevels).map((ask) => ({ price: finite(ask?.price), size: finite(ask?.size ?? ask?.shares) }));
  const bestAsk = finite(candidate?.bestAsk) ?? asks.reduce((best, ask) => best === null || (ask.price !== null && ask.price < best) ? ask.price : best, null);
  return {
    candidateId: candidateKey(candidate), signalId: candidate?.signalId ?? null,
    provider: candidate?.bookmaker?.sourceName ?? 'api-sport',
    eventId: candidate?.providerEventId ?? candidate?.eventId ?? null, candidateEventId: candidate?.eventId ?? null,
    polymarketEventId: candidate?.polymarketEventId ?? null, marketId: candidate?.marketId ?? null,
    bookmakerMarketId: candidate?.bookmakerMarketId ?? null, bookmakerLink: candidate?.bookmakerLink ?? null,
    bookmakerQuoteEventId: candidate?.bookmakerQuoteEventId ?? candidate?.bookmaker?.quoteEventId ?? null,
    polymarketBookEventId: candidate?.polymarketBookEventId ?? candidate?.polymarket?.bookEventId ?? null,
    sport: candidate?.sport ?? null, discipline: candidate?.discipline ?? null, phase: phaseOf(candidate),
    teams: { home: candidate?.homeTeam ?? null, away: candidate?.awayTeam ?? null },
    normalizedTeams: { home: normalizeTeamName(candidate?.homeTeam), away: normalizeTeamName(candidate?.awayTeam) },
    marketType: candidate?.marketType ?? null, status: candidate?.status ?? null, lifecycleStatus: candidate?.lifecycleStatus ?? null,
    blockReason: candidate?.blockReason ?? candidate?.reason ?? null,
    orientationVerified: candidate?.bookmaker?.orientationVerified === true || candidate?.orientationVerified === true,
    orientationEvidence: candidate?.bookmaker?.orientationEvidence ?? candidate?.orientationEvidence ?? 'NONE',
    bookmaker: {
      name: candidate?.bookmaker?.name ?? null, slug: candidate?.bookmaker?.slug ?? null,
      outcome: (candidate?.bookmaker?.orientationVerified === true || candidate?.orientationVerified === true) ? candidate?.bookmaker?.outcome ?? null : null,
      proposedOutcome: candidate?.bookmaker?.outcome ?? null,
      outcomeKey: candidate?.bookmakerOutcomeKey ?? candidate?.bookmaker?.outcomeKey ?? candidate?.bookmaker?.outcomeId ?? null, odds: finite(candidate?.bookmaker?.odds),
      sourceTimestamp: bookmakerTimestamp, observedAt: bookmakerReceived, ageMs: bookmakerAgeMs
    },
    polymarket: {
      eventId: candidate?.polymarketEventId ?? null, marketId: candidate?.polymarketMarketId ?? candidate?.marketId ?? null,
      tokenId: candidate?.polymarket?.tokenId ?? null, outcome: candidate?.polymarket?.outcome ?? null, bestAsk,
      sourceTimestamp: polymarketTimestamp, observedAt: polymarketReceived, ageMs: polymarketAgeMs,
      asks, depthLevelsCaptured: asks.length, depthCaptureLimit: depthLevels,
      depthAvailability: asks.length ? 'AVAILABLE' : 'UNAVAILABLE'
    },
    freshBoth, rawArbRoiPct: finite(candidate?.rawArbRoiPct), executableGuaranteedRoiPct: finite(candidate?.executableGuaranteedRoiPct),
    executableGuaranteedProfit: finite(candidate?.executableGuaranteedProfit), totalCapitalRequired: finite(candidate?.totalCapitalRequired),
    calculationState: candidate?.calculationState ?? null,
    availableLiquidityUsdc: finite(candidate?.availableLiquidityUsdc ?? candidate?.polymarket?.availableLiquidityUsdc),
    workingCapitalRub: finite(candidate?.workingCapitalRub), bookmakerStakeRub: finite(candidate?.bookmakerStakeRub),
    polymarketShares: finite(candidate?.polymarketShares), polymarketCostUsd: finite(candidate?.polymarketCostUsd ?? candidate?.polymarketCostUsdc),
    polymarketCostRub: finite(candidate?.polymarketCostRub), guaranteedProfitRub: finite(candidate?.guaranteedProfitRub ?? candidate?.executableGuaranteedProfit),
    previewRoiPct: finite(candidate?.previewRoiPct ?? candidate?.executableGuaranteedRoiPct),
    vwap: finite(candidate?.polymarket?.vwap ?? candidate?.vwap),
    vwapAvailability: candidate?.polymarket?.vwap || candidate?.vwap ? 'AVAILABLE' : 'NOT_RECORDED'
  };
}

function opportunityUpdateSignature(snapshot) {
  return compact({
    candidateId: snapshot.candidateId, eventId: snapshot.eventId, marketId: snapshot.marketId,
    status: snapshot.status, lifecycleStatus: snapshot.lifecycleStatus, calculationState: snapshot.calculationState, freshBoth: snapshot.freshBoth,
    rawArbRoiPct: snapshot.rawArbRoiPct, orientationVerified: snapshot.orientationVerified, orientationEvidence: snapshot.orientationEvidence,
    bookmaker: { quoteEventId: snapshot.bookmakerQuoteEventId, odds: snapshot.bookmaker?.odds, outcomeKey: snapshot.bookmaker?.outcomeKey, sourceTimestamp: snapshot.bookmaker?.sourceTimestamp },
    // A new PM source timestamp by itself is receipt telemetry, not a new
    // lifecycle state. The executable values below are what can change a
    // calculation or its audit conclusion.
    polymarket: { tokenId: snapshot.polymarket?.tokenId, bestAsk: snapshot.polymarket?.bestAsk, vwap: snapshot.vwap, availableLiquidityUsdc: snapshot.availableLiquidityUsdc },
    sizing: { workingCapitalRub: snapshot.workingCapitalRub, bookmakerStakeRub: snapshot.bookmakerStakeRub, polymarketShares: snapshot.polymarketShares, polymarketCostUsd: snapshot.polymarketCostUsd, polymarketCostRub: snapshot.polymarketCostRub, guaranteedProfitRub: snapshot.guaranteedProfitRub, previewRoiPct: snapshot.previewRoiPct }
  });
}

function blockerSignature(snapshot) {
  return compact({
    candidateId: snapshot.candidateId, status: snapshot.status, blockReason: snapshot.blockReason,
    calculationState: snapshot.calculationState, freshBoth: snapshot.freshBoth,
    orientationVerified: snapshot.orientationVerified, orientationEvidence: snapshot.orientationEvidence
  });
}

function compactHealth(health) {
  const bookmaker = health?.bookmaker ?? null;
  const polymarket = health?.polymarket ?? null;
  const notifications = health?.notifications ?? null;
  const coverage = Object.fromEntries(Object.entries(bookmaker?.bookmakerCoverage ?? {}).map(([name, value]) => [name, {
    status: value?.configured === false ? 'DISABLED' : (value?.freshQuotes > 0 ? 'FRESH' : 'STALE_OR_EMPTY'),
    quotes: finite(value?.quotes), freshQuotes: finite(value?.freshQuotes)
  }]));
  return {
    bookmaker: bookmaker ? {
      status: bookmaker.status ?? null, connected: bookmaker.connected === true, transportConnected: bookmaker.transportConnected === true,
      streamSubscribed: bookmaker.streamSubscribed === true, streamReady: bookmaker.streamReady === true, streamNeedsResync: bookmaker.streamNeedsResync === true,
      lastErrorClass: bookmaker.lastErrorClass ?? null, coverage
    } : null,
    polymarket: polymarket ? {
      status: polymarket.status ?? null, connected: polymarket.connected === true, transportConnected: polymarket.transportConnected === true,
      dataStatus: polymarket.dataStatus ?? null, freshBookCount: finite(polymarket.freshBookCount), staleBookCount: finite(polymarket.staleBookCount),
      lastError: polymarket.lastError ?? null
    } : null,
    notifications: notifications ? {
      alertsEnabled: notifications.alertsEnabled === true, hardDisabled: notifications.hardDisabled === true,
      commandPolling: notifications.commandPolling === true, inboundLockStatus: notifications.telegramInbound?.lockStatus ?? null
    } : null,
    storagePressure: health?.storage?.storagePressure === true ? true : false
  };
}

function healthStateSignature(summary) {
  return compact({
    bookmaker: summary.bookmaker && { status: summary.bookmaker.status, connected: summary.bookmaker.connected, transportConnected: summary.bookmaker.transportConnected, streamSubscribed: summary.bookmaker.streamSubscribed, streamReady: summary.bookmaker.streamReady, streamNeedsResync: summary.bookmaker.streamNeedsResync, lastErrorClass: summary.bookmaker.lastErrorClass },
    polymarket: summary.polymarket && { status: summary.polymarket.status, connected: summary.polymarket.connected, transportConnected: summary.polymarket.transportConnected, dataStatus: summary.polymarket.dataStatus, lastError: summary.polymarket.lastError },
    notifications: summary.notifications, storagePressure: summary.storagePressure
  });
}

/**
 * Fail-isolated bridge used only by future PAPER runtime starts. It observes
 * already-produced in-memory values; it never fetches, scans, or sends.
 */
export class LiveEvidenceJournal {
  constructor({ enabled = false, sessionId, paperSoakSessionId = null, runtimePort = null, directory = resolve('data/evidence'), maxQueue = 2_000, maxEphemeralBytes = 256 * 1024 * 1024, depthLevels = 5, healthIntervalMs = 30_000, now = () => Date.now(), diskGuard = null, writer = null } = {}) {
    this.enabled = enabled === true;
    this.sessionId = sessionId ?? `runtime-${new Date(now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
    this.paperSoakSessionId = paperSoakSessionId || null;
    this.runtimePort = runtimePort ?? null;
    this.depthLevels = Math.max(1, Math.min(20, Number(depthLevels) || 5));
    this.healthIntervalMs = Math.max(1_000, Number(healthIntervalMs) || 30_000);
    this.now = now;
    this.writer = writer ?? new EvidenceJournalWriter({ file: join(directory, `${this.sessionId}.jsonl`), maxQueue, maxEphemeralBytes, diskGuard });
    this.started = false;
    this.closed = false;
    this.lastByKey = new Map();
    this.eventByKey = new Map();
    this.quoteIndex = new Map();
    this.polymarketIndex = new Map();
    this.candidates = new Map();
    this.latestReady = null;
    this.failures = 0;
    this.lastFailure = null;
    this.lastHealthAt = null;
    this.lastHealthState = null;
  }

  recordEvent(eventType, payload, { source = 'runtime', key = null, recordedAt = this.now(), signature = null, eventId = null } = {}) {
    if (!this.enabled || this.closed) return false;
    try {
      const eventSignature = signature ?? compact(payload);
      if (key && this.lastByKey.get(key) === eventSignature) return this.eventByKey.get(key) ?? false;
      const event = this.writer.append({ eventType, eventId, sessionId: this.sessionId, recordedAt, source, payload });
      if (event && key) { this.lastByKey.set(key, eventSignature); this.eventByKey.set(key, event); }
      return event || false;
    } catch (error) {
      this.failures += 1;
      this.lastFailure = String(error?.message ?? error).slice(0, 300);
      return false;
    }
  }

  record(eventType, payload, options = {}) { return Boolean(this.recordEvent(eventType, payload, options)); }

  rememberQuote(identity, event, payload) {
    if (!identity || !event?.eventId) return;
    const list = this.quoteIndex.get(identity) ?? [];
    if (!list.some((item) => item.eventId === event.eventId)) {
      list.push({
        eventId: event.eventId, odds: finite(payload.odds),
        sourceTimestamp: finite(payload.providerSourceTimestamp ?? payload.sourceTimestamp),
        receivedTimestamp: finite(payload.receivedTimestamp ?? payload.localObservedTimestamp)
      });
      this.quoteIndex.set(identity, list);
    }
  }

  // Resolves an already-recorded immutable quote version by its exact evidence
  // eventId. Never infers a version from event/outcome alone, because the same
  // event and outcome may have several quote versions over time.
  findQuoteVersion(eventId) {
    const wanted = String(eventId ?? '');
    if (!wanted) return null;
    for (const [identity, list] of this.quoteIndex.entries()) {
      const found = list.find((item) => item.eventId === wanted);
      if (found) return { identity, ...found };
    }
    return null;
  }

  findPolymarketVersion(eventId) {
    const wanted = String(eventId ?? '');
    if (!wanted) return null;
    for (const [tokenId, list] of this.polymarketIndex.entries()) {
      const found = list.find((item) => item.eventId === wanted);
      if (found) return { tokenId, ...found };
    }
    return null;
  }

  rememberPolymarket(tokenId, event, payload) {
    if (!tokenId || !event?.eventId) return;
    const list = this.polymarketIndex.get(tokenId) ?? [];
    if (!list.some((item) => item.eventId === event.eventId)) {
      list.push({
        eventId: event.eventId, bestAsk: finite(payload.bestAsk),
        sourceTimestamp: finite(payload.sourceTimestamp),
        receivedTimestamp: finite(payload.observedAt ?? payload.receivedTimestamp)
      });
      this.polymarketIndex.set(tokenId, list);
    }
  }

  resolveQuoteLinkage(snapshot) {
    const identity = quoteKey(snapshot.eventId, snapshot.bookmaker?.slug ?? snapshot.bookmaker?.name, snapshot.bookmaker?.outcomeKey);
    if (!identity) return { eventId: null, linkage: 'MISSING' };
    const candidateObservedAt = finite(snapshot.bookmaker?.observedAt);
    const matches = (this.quoteIndex.get(identity) ?? []).filter((item) => sameNumber(item.odds, snapshot.bookmaker?.odds) && sameNumber(item.sourceTimestamp, snapshot.bookmaker?.sourceTimestamp)
      && (candidateObservedAt === null || sameNumber(item.receivedTimestamp, candidateObservedAt)));
    const ids = [...new Set(matches.map((item) => item.eventId))];
    if (ids.length === 1) return { eventId: ids[0], linkage: 'EXACT' };
    if (ids.length > 1) return { eventId: null, linkage: 'AMBIGUOUS' };
    return { eventId: null, linkage: 'MISSING' };
  }

  resolvePolymarketLinkage(snapshot) {
    const tokenId = snapshot.polymarket?.tokenId;
    if (!tokenId) return { eventId: null, linkage: 'MISSING' };
    const candidateObservedAt = finite(snapshot.polymarket?.observedAt);
    const matches = (this.polymarketIndex.get(tokenId) ?? []).filter((item) => sameNumber(item.sourceTimestamp, snapshot.polymarket?.sourceTimestamp)
      && (snapshot.polymarket?.bestAsk === null || sameNumber(item.bestAsk, snapshot.polymarket.bestAsk))
      && (candidateObservedAt === null || sameNumber(item.receivedTimestamp, candidateObservedAt)));
    const ids = [...new Set(matches.map((item) => item.eventId))];
    if (ids.length === 1) return { eventId: ids[0], linkage: 'EXACT' };
    if (ids.length > 1) return { eventId: null, linkage: 'AMBIGUOUS' };
    return { eventId: null, linkage: 'MISSING' };
  }

  pinBookmakerQuote(snapshot, now = this.now()) {
    const identity = quoteKey(snapshot.eventId, snapshot.bookmaker?.slug ?? snapshot.bookmaker?.name, snapshot.bookmaker?.outcomeKey);
    // An explicit immutable quote-version eventId is authoritative: it names the
    // exact quote version that produced this candidate. Verify it is a recorded
    // version with the same event/bookmaker/outcome identity, then link to it
    // directly instead of inferring one from numeric values.
    const explicitEventId = snapshot?.bookmakerQuoteEventId ?? snapshot?.bookmaker?.quoteEventId ?? null;
    if (explicitEventId) {
      const version = this.findQuoteVersion(explicitEventId);
      if (!version) return { eventId: null, linkage: 'MISSING' };
      if (identity && version.identity !== identity) return { eventId: null, linkage: 'IDENTITY_MISMATCH' };
      return { eventId: version.eventId, linkage: 'EXACT' };
    }
    const existing = this.resolveQuoteLinkage(snapshot);
    if (existing.linkage !== 'MISSING') return existing;
    // A quote history for this identity exists, but none of its immutable
    // versions matches the candidate. Do not manufacture a replacement: that
    // would turn an unproven fallback into a synthetic exact linkage.
    if ((this.quoteIndex.get(identity) ?? []).length) return { eventId: null, linkage: 'MISSING' };
    if (!identity) return { eventId: null, linkage: 'MISSING' };
    const observedAt = finite(snapshot.bookmaker?.observedAt) ?? now;
    const payload = {
      provider: 'opportunity-detector', eventId: snapshot.eventId, bookmaker: snapshot.bookmaker?.name ?? null,
      bookmakerSlug: snapshot.bookmaker?.slug ?? null, selection: snapshot.bookmaker?.outcome ?? null,
      outcomeKey: snapshot.bookmaker?.outcomeKey ?? null, market: snapshot.marketType ?? null, odds: snapshot.bookmaker?.odds ?? null,
      sourceTimestamp: snapshot.bookmaker?.sourceTimestamp ?? null, providerSourceTimestamp: snapshot.bookmaker?.sourceTimestamp ?? null, receivedTimestamp: observedAt, localObservedTimestamp: observedAt,
      frameReceivedAt: null, quoteCacheUpdatedAt: observedAt, isBettingActive: null, phase: snapshot.phase ?? 'UNKNOWN',
      sourceTimestampChanged: null, oddsChanged: null
    };
    const versionKey = `quote:${identity}:${payload.odds}:${payload.sourceTimestamp}:${observedAt}`;
    const event = this.recordEvent('BOOKMAKER_QUOTE_VERSION', payload, { source: 'opportunity-detector', key: versionKey });
    if (event?.eventId) this.rememberQuote(identity, event, payload);
    return event?.eventId ? { eventId: event.eventId, linkage: 'EXACT' } : { eventId: null, linkage: 'MISSING' };
  }

  pinPolymarketBook(snapshot, now = this.now(), bookmakerQuoteEventId = null) {
    const tokenId = snapshot.polymarket?.tokenId;
    const explicitEventId = snapshot?.polymarketBookEventId ?? snapshot?.polymarket?.bookEventId ?? null;
    if (explicitEventId) {
      const version = this.findPolymarketVersion(explicitEventId);
      if (!version) return { eventId: null, linkage: 'MISSING' };
      if (tokenId && version.tokenId !== tokenId) return { eventId: null, linkage: 'IDENTITY_MISMATCH' };
      return { eventId: version.eventId, linkage: 'EXACT' };
    }
    const existing = this.resolvePolymarketLinkage(snapshot);
    if (existing.linkage !== 'MISSING') return existing;
    if (!tokenId) return { eventId: null, linkage: 'MISSING' };
    const payload = {
      candidateId: snapshot.candidateId, eventId: snapshot.eventId, tokenId, phase: snapshot.phase,
      bookmakerQuoteEventId: bookmakerQuoteEventId ?? snapshot.bookmakerQuoteEventId ?? null,
      ...snapshot.polymarket
    };
    // A source timestamp and price can legitimately repeat. The local receipt
    // time is part of the immutable version identity so a later observation
    // cannot be collapsed into an earlier book or linked ambiguously.
    const versionKey = `pm:${tokenId}:${payload.sourceTimestamp}:${payload.bestAsk}:${payload.observedAt}`;
    const event = this.recordEvent('POLYMARKET_BOOK_VERSION', payload, { source: 'polymarket-cache', key: versionKey });
    if (event?.eventId) this.rememberPolymarket(tokenId, event, payload);
    return event?.eventId ? { eventId: event.eventId, linkage: 'EXACT' } : { eventId: null, linkage: 'MISSING' };
  }

  ensureBookmakerQuoteEvent(snapshot, now = this.now()) {
    return this.pinBookmakerQuote(snapshot, now).eventId ?? null;
  }

  captureSignalReference(candidate, now = this.now()) {
    const snapshot = opportunitySnapshot(candidate, now, this.depthLevels);
    const bookmaker = this.pinBookmakerQuote(snapshot, now);
    const polymarket = this.pinPolymarketBook({ ...snapshot, bookmakerQuoteEventId: bookmaker.eventId }, now, bookmaker.eventId);
    return {
      providerEventId: snapshot.eventId, bookmakerOutcomeKey: snapshot.bookmaker?.outcomeKey ?? null,
      bookmakerQuoteEventId: bookmaker.eventId, bookmakerQuoteLinkage: bookmaker.linkage,
      bookmakerProviderTimestamp: snapshot.bookmaker?.sourceTimestamp ?? null,
      bookmakerReceivedAt: snapshot.bookmaker?.observedAt ?? null,
      polymarketBookEventId: polymarket.eventId, polymarketBookLinkage: polymarket.linkage,
      polymarketBookTimestamp: snapshot.polymarket?.sourceTimestamp ?? null,
      polymarketReceivedAt: snapshot.polymarket?.observedAt ?? null,
      orientationVerified: snapshot.orientationVerified, orientationEvidence: snapshot.orientationEvidence,
      rawArbRoiPct: snapshot.rawArbRoiPct, bestAsk: snapshot.polymarket?.bestAsk ?? null
    };
  }

  start({ safety = {}, health = null, baseline = null } = {}) {
    if (this.started) return false;
    this.started = true;
    return this.record('SESSION_STARTED', {
      runtimeSessionId: this.sessionId, paperSoakSessionId: this.paperSoakSessionId,
      runtimePort: this.runtimePort, safety: { paperMode: safety.paperMode === true, liveTradingEnabled: safety.liveTradingEnabled === true, autoExecution: safety.autoExecution === true },
      health: health ?? null, baseline
    }, { key: 'session:start' });
  }

  observeRuntimeHealth(health, { baseline = null } = {}) {
    const now = this.now();
    const summary = compactHealth(health);
    const state = healthStateSignature(summary);
    const changed = this.lastHealthState !== state;
    const due = this.lastHealthAt === null || now - this.lastHealthAt >= this.healthIntervalMs;
    if (!changed && !due) return false;
    const event = this.record('RUNTIME_HEALTH', { health: summary, baseline }, {
      key: changed ? 'health:state' : `health:periodic:${Math.floor(now / this.healthIntervalMs)}`,
      signature: changed ? state : compact({ summary, baseline })
    });
    if (event) { this.lastHealthAt = now; this.lastHealthState = state; }
    return event;
  }

  observeQuoteVersions(quotes = [], context = {}) {
    let observed = 0;
    for (const quote of quotes) {
      const outcomeKey = quote?.outcomeId ?? quote?.providerOutcomeKey ?? null;
      // An explicit null receipt time is evidence of an unknown receipt time;
      // only an absent field may inherit the enclosing frame receipt time.
      const receivedValue = quote?.receivedTimestamp === undefined ? context.frameReceivedAt : quote.receivedTimestamp;
      const payload = {
        provider: 'api-sport', eventId: quote?.providerEventId ?? quote?.eventId ?? context.matchId ?? null,
        bookmaker: quote?.bookmakerName ?? quote?.bookmakerSlug ?? null, bookmakerSlug: quote?.bookmakerSlug ?? null,
        selection: quote?.outcome ?? outcomeKey, outcomeKey, market: quote?.market ?? 'Match Winner', odds: finite(quote?.odds),
        sourceTimestamp: finite(quote?.sourceTimestamp), providerSourceTimestamp: finite(quote?.sourceTimestamp), receivedTimestamp: finite(receivedValue), localObservedTimestamp: finite(receivedValue),
        frameReceivedAt: finite(context.frameReceivedAt), quoteCacheUpdatedAt: finite(context.quoteCacheUpdatedAt),
        isBettingActive: quote?.isBettingActive ?? null, phase: quote?.phase ?? 'UNKNOWN',
        orientationVerified: quote?.orientationVerified === true, sourceTimestampChanged: quote?.sourceTimestampChanged ?? null,
        oddsChanged: quote?.oddsChanged ?? null
      };
      const identity = quoteKey(payload.eventId, payload.bookmakerSlug ?? payload.bookmaker, payload.outcomeKey);
      const versionKey = identity ? `quote:${identity}:${payload.odds}:${payload.sourceTimestamp}:${payload.receivedTimestamp}` : `quote:unknown:${compact(payload)}`;
      const event = this.recordEvent('BOOKMAKER_QUOTE_VERSION', payload, { source: 'api-sport-ws', key: versionKey });
      if (event?.eventId) {
        this.rememberQuote(identity, event, payload);
        // Carry the immutable evidence id on the quote itself so the candidate
        // that consumes this quote can link to exactly this version later.
        if (quote && typeof quote === 'object' && quote.quoteEventId !== event.eventId) {
          try { quote.quoteEventId = event.eventId; } catch { /* frozen quote */ }
        }
        observed += 1;
      }
    }
    return observed;
  }

  observeOpportunities(opportunities = [], { health = null, baseline = null, now = this.now(), settings = {} } = {}) {
    this.observeRuntimeHealth(health, { baseline });
    const visible = new Set();
    for (const candidate of opportunities) {
      const snapshot = opportunitySnapshot(candidate, now, this.depthLevels);
      const id = snapshot.candidateId;
      visible.add(id);
      const previous = this.candidates.get(id);
      const first = !previous;
      // Lifecycle updates are evidence, not a heartbeat. Ignore volatile
      // receive/age/linkage fields so an unchanged opportunity is not
      // rewritten on every realtime tick. Freshness transitions remain
      // recorded separately below.
      const snapshotSignature = opportunityUpdateSignature(snapshot);
      const changed = first || previous.signature !== snapshotSignature;
      if (changed) {
        const bookmakerPin = this.pinBookmakerQuote(snapshot, now);
        const polymarketPin = this.pinPolymarketBook({ ...snapshot, bookmakerQuoteEventId: bookmakerPin.eventId }, now, bookmakerPin.eventId);
        snapshot.bookmakerQuoteEventId = bookmakerPin.eventId;
        snapshot.bookmakerQuoteLinkage = bookmakerPin.linkage;
        snapshot.polymarketBookEventId = polymarketPin.eventId;
        snapshot.polymarketBookLinkage = polymarketPin.linkage;
      } else {
        snapshot.bookmakerQuoteEventId = previous.snapshot.bookmakerQuoteEventId;
        snapshot.bookmakerQuoteLinkage = previous.snapshot.bookmakerQuoteLinkage;
        snapshot.polymarketBookEventId = previous.snapshot.polymarketBookEventId;
        snapshot.polymarketBookLinkage = previous.snapshot.polymarketBookLinkage;
      }
      if (first) {
        this.record('EVENT_MATCH_CREATED', { candidateId: id, eventId: snapshot.eventId, teams: snapshot.teams, sport: snapshot.sport, discipline: snapshot.discipline, phase: snapshot.phase }, { source: 'opportunity-detector', key: `event:${id}` });
        this.record('MARKET_MATCH_CREATED', { candidateId: id, eventId: snapshot.eventId, marketId: snapshot.marketId, marketType: snapshot.marketType, phase: snapshot.phase }, { source: 'opportunity-detector', key: `market:${id}` });
        this.record('CANDIDATE_CREATED', snapshot, { source: 'opportunity-detector', key: `candidate:${id}:created` });
      } else if (changed) {
        this.record('EVENT_MATCH_UPDATED', { candidateId: id, eventId: snapshot.eventId, phase: snapshot.phase, teams: snapshot.teams }, { source: 'opportunity-detector', key: `event-updated:${id}` });
        this.record('MARKET_MATCH_UPDATED', { candidateId: id, marketId: snapshot.marketId, marketType: snapshot.marketType, phase: snapshot.phase }, { source: 'opportunity-detector', key: `market-updated:${id}` });
        this.record('CANDIDATE_UPDATED', snapshot, { source: 'opportunity-detector', key: `candidate:${id}:updated`, signature: opportunityUpdateSignature(snapshot) });
      }
      if (first || previous.snapshot.freshBoth !== snapshot.freshBoth) this.record(snapshot.freshBoth ? 'FRESH_BOTH_ENTERED' : 'FRESH_BOTH_EXITED', { candidateId: id, phase: snapshot.phase, bookmakerAgeMs: snapshot.bookmaker.ageMs, polymarketAgeMs: snapshot.polymarket.ageMs }, { source: 'freshness' });
      const positive = snapshot.rawArbRoiPct !== null && snapshot.rawArbRoiPct > 0;
      const wasPositive = previous?.positive === true;
      if (positive && !wasPositive) this.record('RAW_ARB_ENTERED', snapshot, { source: 'arbitrage' });
      if (positive && wasPositive && changed) this.record('RAW_ARB_UPDATED', snapshot, { source: 'arbitrage', key: `raw:${id}` });
      if (!positive && wasPositive) this.record('RAW_ARB_EXITED', snapshot, { source: 'arbitrage' });
      if (snapshot.status === 'UNVERIFIED_MAPPING') this.record('CANDIDATE_BLOCKED', snapshot, { source: 'safety', key: `blocked:${id}`, signature: blockerSignature(snapshot) });
      const ready = Boolean(manualVerificationReady(candidate, { ...settings, now }));
      const previousReady = previous?.ready === true && !previous?.disappeared;
      const readySignature = compact({ bookmakerQuoteEventId: snapshot.bookmakerQuoteEventId, polymarketBookEventId: snapshot.polymarketBookEventId, rawArbRoiPct: snapshot.rawArbRoiPct, vwap: snapshot.vwap, guaranteedProfitRub: snapshot.guaranteedProfitRub });
      if (ready && !previousReady) {
        const immutableReadyEvidenceId = `ready:${this.sessionId}:${id}:${snapshot.bookmakerQuoteEventId ?? 'book'}:${snapshot.polymarketBookEventId ?? 'pm'}`;
        const event = this.recordEvent('MANUAL_VERIFICATION_READY', {
          immutableReadyEvidenceId, candidateId: id, signalId: snapshot.signalId ?? null,
          provider: snapshot.provider, providerEventId: snapshot.eventId,
          historicalOnly: true, snapshot, tReady: now, remainingBlockers: ['UNVERIFIED_MAPPING']
        }, { source: 'opportunity-detector', key: `ready:${id}:${readySignature}`, signature: readySignature, recordedAt: now, eventId: immutableReadyEvidenceId });
        if (event?.eventId) this.latestReady = JSON.parse(JSON.stringify({ ...event.payload, eventId: event.eventId, recordedAt: event.recordedAt }));
      }
      if (first || previous.snapshot.orientationVerified !== snapshot.orientationVerified || previous.snapshot.orientationEvidence !== snapshot.orientationEvidence) this.record('ORIENTATION_EVIDENCE_CHANGED', { candidateId: id, orientationVerified: snapshot.orientationVerified, orientationEvidence: snapshot.orientationEvidence, phase: snapshot.phase }, { source: 'orientation', key: `orientation:${id}` });
      this.candidates.set(id, { snapshot, positive, signature: snapshotSignature, ready, readySignature: ready ? readySignature : null });
    }
    for (const [id, previous] of this.candidates) {
      if (visible.has(id) || previous.disappeared) continue;
      previous.disappeared = true;
      const payload = { candidateId: id, phase: previous.snapshot.phase, lastKnownStatus: previous.snapshot.status };
      // Scoped refreshes do not include unrelated candidates. Repeating the
      // same absence on every such refresh is telemetry noise, not a new
      // disappearance transition.
      this.record('CANDIDATE_DISAPPEARED', payload, { source: 'opportunity-detector', key: `candidate:${id}:disappeared`, signature: compact(payload) });
    }
  }

  latestReadySnapshot() {
    return this.latestReady ? structuredClone(this.latestReady) : null;
  }

  observeShadowEvent(eventType, payload) {
    const pinned = structuredClone(payload);
    for (const key of ['snapshot', 'before', 'after']) {
      if (!pinned[key]?.bookmaker) continue;
      Object.assign(pinned[key], this.captureSignalReference(pinned[key], pinned[key].decisionAt ?? this.now()));
    }
    return this.recordEvent(eventType, pinned, { source: 'shadow-engine' });
  }

  observeTelegram(event, payload) {
    const type = event === 'attempt' ? 'TELEGRAM_ALERT_ATTEMPT' : event === 'sent' || event === 'delivery' ? 'TELEGRAM_ALERT_SENT' : 'TELEGRAM_ALERT_FAILED';
    return this.recordEvent(type, payload, { source: 'telegram', key: event === 'delivery' ? `telegram-delivery:${payload.signalId ?? payload.candidateId}` : null });
  }

  observeManual(eventType, payload) {
    return this.recordEvent(eventType, payload, { source: 'manual-calibration' });
  }

  observeError(area, error) {
    return this.record('RUNTIME_ERROR', { area, message: String(error?.message ?? error).slice(0, 300) }, { source: 'evidence-journal' });
  }

  async close(reason = 'shutdown') {
    if (this.closed) return;
    // Producers have been quiesced by the runtime. Drain first so a saturated
    // critical queue cannot silently reject the final session boundary.
    await this.writer.close();
    this.record('SESSION_STOPPED', { reason, metrics: this.getStatus() }, { key: 'session:stop' });
    this.closed = true;
    await this.writer.close();
  }

  getStatus() {
    return { enabled: this.enabled, active: this.started && !this.closed, sessionId: this.sessionId, paperSoakSessionId: this.paperSoakSessionId, runtimePort: this.runtimePort, depthLevels: this.depthLevels, failures: this.failures, lastFailure: this.lastFailure, ...this.writer.metrics() };
  }
}
