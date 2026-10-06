import { calculateArbitrage, calculateFixedBookmakerHedge } from '../arbitrage/calculator.js';
import { calculateVwap } from '../arbitrage/vwap.js';

export const ASSISTED_CANARY_LIMITS = Object.freeze({
  maxTotalRub: 100,
  maxBookmakerLegRub: 70,
  maxPolymarketLegRub: 70,
  maxAttemptsPerSession: 1,
  maxConcurrent: 1,
  sessionLossLimitRub: 100,
  minExecutableRoiPct: 3,
  maxExecutableRoiPct: 10,
  minGuaranteedProfitRub: 1,
  maxSourceAgeMs: 3_000,
  minReadyRemainingMs: 1_800,
  minTicketRemainingMs: 750,
  targetBookToPmMs: 500,
  maxBookToPmMs: 1_000,
  depthMultiplier: 2
});

const clone = (value) => value == null ? value : structuredClone(value);
const finite = (value) => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const terminal = new Set(['CANARY_ABORT', 'CANARY_PARTIAL', 'CANARY_FAIL', 'SETTLEMENT_PENDING']);

function providerOnline(status) {
  if (!status) return false;
  if (status.connected !== true || status.streamNeedsResync === true) return false;
  const label = String(status.status ?? status.dataStatus ?? '').toUpperCase();
  return !['OFFLINE', 'ERROR', 'SOURCE_DOWN', 'DEGRADED'].includes(label);
}

function sourceTimestamp(snapshot, side) {
  if (side === 'bookmaker') return finite(snapshot?.sourceTimestamps?.bookmaker ?? snapshot?.bookmaker?.sourceTimestamp);
  return finite(snapshot?.sourceTimestamps?.polymarket ?? snapshot?.polymarket?.sourceTimestamp);
}

function exactIdentity(snapshot) {
  return {
    providerEventId: snapshot?.providerEventId ?? snapshot?.preparedIdentity?.providerEventId ?? null,
    bookmaker: snapshot?.bookmaker?.name ?? snapshot?.preparedIdentity?.bookmakerSlug ?? null,
    bookmakerSlug: snapshot?.bookmaker?.slug ?? snapshot?.preparedIdentity?.bookmakerSlug ?? null,
    bookmakerMarketId: snapshot?.bookmakerMarketId ?? snapshot?.preparedIdentity?.marketId ?? null,
    bookmakerOutcomeKey: snapshot?.bookmakerOutcomeKey ?? snapshot?.bookmaker?.outcomeKey ?? null,
    bookmakerQuoteVersion: snapshot?.bookmakerQuoteEventId ?? null,
    orientationEvidenceId: snapshot?.bookmaker?.orientationObservationId ?? snapshot?.orientationEvidenceId ?? null,
    polymarketEventId: snapshot?.polymarketEventId ?? snapshot?.polymarket?.eventId ?? null,
    polymarketMarketId: snapshot?.polymarketMarketId ?? snapshot?.polymarket?.marketId ?? null,
    polymarketTokenId: snapshot?.polymarket?.tokenId ?? snapshot?.tokenId ?? null,
    polymarketOutcome: snapshot?.polymarket?.outcome ?? snapshot?.outcome ?? null,
    polymarketBookVersion: snapshot?.polymarketBookEventId ?? null,
    teams: {
      home: snapshot?.homeTeam ?? snapshot?.preparedIdentity?.normalizedTeams?.home ?? null,
      away: snapshot?.awayTeam ?? snapshot?.preparedIdentity?.normalizedTeams?.away ?? null
    }
  };
}

function identityComplete(identity) {
  return Boolean(identity.providerEventId && identity.bookmakerSlug && identity.bookmakerMarketId
    && identity.bookmakerOutcomeKey && identity.bookmakerQuoteVersion && identity.orientationEvidenceId
    && identity.polymarketEventId && identity.polymarketMarketId && identity.polymarketTokenId
    && identity.polymarketOutcome && identity.polymarketBookVersion && identity.teams.home && identity.teams.away);
}

function sameHedgeIdentity(left, right) {
  return ['providerEventId', 'bookmakerSlug', 'bookmakerMarketId', 'bookmakerOutcomeKey', 'orientationEvidenceId',
    'polymarketEventId', 'polymarketMarketId', 'polymarketTokenId', 'polymarketOutcome']
    .every((key) => String(left?.[key] ?? '') === String(right?.[key] ?? ''));
}

