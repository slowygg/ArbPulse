import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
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
const stripSignedOrderMaterial = (value) => {
  if (Array.isArray(value)) return value.map(stripSignedOrderMaterial);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['signedOrder', 'orderHashPayload', 'orderSignature', 'signature'].includes(key))
    .map(([key, item]) => [key, stripSignedOrderMaterial(item)]));
};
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

function ticketConfirmationDigest(canaryId, acceptedBookmaker, ticket) {
  const fields = [canaryId, ticket?.ticketId, ticket?.expiresAt, ticket?.tokenId, ticket?.outcome,
    ticket?.polymarketBookVersion, ticket?.requestedShares, ticket?.maxPrice, ticket?.maxSpendUsd,
    ticket?.costRub, ticket?.feesRub, ticket?.totalCapitalRub, ticket?.guaranteedProfitRub,
    ticket?.executableRoiPct, acceptedBookmaker?.stakeRub, acceptedBookmaker?.odds];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

const sameAmount = (left, right) => Number.isFinite(Number(left)) && Number.isFinite(Number(right))
  && Math.abs(Number(left) - Number(right)) <= 1e-7;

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
    monotonicNow = () => performance.now(),
    idFactory = (prefix, at) => `${prefix}-${at}-${Math.random().toString(16).slice(2, 10)}`,
    simulationAdapter = new PaperCanarySimulationAdapter(),
    realAdapter = null,
    intentStore = null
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
    this.monotonicNow = monotonicNow;
    this.idFactory = idFactory;
    if (simulationAdapter?.kind !== 'PAPER_SIMULATION' || typeof simulationAdapter.execute !== 'function') {
      throw new Error('PAPER_SIMULATION_ADAPTER_REQUIRED');
    }
    this.simulationAdapter = simulationAdapter;
    this.realAdapter = realAdapter;
    this.intentStore = intentStore;
    this.realReadiness = null;
    this.attempts = 0;
    this.current = null;
    this.unresolvedExposure = null;
  }

  isSafePaperMode() {
    const settings = this.getSettings();
    return (this.canaryAdmitted(settings) || this.rehearsalAdmitted(settings));
  }

  realCanaryConfigured(settings = this.getSettings()) {
    return this.enabled && settings.paperMode === false && settings.liveTradingEnabled === true
      && settings.realPolymarketCanaryEnabled === true && settings.autoExecution === false;
  }

  realCanaryAdmitted(settings = this.getSettings()) {
    const capabilities = this.realAdapter?.capabilities?.() ?? {};
    const store = this.intentStore?.status?.() ?? { available: false, unresolved: 0 };
    return this.realCanaryConfigured(settings) && capabilities.submissionSupported === true
      && store.available === true && store.unresolved === 0;
  }

  isOperationalMode() {
    return this.isSafePaperMode() || this.realCanaryConfigured();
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
    const settings = this.getSettings();
    const capabilities = this.realAdapter?.capabilities?.() ?? { submissionSupported: false, blocker: 'REAL_PM_ADAPTER_UNAVAILABLE' };
    const intentStore = this.intentStore?.status?.() ?? { available: false, unresolved: 0, blocker: 'DURABLE_INTENT_STORE_UNAVAILABLE' };
    const realConfigured = this.realCanaryConfigured(settings);
    const ticketLive = this.current?.state === 'PM_REVALIDATED' && Number(this.current?.pmTicket?.expiresAt) > this.now();
    const readiness = this.realReadiness ?? {
      credentialsReady: false, walletReady: false, balanceReady: false, allowanceReady: false, ready: false
    };
    const realState = !realConfigured ? 'DISARMED'
      : this.realCanaryAdmitted(settings) && ticketLive && readiness.ready === true ? 'READY_FOR_CONFIRMATION' : 'NOT_READY';
    return {
      mode: 'ASSISTED_CANARY',
      enabled: this.enabled,
      rehearsal: this.rehearsalEnabled,
      canaryArmed: this.canaryAdmitted(),
      rehearsalArmed: this.rehearsalAdmitted(),
      armed: this.isOperationalMode(),
      paperSimulationOnly: !realConfigured,
      realSubmissionSupported: capabilities.submissionSupported === true,
      pmOrderCapability: capabilities.submissionSupported === true ? 'FAK_GUARDED_REAL_OR_PAPER_SIMULATION' : 'FAK_PAPER_SIMULATION_REAL_BLOCKED',
      realPmHedge: {
        state: realState,
        gateEnabled: settings.realPolymarketCanaryEnabled === true,
        configured: realConfigured,
        blocker: capabilities.submissionSupported !== true ? capabilities.blocker
          : intentStore.available !== true ? intentStore.blocker
            : intentStore.unresolved > 0 ? 'UNRESOLVED_DURABLE_INTENT' : readiness.blocker ?? null,
        credentialsReady: readiness.credentialsReady === true,
        walletReady: readiness.walletReady === true,
        balanceReady: readiness.balanceReady === true,
        allowanceReady: readiness.allowanceReady === true,
        reconciliationReady: capabilities.reconciliationReady === true,
        unresolvedIntents: intentStore.unresolved ?? 0
      },
      automaticRetries: false,
      limits: ASSISTED_CANARY_LIMITS,
      attempts: this.attempts,
      unresolvedExposure: clone(this.unresolvedExposure),
      current: stripSignedOrderMaterial(this.current)
    };
  }

  emit(type, payload = {}) {
    const rehearsal = this.current?.rehearsal === true || (!this.current && this.rehearsalAdmitted());
    const event = this.record(type, clone({
      ...payload,
      timings: this.current?.timings ?? payload.timings ?? null,
      rehearsal,
      effectLayer: rehearsal ? 'PAPER_SIMULATION' : this.current?.realMode ? 'REAL_CANARY_CONTROLLER' : 'CANARY_CONTROLLER'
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

  preflight({ shadowId, displayedOdds, readyDisplayedAt = null, operatorTiming = null } = {}) {
    if (!this.isOperationalMode()) return this.reject(this.rehearsalEnabled ? 'REHEARSAL_DISABLED_OR_UNSAFE' : 'ASSISTED_CANARY_DISABLED_OR_UNSAFE');
    if (this.realCanaryConfigured() && !this.realCanaryAdmitted()) return this.reject(this.status().realPmHedge.blocker ?? 'REAL_PM_CANARY_NOT_READY');
    if (this.unresolvedExposure) return this.reject('UNRESOLVED_EXPOSURE');
    if (this.attempts >= ASSISTED_CANARY_LIMITS.maxAttemptsPerSession) return this.reject('SESSION_ATTEMPT_LIMIT');
    if (this.current && !terminal.has(this.current.state)) return this.reject('CONCURRENT_CANARY_BLOCKED');
    const trace = this.getTrace(String(shadowId ?? ''));
    const readyPlan = trace?.readyPlan;
    if (!readyPlan || trace?.planState !== 'READY_TO_ACT') return this.reject('READY_PLAN_NOT_FOUND');

    this.attempts += 1;
    const at = this.now();
    const monotonicAt = this.monotonicNow();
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
      paperOnly: !this.realCanaryConfigured(),
      realMode: this.realCanaryConfigured(),
      rehearsal: this.rehearsalAdmitted(),
      realOrders: 0,
      automaticRetries: false,
      evidence: {},
      timings: {
        readyAt,
        opportunityDetectedAt: readyAt,
        readyIssuedAt: finite(readyPlan.createdAt) ?? readyAt,
        readyDisplayedAt: displayedAt,
        preflightAt: at,
        opportunityToReadyIssuedMs: Number.isFinite(operatorTiming?.T_PLAN_READY_MONOTONIC)
          && Number.isFinite(operatorTiming?.T_SIGNAL_MONOTONIC)
          ? operatorTiming.T_PLAN_READY_MONOTONIC - operatorTiming.T_SIGNAL_MONOTONIC : null,
        readyIssuedToDisplayedMs: Number.isFinite(operatorTiming?.T_READY_DISPLAYED_MONOTONIC)
          && Number.isFinite(operatorTiming?.T_PLAN_READY_MONOTONIC)
          ? operatorTiming.T_READY_DISPLAYED_MONOTONIC - operatorTiming.T_PLAN_READY_MONOTONIC : null,
        readyDisplayedToPreflightMs: Number.isFinite(operatorTiming?.T_READY_DISPLAYED_MONOTONIC)
          ? monotonicAt - operatorTiming.T_READY_DISPLAYED_MONOTONIC : null,
        readyToPreflightMs: Number.isFinite(operatorTiming?.T_READY_DISPLAYED_MONOTONIC)
          ? monotonicAt - operatorTiming.T_READY_DISPLAYED_MONOTONIC : null,
        bookmakerLinkOpenedMonotonicAt: Number.isFinite(operatorTiming?.T_BOOKMAKER_OPEN_ACTION_MONOTONIC)
          ? operatorTiming.T_BOOKMAKER_OPEN_ACTION_MONOTONIC : null,
        preflightMonotonicAt: monotonicAt,
        readyAtMonotonic: monotonicAt - Math.max(0, at - readyAt)
      }
    };
    this.transition('PREFLIGHT');

    const remainingReadyMs = finite(readyPlan.expiresAt) - at;
    this.current.timings.remainingReadyAtPreflightMs = remainingReadyMs;
    this.current.timings.readyRemainingAtPreflightMonotonicMs = Math.max(0, remainingReadyMs);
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
    const acknowledgedMonotonicAt = this.monotonicNow();
    const synthetic = this.current.rehearsal === true;
    this.current.timings.operatorClickAt = acknowledgedAt;
    this.current.timings.bookAcceptedAt = acknowledgedAt;
    this.current.timings.preflightToBookAcceptedMs = acknowledgedAt - this.current.timings.preflightAt;
    this.current.timings.totalOperatorReactionMs = acknowledgedAt - this.current.timings.readyDisplayedAt;
    this.current.timings.remainingReadyAtBookAcceptedMs = this.current.plan.readyExpiresAt - acknowledgedAt;
    this.current.timings.bookAcceptedMonotonicAt = acknowledgedMonotonicAt;
    this.current.timings.readyRemainingAtBookAcceptedMonotonicMs = Math.max(0,
      (this.current.timings.readyRemainingAtPreflightMonotonicMs ?? 0)
      - (acknowledgedMonotonicAt - this.current.timings.preflightMonotonicAt));
    this.current.timings.bookmakerLinkToAcceptedMs = Number.isFinite(this.current.timings.bookmakerLinkOpenedMonotonicAt)
      ? acknowledgedMonotonicAt - this.current.timings.bookmakerLinkOpenedMonotonicAt : null;
    this.current.timings.readyDisplayedToBookAcceptedMs = Number.isFinite(this.current.timings.readyDisplayedToPreflightMs)
      ? this.current.timings.readyDisplayedToPreflightMs + (acknowledgedMonotonicAt - this.current.timings.preflightMonotonicAt) : null;
    const stakeRub = finite(actualStake);
    const odds = finite(actualOdds);
    const accepted = {
      stakeRub,
      odds,
      outcome: this.current.plan.bookmakerOutcome,
      synthetic,
      paperSimulationOnly: synthetic,
      operatorDisplayedOddsAtPreflight: this.current.plan.operatorDisplayedOddsAtPreflight,
      acknowledgedAt
    };
    this.transition('BOOK_ACCEPTED_REPORTED', { acceptedBookmaker: accepted });
    const acknowledgementEvidence = this.emit('BOOK_OPERATOR_ACK', { ...this.current.evidence, at: acknowledgedAt,
      path: synthetic ? 'SIMULATED_ACCEPTED_TERMS_REPORTED' : 'ACTUAL_TERMS_REPORTED',
      synthetic, paperSimulationOnly: synthetic, timings: this.current.timings });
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
    const startedMonotonicAt = this.monotonicNow();
    const block = (reason, detail = {}) => this.expose(reason, {
      bookmaker: this.current.acceptedBookmaker,
      polymarket: { filledShares: 0 },
      ...detail
    }, 'CANARY_PARTIAL');
    this.current.timings.pmRevalidationStartedAt = startedAt;
    this.current.timings.pmRevalidationStartedMonotonicAt = startedMonotonicAt;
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
    const completedMonotonicAt = this.monotonicNow();
    this.current.timings.pmRevalidatedAt = completedAt;
    this.current.timings.pmRevalidatedMonotonicAt = completedMonotonicAt;
    this.current.timings.bookAcceptedToPmRevalidatedMs = completedMonotonicAt - this.current.timings.bookAcceptedMonotonicAt;
    this.current.timings.pmRevalidationLatencyMs = completedMonotonicAt - startedMonotonicAt;
    const latencyMs = completedAt - this.current.acceptedBookmaker.acknowledgedAt;
    this.current.timings.bookAcceptanceToPmValidationStartMs = startedMonotonicAt - this.current.timings.bookAcceptedMonotonicAt;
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
      maxSpendUsd: hedge.polymarketCostUsd,
      paperSimulationOnly: !this.current.realMode
    };
    ticket.confirmationDigest = ticketConfirmationDigest(this.current.canaryId, this.current.acceptedBookmaker, ticket);
    this.current.timings.ticketCreatedAt = completedAt;
    this.current.timings.pmRevalidatedToTicketMs = completedAt - this.current.timings.pmRevalidatedAt;
    this.current.timings.ticketCreationLatencyMs = completedAt - startedAt;
    this.current.timings.remainingReadyAtTicketMs = this.current.plan.readyExpiresAt - completedAt;
    this.current.timings.pmTicketCreatedMonotonicAt = completedMonotonicAt;
    this.current.timings.readyRemainingAtTicketMonotonicMs = Math.max(0,
      (this.current.timings.readyRemainingAtPreflightMonotonicMs ?? 0)
      - (completedMonotonicAt - this.current.timings.preflightMonotonicAt));
    this.current.timings.pmTicketRemainingAtCreationMs = remainingTicketMs;
    this.current.timings.executableRoiAtPaperConfirmationPct = this.current.rehearsal ? hedge.executableGuaranteedRoiPct : null;
    this.transition('PM_REVALIDATED', { pmTicket: ticket });
    const ticketEvidence = this.emit('PM_REVALIDATED', { ...this.current.evidence, ...ticket });
    if (!ticketEvidence?.eventId) return block('CRITICAL_EVIDENCE_WRITE_FAILED', { ticket });
    this.current.evidenceIds = { ...this.current.evidenceIds, hedgeRecalculated: hedgeEvidence.eventId, pmRevalidated: ticketEvidence.eventId };
    return { ok: true, status: this.status() };
  }

  async refreshRealReadiness() {
    this.realReadiness = null;
    if (!this.realCanaryConfigured() || this.current?.state !== 'PM_REVALIDATED') return this.status();
    const capabilities = this.realAdapter?.capabilities?.() ?? {};
    if (capabilities.submissionSupported !== true) return this.status();
    this.realReadiness = await this.realAdapter.readiness(clone(this.current.pmTicket));
    return this.status();
  }

  async confirmRealPmHedge(canaryId, { ticketId, confirmationDigest, operatorConfirmed = false } = {}) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    const existing = this.intentStore?.find?.(canaryId, ticketId);
    if (existing) return this.resolveExistingIntent(existing);
    if (!this.realCanaryConfigured()) return this.reject('REAL_PM_CANARY_DISARMED');
    if (this.getSettings().autoExecution === true) return this.reject('AUTO_EXECUTION_MUST_REMAIN_DISABLED');
    if (!this.realCanaryAdmitted()) return this.reject(this.status().realPmHedge.blocker ?? 'REAL_PM_CANARY_NOT_READY');
    if (this.current.state !== 'PM_REVALIDATED') return this.reject('PM_REVALIDATED_REQUIRED');
    if (operatorConfirmed !== true) return this.reject('EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED');
    if (!ticketId || String(ticketId) !== String(this.current.pmTicket?.ticketId ?? '')) return this.reject('PM_TICKET_IDENTITY_MISMATCH');
    if (!confirmationDigest || confirmationDigest !== this.current.pmTicket?.confirmationDigest) {
      return this.reject('PM_TICKET_ECONOMICS_CONFIRMATION_REQUIRED');
    }
    const now = this.now();
    if (now >= Number(this.current.pmTicket.expiresAt)) return this.expose('TICKET_EXPIRED', { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 } });
    const status = await this.refreshRealReadiness();
    if (status.realPmHedge.state !== 'READY_FOR_CONFIRMATION') return this.reject(status.realPmHedge.blocker ?? 'POLYMARKET_ACCOUNT_NOT_READY');
    const finalCheck = this.validateCurrentRealTicket({ expectedCanaryId: canaryId, expectedTicketId: ticketId, expectedConfirmationDigest: confirmationDigest });
    if (!finalCheck.pass) return this.reject(finalCheck.reason, finalCheck.detail ?? null);

    const ticket = this.current.pmTicket;
    let prepared;
    try { prepared = await this.realAdapter.prepare({ ticket: clone(ticket) }); }
    catch (error) { return this.reject('POLYMARKET_ORDER_PREPARATION_FAILED', { message: String(error?.message ?? error).slice(0, 300) }); }
    const postSigningCheck = this.validateCurrentRealTicket({ expectedCanaryId: canaryId, expectedTicketId: ticketId, expectedConfirmationDigest: confirmationDigest });
    if (!postSigningCheck.pass) return this.reject(postSigningCheck.reason, postSigningCheck.detail ?? null);
    if (!prepared?.signedOrder || !prepared?.orderHashPayload || !prepared?.preSubmitOrderHash) {
      return this.reject('POLYMARKET_PRE_SUBMIT_IDENTITY_UNAVAILABLE');
    }
    const intentId = this.idFactory('REAL-PM-INTENT', now);
    const intent = {
      intentId,
      canaryId,
      planId: this.current.planId,
      ticketId: ticket.ticketId,
      providerEventId: this.current.evidence.providerEventId,
      bookmakerSlug: this.current.evidence.bookmakerSlug,
      bookmakerMarketId: this.current.evidence.bookmakerMarketId,
      polymarketEventId: this.current.evidence.polymarketEventId,
      polymarketMarketId: this.current.evidence.polymarketMarketId,
      tokenId: ticket.tokenId,
      outcome: ticket.outcome,
      expectedShares: ticket.requestedShares,
      maxPrice: ticket.maxPrice,
      maxSpendUsd: ticket.maxSpendUsd ?? ticket.costUsd,
      polymarketBookVersion: ticket.polymarketBookVersion,
      acceptedBookmaker: clone(this.current.acceptedBookmaker),
      createdAt: now,
      orderType: 'FAK',
      status: 'SIGNED_NOT_SUBMITTED',
      preSubmitOrderHash: prepared.preSubmitOrderHash,
      signedOrder: clone(prepared.signedOrder),
      orderHashPayload: clone(prepared.orderHashPayload),
      orderProtocolVersion: prepared.protocolVersion,
      orderChainId: prepared.chainId,
      orderExchange: prepared.exchange,
      orderMaker: prepared.maker,
      orderFunder: prepared.funder ?? prepared.maker,
      orderSigner: prepared.signer,
      orderMakerAmount: prepared.makerAmount,
      orderTakerAmount: prepared.takerAmount,
      orderSalt: prepared.salt,
      orderTimestamp: prepared.timestamp,
      orderSignatureType: prepared.signatureType,
      orderSignature: prepared.signature ?? prepared.signedOrder.signature,
      automaticRetry: false
    };
    let stored;
    try { stored = this.intentStore.create(intent); }
    catch { return this.expose('DURABLE_INTENT_WRITE_FAILED', { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 } }); }
    if (!stored.created) return this.resolveExistingIntent(stored.intent);
    const intentEvidence = this.emit('REAL_PM_INTENT_CREATED', {
      ...this.current.evidence,
      ...stripSignedOrderMaterial(intent),
      status: 'SIGNED_NOT_SUBMITTED'
    });
    if (!intentEvidence?.eventId) return this.expose('CRITICAL_EVIDENCE_WRITE_FAILED', {
      bookmaker: this.current.acceptedBookmaker,
      polymarket: { filledShares: 0 },
      intent: stripSignedOrderMaterial(intent)
    });
    let submitting;
    try { submitting = this.intentStore.update(intentId, { status: 'SUBMITTING', evidenceId: intentEvidence.eventId }); }
    catch { return this.expose('DURABLE_INTENT_WRITE_FAILED', {
      bookmaker: this.current.acceptedBookmaker,
      polymarket: { filledShares: 0 },
      intent: stripSignedOrderMaterial(intent)
    }); }
    const submitDeadlineCheck = () => this.validateCurrentRealTicket({
      expectedCanaryId: canaryId,
      expectedTicketId: ticketId,
      expectedConfirmationDigest: confirmationDigest,
      minRemainingMs: ASSISTED_CANARY_LIMITS.minTicketRemainingMs,
      allowSubmitting: true
    });
    const beforeSubmit = submitDeadlineCheck();
    if (!beforeSubmit.pass) return this.recordKnownNoSubmit(intentId, beforeSubmit.reason);
    this.transition('PM_SUBMITTED', { orderIntent: submitting, evidenceIds: { ...this.current.evidenceIds, realPmIntent: intentEvidence.eventId } });
    this.emit('REAL_PM_SUBMITTING', { ...this.current.evidence, intentId, ticketId });
    let result = await this.realAdapter.submit({ intent: clone(submitting), ticket: clone(ticket), beforePost: submitDeadlineCheck });
    if (result.status === 'NOT_SUBMITTED') return this.recordKnownNoSubmit(intentId, result.reason ?? 'PM_SUBMIT_DEADLINE_FAILED');
    this.current.realOrders += 1;
    if (result.status === 'UNKNOWN' && !result.reconciliationStatus) {
      const withUnknown = this.intentStore.update(intentId, { status: 'UNKNOWN', orderId: intent.preSubmitOrderHash, result: clone(result) });
      const reconciled = await this.realAdapter.reconcile(withUnknown);
      if (reconciled.status !== 'UNKNOWN') {
        result = reconciled;
        this.emit('REAL_PM_RECONCILED', { ...this.current.evidence, intentId, result });
      }
    }
    return this.applyRealResult(intentId, result);
  }

  recordKnownNoSubmit(intentId, reason) {
    try { this.intentStore.update(intentId, { status: 'SIGNED_NOT_SUBMITTED', noSubmitReason: reason }); }
    catch { return this.expose('DURABLE_INTENT_WRITE_FAILED', { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 }, intentId }, 'CANARY_PARTIAL'); }
    return this.expose(reason, { bookmaker: this.current.acceptedBookmaker, polymarket: { filledShares: 0 }, intentId, postAttempted: false }, 'CANARY_PARTIAL');
  }

  validateCurrentRealTicket({ expectedCanaryId = null, expectedTicketId = null, expectedConfirmationDigest = null, minRemainingMs = 0, allowSubmitting = false } = {}) {
    const ticket = this.current?.pmTicket;
    const now = this.now();
    if (!ticket || (this.current?.state !== 'PM_REVALIDATED' && !(allowSubmitting && this.current?.state === 'PM_SUBMITTED'))) {
      return { pass: false, reason: 'PM_REVALIDATED_REQUIRED' };
    }
    if (expectedCanaryId !== null && String(this.current.canaryId) !== String(expectedCanaryId)) return { pass: false, reason: 'CANARY_NOT_FOUND' };
    if (expectedTicketId !== null && String(ticket.ticketId) !== String(expectedTicketId)) return { pass: false, reason: 'PM_TICKET_IDENTITY_MISMATCH' };
    if (expectedConfirmationDigest !== null && (ticket.confirmationDigest !== expectedConfirmationDigest
      || ticketConfirmationDigest(this.current.canaryId, this.current.acceptedBookmaker, ticket) !== expectedConfirmationDigest)) {
      return { pass: false, reason: 'PM_TICKET_ECONOMICS_CHANGED' };
    }
    if (now >= Number(ticket.expiresAt)) return { pass: false, reason: 'TICKET_EXPIRED' };
    if (Number(ticket.expiresAt) - now < minRemainingMs) return { pass: false, reason: 'TICKET_VALIDITY_TOO_SHORT' };
    const costRub = finite(ticket.costRub);
    const feesRub = finite(ticket.feesRub);
    const totalCapitalRub = finite(ticket.totalCapitalRub);
    if (!(finite(ticket.requestedShares) > 0) || !(finite(ticket.maxPrice) > 0 && finite(ticket.maxPrice) < 1)
      || !(finite(ticket.maxSpendUsd ?? ticket.costUsd) > 0) || !(costRub >= 0) || !(feesRub >= 0) || !(totalCapitalRub > 0)
      || costRub + feesRub > ASSISTED_CANARY_LIMITS.maxPolymarketLegRub + 1e-7
      || totalCapitalRub > ASSISTED_CANARY_LIMITS.maxTotalRub + 1e-7) {
      return { pass: false, reason: 'PM_TICKET_OUTSIDE_CANARY_CAPS' };
    }
    const health = this.getProviderHealth();
    if (!providerOnline(health.bookmaker) || !providerOnline(health.polymarket)) {
      return { pass: false, reason: 'PROVIDER_UNHEALTHY', detail: health };
    }
    if (!this.evidenceHealthy()) return { pass: false, reason: 'CRITICAL_EVIDENCE_UNAVAILABLE' };
    const verification = this.verifyAcceptedBookmakerSnapshot(this.current.plan.snapshot);
    if (!verification?.pass || !verification.snapshot) {
      return { pass: false, reason: verification?.reason ?? 'PM_TICKET_REVALIDATION_FAILED', detail: verification?.detail ?? null };
    }
    const snapshot = verification.snapshot;
    const identity = exactIdentity(snapshot);
    if (!sameHedgeIdentity(identity, this.current.evidence)
      || String(identity.polymarketBookVersion ?? '') !== String(ticket.polymarketBookVersion ?? '')) {
      return { pass: false, reason: 'PM_TICKET_IDENTITY_CHANGED', detail: identity };
    }
    const ageMs = now - sourceTimestamp(snapshot, 'polymarket');
    if (ageMs < 0 || ageMs > ASSISTED_CANARY_LIMITS.maxSourceAgeMs) {
      return { pass: false, reason: 'PM_SOURCE_STALE', detail: { ageMs } };
    }
    const settings = this.getSettings();
    const hedge = calculateFixedBookmakerHedge({
      bookmakerStakeRub: this.current.acceptedBookmaker?.stakeRub,
      bookmakerOdds: this.current.acceptedBookmaker?.odds,
      asks: snapshot.polymarket?.asks,
      usdcRubRate: settings.usdcRubRate,
      polymarketFeeRate: settings.polymarketFeeRate
    });
    if (hedge.state !== 'CALCULATED'
      || !sameAmount(hedge.polymarketShares, ticket.requestedShares)
      || !sameAmount(hedge.maxPrice, ticket.maxPrice)
      || !sameAmount(hedge.polymarketCostUsd, ticket.costUsd)
      || !sameAmount(hedge.polymarketCostRub, ticket.costRub)
      || !sameAmount(hedge.feesRub, ticket.feesRub)
      || !sameAmount(hedge.totalCapitalRequired, ticket.totalCapitalRub)
      || !sameAmount(hedge.executableGuaranteedProfit, ticket.guaranteedProfitRub)
      || !sameAmount(hedge.executableGuaranteedRoiPct, ticket.executableRoiPct)) {
      return { pass: false, reason: 'PM_TICKET_ECONOMICS_CHANGED' };
    }
    if (!calculateVwap(snapshot.polymarket.asks, hedge.polymarketShares * ASSISTED_CANARY_LIMITS.depthMultiplier).fillable) {
      return { pass: false, reason: 'DEPTH_BELOW_2X' };
    }
    // Snapshot verification and economics can consume the last milliseconds
    // of a ticket. This is the final synchronous clock read before POST.
    const postCheckAt = this.now();
    if (postCheckAt >= Number(ticket.expiresAt)) return { pass: false, reason: 'TICKET_EXPIRED' };
    if (Number(ticket.expiresAt) - postCheckAt < minRemainingMs) return { pass: false, reason: 'TICKET_VALIDITY_TOO_SHORT' };
    return { pass: true };
  }

  async resolveExistingIntent(intent) {
    const status = String(intent?.status ?? '').toUpperCase();
    if (['FILLED', 'PARTIAL', 'REJECTED'].includes(status)) {
      return { ok: status === 'FILLED', duplicate: true, result: clone(intent.result ?? intent), status: this.status(), error: status === 'FILLED' ? undefined : `PM_${status}` };
    }
    if (status === 'SIGNED_NOT_SUBMITTED') {
      return this.reject('SIGNED_ORDER_NOT_SUBMITTED_REQUIRES_OPERATOR_REVIEW', { intentId: intent.intentId });
    }
    const result = await this.realAdapter.reconcile(intent);
    if (result.status === 'UNKNOWN') return this.reject('UNRESOLVED_PM_INTENT_REQUIRES_RECONCILIATION', { intentId: intent.intentId });
    this.emit('REAL_PM_RECONCILED', { ...this.current?.evidence, intentId: intent.intentId, result });
    return this.applyRealResult(intent.intentId, result);
  }

  applyRealResult(intentId, result) {
    const providerStatus = String(result?.status ?? 'UNKNOWN').toUpperCase();
    const filled = finite(result?.filledShares) ?? 0;
    const average = finite(result?.averageFillPrice);
    const spend = finite(result?.actualSpendUsd);
    const outsideTicket = filled > 0 && (average === null || average > this.current.pmTicket.maxPrice + 1e-9
      || spend === null || spend > (this.current.pmTicket.maxSpendUsd ?? this.current.pmTicket.costUsd) + 0.000001);
    const completeFill = providerStatus === 'FILLED' && filled >= this.current.pmTicket.requestedShares - 1e-7;
    const normalized = providerStatus === 'VIOLATION' || outsideTicket ? 'VIOLATION'
      : completeFill ? 'FILLED'
        : providerStatus === 'PARTIAL' || filled > 0 ? 'PARTIAL'
          : providerStatus === 'REJECTED' ? 'REJECTED' : 'UNKNOWN';
    const previousIntent = this.intentStore.get(intentId);
    const stored = this.intentStore.update(intentId, { status: normalized, providerStatus,
      orderId: result?.orderId ?? previousIntent?.preSubmitOrderHash ?? previousIntent?.orderId ?? null,
      result: clone(result), terminalAt: this.now() });
    const resultEvidence = this.emit('REAL_PM_RESULT', { ...this.current.evidence, intentId, ...result, providerStatus, status: normalized });
    this.current.orderIntent = stored;
    if (!resultEvidence?.eventId) return this.expose('PM_STATUS_UNKNOWN', { bookmaker: this.current.acceptedBookmaker, polymarket: { ...result, finalStatus: 'UNKNOWN_EVIDENCE_WRITE' } });
    if (providerStatus === 'VIOLATION') {
      return this.expose('PM_ORDER_IDENTITY_VIOLATION', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    }
    if (outsideTicket) {
      return this.expose('PM_FILL_OUTSIDE_TICKET', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    }
    if (normalized === 'FILLED') {
      this.transition('PM_FILLED', { pmOrderResult: clone(result) });
      this.transition('SETTLEMENT_PENDING');
      this.emit('CANARY_COMPLETE', { ...this.current.evidence, ...result, state: 'SETTLEMENT_PENDING', paperSimulationOnly: false });
      return { ok: true, result: clone(result), status: this.status() };
    }
    if (normalized === 'PARTIAL' || filled > 0) {
      this.emit('PM_PARTIAL', { ...this.current.evidence, ...result });
      return this.expose('PM_PARTIAL_FILL', { bookmaker: this.current.acceptedBookmaker, polymarket: result }, 'CANARY_PARTIAL');
    }
    if (normalized === 'REJECTED') return this.expose('PM_REJECTED', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
    this.emit('PM_UNKNOWN', { ...this.current.evidence, ...result });
    return this.expose('PM_STATUS_UNKNOWN', { bookmaker: this.current.acceptedBookmaker, polymarket: result });
  }

  async reconcileUnresolvedIntents() {
    const rows = this.intentStore?.unresolved?.() ?? [];
    const summary = { checked: 0, resolved: 0, unresolved: 0, results: [] };
    for (const intent of rows) {
      const status = String(intent?.status ?? '').toUpperCase();
      if (!['SUBMITTING', 'UNKNOWN'].includes(status)) {
        summary.unresolved += 1;
        summary.results.push({ intentId: intent.intentId, status, action: 'NO_SUBMIT' });
        continue;
      }
      summary.checked += 1;
      const result = await this.realAdapter.reconcile(intent);
      const normalized = String(result?.status ?? 'UNKNOWN').toUpperCase();
      const durableStatus = ['FILLED', 'REJECTED', 'PARTIAL', 'VIOLATION'].includes(normalized) ? normalized : 'UNKNOWN';
      this.intentStore.update(intent.intentId, {
        status: durableStatus,
        orderId: intent.preSubmitOrderHash ?? result?.orderId ?? intent.orderId ?? null,
        result: clone(result),
        reconciledAt: this.now()
      });
      this.emit('REAL_PM_RECONCILED', { intentId: intent.intentId, result, restartRecovery: true });
      if (['FILLED', 'REJECTED'].includes(durableStatus)) summary.resolved += 1;
      else summary.unresolved += 1;
      summary.results.push({ intentId: intent.intentId, status: durableStatus, action: 'RECONCILED_ONLY' });
    }
    return summary;
  }

  simulatePmExecution(canaryId, outcome) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.rehearsal !== true || !this.rehearsalAdmitted()) return this.reject('PAPER_REHEARSAL_REQUIRED');
    const confirmedMonotonicAt = this.monotonicNow();
    this.current.timings.paperHedgeConfirmedAt = this.now();
    this.current.timings.paperHedgeConfirmedMonotonicAt = confirmedMonotonicAt;
    this.current.timings.pmTicketRemainingAtPaperConfirmationMs = Math.max(0,
      (this.current.timings.pmTicketRemainingAtCreationMs ?? 0)
      - (confirmedMonotonicAt - this.current.timings.pmTicketCreatedMonotonicAt));
    this.current.timings.executableRoiAtPaperConfirmationPct = this.current.pmTicket?.executableRoiPct ?? null;
    const result = this.simulationAdapter.execute(clone(this.current.pmTicket), outcome);
    return this.simulatePmResult(canaryId, result);
  }

  simulatePmResult(canaryId, { status, filledShares = 0, averagePrice = null, orderId = null } = {}) {
    if (!this.current || this.current.canaryId !== canaryId) return this.reject('CANARY_NOT_FOUND');
    if (this.current.orderIntent) return this.reject('DUPLICATE_PM_SUBMISSION_BLOCKED');
    if (this.current.state !== 'PM_REVALIDATED') return this.reject('INVALID_STATE');
    const now = this.now();
    const fillMonotonicAt = this.monotonicNow();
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
    result.paperSimulationOnly = true;
    this.current.timings.paperPmFillAt = result.resultAt;
    this.current.timings.paperPmFillMonotonicAt = fillMonotonicAt;
    this.current.timings.operatorConfirmationToPaperFillMs = fillMonotonicAt - this.current.timings.paperHedgeConfirmedMonotonicAt;
    this.current.timings.pmTicketRemainingAtPaperFillMs = Math.max(0,
      (this.current.timings.pmTicketRemainingAtPaperConfirmationMs ?? 0)
      - this.current.timings.operatorConfirmationToPaperFillMs);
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
      this.emit('CANARY_COMPLETE', { ...this.current.evidence, ...result, state: 'SETTLEMENT_PENDING', syntheticBookmakerAcceptance: true, paperSimulationOnly: true, timings: this.current.timings });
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