function planEconomics(snapshot, settings, now) {
  const q = snapshot?.bookmaker ?? {};
  const asks = snapshot?.polymarket?.asks ?? [];
  return calculateArbitrage({
    ...settings,
    bankRub: ASSISTED_CANARY_LIMITS.maxTotalRub,
    maxBankPerOpportunityRub: ASSISTED_CANARY_LIMITS.maxTotalRub,
    maxSingleOrderRub: ASSISTED_CANARY_LIMITS.maxTotalRub,
    minExecutableEdge: ASSISTED_CANARY_LIMITS.minExecutableRoiPct / 100,
    maxExecutableEdge: ASSISTED_CANARY_LIMITS.maxExecutableRoiPct / 100,
    minPotentialProfitRub: ASSISTED_CANARY_LIMITS.minGuaranteedProfitRub,
    minExecutableStakeRub: 0,
    maxQuoteAgeMs: ASSISTED_CANARY_LIMITS.maxSourceAgeMs,
    odds: q.odds,
    asks,
    bookmakerMaxStakeRub: Math.min(ASSISTED_CANARY_LIMITS.maxBookmakerLegRub, finite(snapshot?.bookmakerMaxStakeRub ?? q.maxStakeRub) ?? ASSISTED_CANARY_LIMITS.maxBookmakerLegRub),
    bookmakerStakeStepRub: Math.max(0.01, finite(snapshot?.bookmakerStakeStepRub ?? q.stakeStepRub) ?? 1),
    now,
    bookmakerTimestamp: sourceTimestamp(snapshot, 'bookmaker'),
    polymarketTimestamp: sourceTimestamp(snapshot, 'polymarket'),
    receivedTimestamp: Math.max(finite(snapshot?.receivedTimestamps?.bookmaker ?? q.receivedTimestamp) ?? 0,
      finite(snapshot?.receivedTimestamps?.polymarket ?? snapshot?.polymarket?.receivedTimestamp) ?? 0),
    processedTimestamp: now
  });
}

function economicsGate(calculation, asks) {
  if (calculation?.state !== 'EXECUTABLE') return calculation?.state === 'STALE' ? 'SOURCE_STALE' : `CANARY_${calculation?.state ?? 'INVALID'}`;
  if (calculation.bookmakerStakeRub > ASSISTED_CANARY_LIMITS.maxBookmakerLegRub + 1e-7) return 'BOOKMAKER_LEG_CAP';
  if (calculation.polymarketCostRub + calculation.feesRub > ASSISTED_CANARY_LIMITS.maxPolymarketLegRub + 1e-7) return 'POLYMARKET_LEG_CAP';
  if (calculation.totalCapitalRequired > ASSISTED_CANARY_LIMITS.maxTotalRub + 1e-7) return 'TOTAL_CAP';
  if (calculation.executableGuaranteedRoiPct < ASSISTED_CANARY_LIMITS.minExecutableRoiPct
    || calculation.executableGuaranteedRoiPct > ASSISTED_CANARY_LIMITS.maxExecutableRoiPct) return 'ROI_OUT_OF_RANGE';
  if (calculation.executableGuaranteedProfit < ASSISTED_CANARY_LIMITS.minGuaranteedProfitRub) return 'PROFIT_BELOW_ONE_RUB';
  const doubled = calculateVwap(asks, calculation.polymarketShares * ASSISTED_CANARY_LIMITS.depthMultiplier);
  if (!doubled.fillable) return 'DEPTH_BELOW_2X';
  return null;
}

export class PaperCanarySimulationAdapter {
  constructor() { this.kind = 'PAPER_SIMULATION'; }

  execute(ticket, outcome = 'FULL_FILL') {
    if (!ticket?.paperSimulationOnly) throw new Error('PAPER_TICKET_REQUIRED');
    const normalized = String(outcome).toUpperCase();
    const base = { orderId: `PAPER-${ticket.ticketId}-${normalized}`, averagePrice: ticket.vwap };
    if (normalized === 'FULL_FILL') return { ...base, status: 'FILLED', filledShares: ticket.requestedShares };
    if (normalized === 'PARTIAL_FILL') return { ...base, status: 'PARTIAL', filledShares: ticket.requestedShares / 2 };
    if (normalized === 'UNKNOWN') return { orderId: null, status: 'UNKNOWN', filledShares: 0, averagePrice: null };
    if (normalized === 'REJECTED') return { ...base, status: 'REJECTED', filledShares: 0 };
    throw new Error('UNSUPPORTED_PAPER_SIMULATION_OUTCOME');
  }
}

export class AssistedCanaryEngine {
  constructor({
    enabled = false,
    rehearsalEnabled = false,
    getSettings,
    getTrace,
    verifySnapshot,
    verifyAcceptedBookmakerSnapshot,
    getBookmakerWindowEvidence,
    getProviderHealth,
    evidenceHealthy,
    record = () => false,
    now = () => Date.now(),
    idFactory = (prefix, at) => `${prefix}-${at}-${Math.random().toString(16).slice(2, 10)}`,
    simulationAdapter = new PaperCanarySimulationAdapter()
  } = {}) {
    this.enabled = enabled === true;
    this.rehearsalEnabled = rehearsalEnabled === true;
    this.getSettings = getSettings ?? (() => ({}));
    this.getTrace = getTrace ?? (() => null);
    this.verifySnapshot = verifySnapshot ?? (() => ({ pass: false, reason: 'VERIFICATION_UNAVAILABLE' }));
    this.verifyAcceptedBookmakerSnapshot = verifyAcceptedBookmakerSnapshot ?? this.verifySnapshot;
    this.getBookmakerWindowEvidence = getBookmakerWindowEvidence ?? (() => ({ pass: false, reason: 'BOOKMAKER_WINDOW_NOT_PREPARED' }));
    this.getProviderHealth = getProviderHealth ?? (() => ({}));
    this.evidenceHealthy = evidenceHealthy ?? (() => false);
    this.record = record;
    this.now = now;
    this.idFactory = idFactory;
    if (simulationAdapter?.kind !== 'PAPER_SIMULATION' || typeof simulationAdapter.execute !== 'function') {
      throw new Error('PAPER_SIMULATION_ADAPTER_REQUIRED');
    }
    this.simulationAdapter = simulationAdapter;
    this.attempts = 0;
    this.current = null;
    this.unresolvedExposure = null;
  }

  isSafePaperMode() {
    const settings = this.getSettings();
    return (this.canaryAdmitted(settings) || this.rehearsalAdmitted(settings));
  }

  canaryAdmitted(settings = this.getSettings()) {
    return this.enabled && settings.paperMode === true && settings.liveTradingEnabled !== true && settings.autoExecution !== true;
  }

  rehearsalAdmitted(settings = this.getSettings()) {
    return this.rehearsalEnabled && !this.enabled && settings.paperMode === true
      && settings.liveTradingEnabled !== true && settings.autoExecution !== true
      && settings.alertsHardDisabled === true && settings.alertsEnabled !== true;
  }

  status() {
    return {
      mode: 'ASSISTED_CANARY',
      enabled: this.enabled,
      rehearsal: this.rehearsalEnabled,
      canaryArmed: this.canaryAdmitted(),
      rehearsalArmed: this.rehearsalAdmitted(),
      armed: this.isSafePaperMode(),
      paperSimulationOnly: true,
      realSubmissionSupported: false,
      pmOrderCapability: 'FAK_PARTIAL_POSSIBLE_SIMULATION_ONLY',
      automaticRetries: false,
      limits: ASSISTED_CANARY_LIMITS,
      attempts: this.attempts,
      unresolvedExposure: clone(this.unresolvedExposure),
      current: clone(this.current)
    };
  }

  emit(type, payload = {}) {
    const rehearsal = this.current?.rehearsal === true || (!this.current && this.rehearsalAdmitted());
    const event = this.record(type, clone({
      ...payload,
      timings: this.current?.timings ?? payload.timings ?? null,
      rehearsal,
      effectLayer: rehearsal ? 'PAPER_SIMULATION' : 'CANARY_CONTROLLER'
    }));
    return event === false ? null : event;
  }

  reject(error, detail = null) {
    return { ok: false, error, detail, status: this.status() };
  }

  transition(state, extra = {}) {
    this.current.state = state;
    this.current.updatedAt = this.now();
    Object.assign(this.current, extra);
    return this.status();
  }

  abort(reason, detail = null, evidence = {}) {
    if (!this.current) return this.reject('NO_ACTIVE_CANARY');
    this.transition('CANARY_ABORT', { abort: { reason, detail, at: this.now() } });
    this.emit('CANARY_ABORT', { ...this.current.evidence, canaryId: this.current.canaryId, reason, detail, ...evidence });
    return { ok: false, error: reason, status: this.status() };
  }

  expose(reason, exposure, state = 'CANARY_FAIL', eventType = 'CANARY_EXPOSURE') {
    this.unresolvedExposure = { canaryId: this.current.canaryId, reason, at: this.now(), ...clone(exposure) };
    this.transition(state, { unresolvedExposure: clone(this.unresolvedExposure) });
    this.emit(eventType, { ...this.current.evidence, ...this.unresolvedExposure });
    if (eventType !== 'CANARY_EXPOSURE') this.emit('CANARY_EXPOSURE', { ...this.current.evidence, ...this.unresolvedExposure });
    return { ok: false, error: reason, status: this.status() };
  }

  preflight({ shadowId, displayedOdds, readyDisplayedAt = null } = {}) {
    if (!this.isSafePaperMode()) return this.reject(this.rehearsalEnabled ? 'REHEARSAL_DISABLED_OR_UNSAFE' : 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');
    if (this.unresolvedExposure) return this.reject('UNRESOLVED_EXPOSURE');
    if (this.attempts >= ASSISTED_CANARY_LIMITS.maxAttemptsPerSession) return this.reject('SESSION_ATTEMPT_LIMIT');
    if (this.current && !terminal.has(this.current.state)) return this.reject('CONCURRENT_CANARY_BLOCKED');
    const trace = this.getTrace(String(shadowId ?? ''));
    const readyPlan = trace?.readyPlan;
    if (!readyPlan || trace?.planState !== 'READY_TO_ACT') return this.reject('READY_PLAN_NOT_FOUND');

    this.attempts += 1;
    const at = this.now();
    const readyAt = finite(readyPlan.T_READY_TO_ACT ?? readyPlan.createdAt ?? readyPlan.preparedAt) ?? at;
    const requestedDisplayedAt = finite(readyDisplayedAt);
    const displayedAt = requestedDisplayedAt !== null && requestedDisplayedAt >= readyAt && requestedDisplayedAt <= at ? requestedDisplayedAt : at;
    this.current = {
      canaryId: this.idFactory('CANARY', at),
      shadowId: readyPlan.shadowId ?? shadowId,
      planId: readyPlan.planId,
      state: 'READY',
      createdAt: at,
      updatedAt: at,
      paperOnly: true,
      rehearsal: this.rehearsalAdmitted(),
      realOrders: 0,
      automaticRetries: false,
      evidence: {},
      timings: { readyAt, readyDisplayedAt: displayedAt, preflightAt: at, readyToPreflightMs: at - displayedAt }
    };
    this.transition('PREFLIGHT');

    const remainingReadyMs = finite(readyPlan.expiresAt) - at;
    this.current.timings.remainingReadyAtPreflightMs = remainingReadyMs;
    if (!(remainingReadyMs >= ASSISTED_CANARY_LIMITS.minReadyRemainingMs)) return this.abort('READY_VALIDITY_TOO_SHORT', { remainingReadyMs });
    const displayed = finite(displayedOdds);
    if (!(displayed >= Number(readyPlan.bookmakerOdds))) return this.abort('DISPLAYED_ODDS_BELOW_PLAN', { displayedOdds: displayed, plannedOdds: readyPlan.bookmakerOdds });
    const health = this.getProviderHealth();
    if (!providerOnline(health.bookmaker) || !providerOnline(health.polymarket)) return this.abort('PROVIDER_UNHEALTHY', { health });
    if (!this.evidenceHealthy()) return this.abort('CRITICAL_EVIDENCE_UNAVAILABLE');

    const verification = this.verifySnapshot(readyPlan.snapshot);
    if (!verification?.pass || !verification.snapshot) return this.abort(verification?.reason ?? 'VERIFY_FAILED', verification?.detail ?? null);
    const snapshot = verification.snapshot;
    const identity = exactIdentity(snapshot);
    const plannedIdentity = exactIdentity(readyPlan.snapshot);
    if (!identityComplete(identity)) return this.abort('INCOMPLETE_IMMUTABLE_IDENTITY', identity);
    if (!sameHedgeIdentity(identity, plannedIdentity)
      || String(identity.bookmakerQuoteVersion) !== String(plannedIdentity.bookmakerQuoteVersion)
      || String(identity.polymarketBookVersion) !== String(plannedIdentity.polymarketBookVersion)) return this.abort('IMMUTABLE_IDENTITY_CHANGED');
    if (snapshot?.bookmaker?.orientationVerified !== true) return this.abort('UNVERIFIED_ORIENTATION');
    const bookmakerWindow = this.getBookmakerWindowEvidence(snapshot);
    if (!bookmakerWindow?.pass || !bookmakerWindow.acknowledgementId) {
      return this.abort(bookmakerWindow?.reason ?? 'BOOKMAKER_WINDOW_NOT_PREPARED');
    }
    const bookmakerAgeMs = at - sourceTimestamp(snapshot, 'bookmaker');
    const polymarketAgeMs = at - sourceTimestamp(snapshot, 'polymarket');
    if (bookmakerAgeMs < 0 || polymarketAgeMs < 0 || bookmakerAgeMs > ASSISTED_CANARY_LIMITS.maxSourceAgeMs
      || polymarketAgeMs > ASSISTED_CANARY_LIMITS.maxSourceAgeMs) return this.abort('SOURCE_STALE', { bookmakerAgeMs, polymarketAgeMs });

    const settings = this.getSettings();
    const calculation = planEconomics(snapshot, settings, at);
    const gate = economicsGate(calculation, snapshot.polymarket.asks ?? []);
    if (gate) return this.abort(gate, calculation?.reason ?? null);
    const evidence = {
      ...identity,
      canaryId: this.current.canaryId,
      shadowId: this.current.shadowId,
      planId: this.current.planId,
      bookmakerWindowAcknowledgementId: bookmakerWindow.acknowledgementId
    };
    this.current.evidence = evidence;
    const plan = {
      bookmakerOutcome: snapshot.bookmaker.outcome,
      bookmakerStakeRub: calculation.bookmakerStakeRub,
      bookmakerOdds: snapshot.bookmaker.odds,
      operatorDisplayedOddsAtPreflight: displayed,
      polymarketOutcome: snapshot.polymarket.outcome,
      polymarketShares: calculation.polymarketShares,
      polymarketCostUsd: calculation.polymarketCostUsd,
      polymarketCostRub: calculation.polymarketCostRub,
      feesRub: calculation.feesRub,
      maxPrice: calculation.maxConsumedPrice,
      bestAsk: calculation.bestAsk,
      vwap: calculation.vwap,
      totalCapitalRub: calculation.totalCapitalRequired,
      guaranteedProfitRub: calculation.executableGuaranteedProfit,
      executableRoiPct: calculation.executableGuaranteedRoiPct,
      profitIfBookmakerWinsRub: calculation.profitByOutcome.bookmaker,
      profitIfPolymarketWinsRub: calculation.profitByOutcome.polymarket,
      fx: settings.usdcRubRate,
      bookmakerAgeMs,
      polymarketAgeMs,
      remainingReadyMs,
      readyExpiresAt: readyPlan.expiresAt,
      preparedAt: at,
      snapshot: clone(snapshot)
    };
    this.transition('BOOK_PENDING', { plan });
    const preflightEvidence = this.emit('CANARY_PREFLIGHT', { ...evidence, at, timings: this.current.timings, limits: ASSISTED_CANARY_LIMITS, plan: { ...plan, snapshot: undefined } });
    if (!preflightEvidence?.eventId) return this.abort('CRITICAL_EVIDENCE_WRITE_FAILED');
    this.current.evidenceIds = { preflight: preflightEvidence.eventId };
    return { ok: true, status: this.status() };
  }

  bookAccepted(canaryId, { actualStake, actualOdds } = {}) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.state !== 'BOOK_PENDING') return this.reject('INVALID_STATE');
    const acknowledgedAt = this.now();
    this.current.timings.operatorClickAt = acknowledgedAt;
    this.current.timings.bookAcceptedAt = acknowledgedAt;
    this.current.timings.preflightToBookAcceptedMs = acknowledgedAt - this.current.timings.preflightAt;
    this.current.timings.totalOperatorReactionMs = acknowledgedAt - this.current.timings.readyDisplayedAt;
    this.current.timings.remainingReadyAtBookAcceptedMs = this.current.plan.readyExpiresAt - acknowledgedAt;
    const stakeRub = finite(actualStake);
    const odds = finite(actualOdds);
    const accepted = {
      stakeRub,
      odds,
      outcome: this.current.plan.bookmakerOutcome,
      operatorDisplayedOddsAtPreflight: this.current.plan.operatorDisplayedOddsAtPreflight,
      acknowledgedAt
    };
    this.transition('BOOK_ACCEPTED_REPORTED', { acceptedBookmaker: accepted });
    const acknowledgementEvidence = this.emit('BOOK_OPERATOR_ACK', { ...this.current.evidence, at: acknowledgedAt, path: 'ACTUAL_TERMS_REPORTED' });
    const acceptedEvidence = this.emit('BOOK_ACCEPTED_REPORTED', { ...this.current.evidence, ...accepted });
    if (!acknowledgementEvidence?.eventId || !acceptedEvidence?.eventId) {
      return this.expose('CRITICAL_EVIDENCE_WRITE_FAILED', { bookmaker: accepted, polymarket: { filledShares: 0 } }, 'CANARY_PARTIAL');
    }
    this.current.evidenceIds = { ...this.current.evidenceIds, acknowledgement: acknowledgementEvidence.eventId, bookmakerAccepted: acceptedEvidence.eventId };
    if (!(stakeRub > 0)) return this.expose('INVALID_ACCEPTED_STAKE', { bookmaker: accepted, polymarket: { filledShares: 0 } }, 'CANARY_PARTIAL');
    if (!(odds > 1)) return this.expose('INVALID_ACCEPTED_ODDS', { bookmaker: accepted, polymarket: { filledShares: 0 } }, 'CANARY_PARTIAL');
    if (stakeRub > ASSISTED_CANARY_LIMITS.maxBookmakerLegRub + 1e-7) {
      return this.expose('BOOKMAKER_LEG_CAP', { bookmaker: accepted, polymarket: { filledShares: 0 }, limitRub: ASSISTED_CANARY_LIMITS.maxBookmakerLegRub }, 'CANARY_PARTIAL');
    }
    return this.revalidateAfterBookAcceptance();
  }

  bookAcceptedExact(canaryId, payload = {}) {
    return this.bookAccepted(canaryId, {
      actualStake: payload.actualStake ?? payload.stakeRub,
      actualOdds: payload.actualOdds ?? payload.odds
    });
  }

  bookAcceptedDifferent(canaryId, payload = {}) {
    return this.bookAcceptedExact(canaryId, payload);
  }

  bookRejected(canaryId, reason = 'BOOKMAKER_REJECTED') {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.state !== 'BOOK_PENDING') return this.reject('INVALID_STATE');
    return this.abort(reason);
  }

  revalidateAfterBookAcceptance() {
    const startedAt = this.now();
    const block = (reason, detail = {}) => this.expose(reason, {
      bookmaker: this.current.acceptedBookmaker,
      polymarket: { filledShares: 0 },
      ...detail
    }, 'CANARY_PARTIAL');
    this.current.timings.pmRevalidationStartedAt = startedAt;
    const health = this.getProviderHealth();
    if (!providerOnline(health.bookmaker) || !providerOnline(health.polymarket)) return block('PROVIDER_DISCONNECT', { health });
    if (!this.evidenceHealthy()) return block('CRITICAL_EVIDENCE_UNAVAILABLE');
    const bookmakerWindow = this.getBookmakerWindowEvidence(this.current.plan.snapshot);
    if (!bookmakerWindow?.pass || String(bookmakerWindow.acknowledgementId ?? '') !== String(this.current.evidence.bookmakerWindowAcknowledgementId ?? '')) {
      return block(bookmakerWindow?.reason ?? 'BOOKMAKER_WINDOW_IDENTITY_CHANGED', { bookmakerWindow });
    }
    const verification = this.verifyAcceptedBookmakerSnapshot(this.current.plan.snapshot);
    if (!verification?.pass || !verification.snapshot) return block(verification?.reason ?? 'PM_REVALIDATION_FAILED', { verification });
    const snapshot = verification.snapshot;
    const identity = exactIdentity(snapshot);
    if (!sameHedgeIdentity(identity, this.current.evidence)) return block('HEDGE_IDENTITY_CHANGED', { identity });
    const polymarketAgeMs = startedAt - sourceTimestamp(snapshot, 'polymarket');
    if (polymarketAgeMs < 0 || polymarketAgeMs > ASSISTED_CANARY_LIMITS.maxSourceAgeMs) return block('PM_SOURCE_STALE', { polymarket: { filledShares: 0, ageMs: polymarketAgeMs } });
    const settings = this.getSettings();
    const hedge = calculateFixedBookmakerHedge({
      bookmakerStakeRub: this.current.acceptedBookmaker.stakeRub,
      bookmakerOdds: this.current.acceptedBookmaker.odds,
      asks: snapshot.polymarket.asks,
      usdcRubRate: settings.usdcRubRate,
      polymarketFeeRate: settings.polymarketFeeRate
    });
    if (hedge.state !== 'CALCULATED') return block('PM_UNAVAILABLE', { detail: hedge.reason });
    const doubled = calculateVwap(snapshot.polymarket.asks, hedge.polymarketShares * ASSISTED_CANARY_LIMITS.depthMultiplier);
    const economicsReason = !doubled.fillable ? 'DEPTH_BELOW_2X'
      : hedge.polymarketCostRub + hedge.feesRub > ASSISTED_CANARY_LIMITS.maxPolymarketLegRub + 1e-7 ? 'POLYMARKET_LEG_CAP'
        : hedge.totalCapitalRequired > ASSISTED_CANARY_LIMITS.maxTotalRub + 1e-7 ? 'TOTAL_CAP'
          : hedge.executableGuaranteedRoiPct < ASSISTED_CANARY_LIMITS.minExecutableRoiPct || hedge.executableGuaranteedRoiPct > ASSISTED_CANARY_LIMITS.maxExecutableRoiPct ? 'ROI_OUT_OF_RANGE'
            : hedge.executableGuaranteedProfit < ASSISTED_CANARY_LIMITS.minGuaranteedProfitRub ? 'PROFIT_BELOW_ONE_RUB' : null;
    if (economicsReason) return block(economicsReason, { hedge });
    this.transition('HEDGE_RECALCULATED', { recalculatedHedge: clone(hedge) });
    const hedgeEvidence = this.emit('HEDGE_RECALCULATED', { ...this.current.evidence, bookmaker: this.current.acceptedBookmaker, hedge });
    if (!hedgeEvidence?.eventId) return block('CRITICAL_EVIDENCE_WRITE_FAILED', { hedge });
    const completedAt = this.now();
    this.current.timings.pmRevalidatedAt = completedAt;
    this.current.timings.bookAcceptedToPmRevalidatedMs = completedAt - this.current.acceptedBookmaker.acknowledgedAt;
    this.current.timings.pmRevalidationLatencyMs = completedAt - startedAt;
    const latencyMs = completedAt - this.current.acceptedBookmaker.acknowledgedAt;
    if (latencyMs > ASSISTED_CANARY_LIMITS.maxBookToPmMs) return block('BOOK_TO_PM_TIMEOUT', { latencyMs });
    const ticketExpiresAt = Math.min(completedAt + ASSISTED_CANARY_LIMITS.maxBookToPmMs, sourceTimestamp(snapshot, 'polymarket') + ASSISTED_CANARY_LIMITS.maxSourceAgeMs);
    const remainingTicketMs = ticketExpiresAt - completedAt;
    if (remainingTicketMs < ASSISTED_CANARY_LIMITS.minTicketRemainingMs) return block('TICKET_VALIDITY_TOO_SHORT', { remainingTicketMs });
    const ticket = {
      ticketId: this.idFactory('PM-TICKET', completedAt),
      createdAt: completedAt,
      expiresAt: ticketExpiresAt,
      remainingTicketMs,
      bookAcceptedToTicketMs: latencyMs,
      tokenId: identity.polymarketTokenId,
      outcome: identity.polymarketOutcome,
      polymarketBookVersion: identity.polymarketBookVersion,
      requestedShares: hedge.polymarketShares,
      maxPrice: hedge.maxPrice,
      bestAsk: hedge.bestAsk,
      vwap: hedge.vwap,
      costUsd: hedge.polymarketCostUsd,
      costRub: hedge.polymarketCostRub,
      feesRub: hedge.feesRub,
      totalCapitalRub: hedge.totalCapitalRequired,
      guaranteedProfitRub: hedge.executableGuaranteedProfit,
      executableRoiPct: hedge.executableGuaranteedRoiPct,
      polymarketAgeMs,
      profitIfBookmakerWinsRub: hedge.profitByOutcome.bookmaker,
      profitIfPolymarketWinsRub: hedge.profitByOutcome.polymarket,
      depth2xFillable: true,
      paperSimulationOnly: true
    };
    this.current.timings.ticketCreatedAt = completedAt;
    this.current.timings.pmRevalidatedToTicketMs = completedAt - this.current.timings.pmRevalidatedAt;
    this.current.timings.ticketCreationLatencyMs = completedAt - startedAt;
    this.current.timings.remainingReadyAtTicketMs = this.current.plan.readyExpiresAt - completedAt;
    this.transition('PM_REVALIDATED', { pmTicket: ticket });
    const ticketEvidence = this.emit('PM_REVALIDATED', { ...this.current.evidence, ...ticket });
    if (!ticketEvidence?.eventId) return block('CRITICAL_EVIDENCE_WRITE_FAILED', { ticket });
    this.current.evidenceIds = { ...this.current.evidenceIds, hedgeRecalculated: hedgeEvidence.eventId, pmRevalidated: ticketEvidence.eventId };
    return { ok: true, status: this.status() };
  }

  simulatePmExecution(canaryId, outcome) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.rehearsal !== true || !this.rehearsalAdmitted()) return this.reject('PAPER_REHEARSAL_REQUIRED');
    const result = this.simulationAdapter.execute(clone(this.current.pmTicket), outcome);
    return this.simulatePmResult(canaryId, result);
  }

  simulatePmResult(canaryId, { status, filledShares = 0, averagePrice = null, orderId = null } = {}) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.orderIntent) return this.reject('DUPLICATE_PM_SUBMISSION_BLOCKED');
    if (this.current.state !== 'PM_REVALIDATED') return this.reject('INVALID_STATE');
    const now = this.now();
    if (now >= this.current.pmTicket.expiresAt) return this.expose('TICKET_EXPIRED', { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 } });
    const normalized = String(status ?? '').toUpperCase();
    const intent = {
      intentId: this.idFactory('PM-INTENT', now),
      submissionTimestamp: now,
      orderId: orderId ?? null,
      tokenId: this.current.pmTicket.tokenId,
      requestedShares: this.current.pmTicket.requestedShares,
      maxPrice: this.current.pmTicket.maxPrice,
      paperSimulationOnly: true,
      idempotent: true,
      automaticRetry: false
    };
    const intentEvidence = this.emit('PM_ORDER_INTENT', { ...this.current.evidence, ...intent });
    if (!intentEvidence?.eventId) return this.expose('CRITICAL_EVIDENCE_WRITE_FAILED', { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 }, intent });
    intent.evidenceId = intentEvidence.eventId;
    this.transition('PM_SUBMITTED', { orderIntent: intent, evidenceIds: { ...this.current.evidenceIds, pmOrderIntent: intentEvidence.eventId } });
    const requested = intent.requestedShares;
    const filled = Math.max(0, Math.min(requested, finite(filledShares) ?? (normalized === 'FILLED' ? requested : 0)));
    const parsedAveragePrice = finite(averagePrice);
    const result = {
      ...intent,
      finalStatus: normalized,
      filledShares: filled,
      averagePrice: parsedAveragePrice,
      remainingShares: Math.max(0, requested - filled),
      resultAt: this.now()
    };
    const resultEvidence = this.emit('PM_ORDER_RESULT', { ...this.current.evidence, ...result });
    if (!resultEvidence?.eventId) return this.expose('PM_STATUS_UNKNOWN', { bookmaker: this.current.acceptedBookmaker, polymarket: { ...result, finalStatus: 'UNKNOWN_EVIDENCE_WRITE' } });
    result.evidenceId = resultEvidence.eventId;
    if (filled > 0 && parsedAveragePrice === null) {
      this.emit('PM_UNKNOWN', { ...this.current.evidence, ...result, reason: 'MISSING_AVERAGE_FILL_PRICE' });
      return this.expose('PM_STATUS_UNKNOWN', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    }
    if (filled > 0 && parsedAveragePrice > this.current.pmTicket.maxPrice + 1e-9) {
      return this.expose('PM_PRICE_CAP_EXCEEDED', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    }
    if (normalized === 'FILLED' && filled >= requested - 1e-7) {
      this.transition('PM_FILLED', { pmOrderResult: result });
      this.transition('SETTLEMENT_PENDING');
      this.emit('CANARY_COMPLETE', { ...this.current.evidence, ...result, state: 'SETTLEMENT_PENDING', paperSimulationOnly: true });
      return { ok: true, status: this.status() };
    }
    if (normalized === 'PARTIAL' || (filled > 0 && filled < requested - 1e-7)) {
      this.emit('PM_PARTIAL', { ...this.current.evidence, ...result });
      return this.expose('PM_PARTIAL_FILL', { bookmaker: this.current.acceptedBookmaker, polymarket: result }, 'CANARY_PARTIAL');
    }
    if (normalized === 'UNKNOWN' || normalized === 'TIMEOUT') {
      this.emit('PM_UNKNOWN', { ...this.current.evidence, ...result });
      return this.expose('PM_STATUS_UNKNOWN', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    }
    return this.expose('PM_NOT_FILLED', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
  }

  abortByOperator(canaryId) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (['BOOK_ACCEPTED_REPORTED', 'HEDGE_RECALCULATED', 'PM_REVALIDATED', 'PM_SUBMITTED', 'PM_FILLED'].includes(this.current.state)) {
      return this.expose('OPERATOR_ABORT_AFTER_BOOK_ACCEPTED', { bookmaker: this.current.acceptedBookmaker, polymarket: this.current.pmOrderResult ?? { filledShares: 0 } });
    }
    return this.abort('OPERATOR_ABORT');
  }

  reconcileSettlement(canaryId, note = null) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.state !== 'SETTLEMENT_PENDING' && !this.unresolvedExposure) return this.reject('NOT_RECONCILABLE');
    const payload = { ...this.current.evidence, canaryId, at: this.now(), note: String(note ?? '').slice(0, 300), priorExposure: clone(this.unresolvedExposure) };
    this.emit('SETTLEMENT_RECONCILED', payload);
    this.current.reconciled = payload;
    this.unresolvedExposure = null;
    return { ok: true, status: this.status() };
  }
}
