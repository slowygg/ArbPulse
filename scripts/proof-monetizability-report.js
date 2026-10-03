import { normalizeTeamName } from '../normalization/teams.js';
import { classifyProofRun } from './proof-runner-control.js';

const explicitShadowIdOf = (p) => p?.shadowId ?? p?.shadow?.shadowId ?? null;
const traceIdOf = (id) => typeof id === 'string' && id.startsWith('SHADOW-') ? id.slice(7) : null;

export function createProofAccumulator(startedAt, durationMsRequested) {
  return { startedAt, durationMsRequested, runtimePid: null, stopReason: null, cases: new Map(), planIdentities: new Map(), safetyViolations: [],
    maxCases: 4096, evidenceTruncated: false, samples: [], missed: { unpreparedOrientationPairs: new Set(), rejectionReasons: {} }, latestHealth: null,
    providerDiagnostics: { toleranceMs: 60_000, providers: {}, transitions: [], outages: [], degraded: false } };
}

function providerHealthState(service = {}) {
  const status = service.status ?? 'UNKNOWN';
  const dataStatus = service.dataStatus ?? null;
  const healthy = status === 'ONLINE' && service.connected !== false && dataStatus !== 'SOURCE_DOWN';
  return { status, dataStatus, healthy, reason: service.lastError ?? dataStatus ?? status,
    lastFreshAt: service.lastSuccessAt ?? service.lastOrderBookUpdateAt ?? service.lastWsUpdateAt ?? null };
}

/** Track provider transitions independently from the business funnel. */
export function updateProviderDiagnostics(acc, health = {}, at = Date.now(), toleranceMs = 60_000) {
  const diagnostics = acc.providerDiagnostics ??= { toleranceMs, providers: {}, transitions: [], outages: [], degraded: false };
  diagnostics.toleranceMs = toleranceMs;
  let expired = false;
  for (const [name, service] of Object.entries({ bookmaker: health.bookmaker, polymarket: health.polymarket })) {
    const current = providerHealthState(service ?? {});
    const state = diagnostics.providers[name] ?? { provider: name, status: 'UNKNOWN', lastFreshAt: null, outage: null };
    if (current.healthy) {
      const freshAt = Number.isFinite(Number(current.lastFreshAt)) && Number(current.lastFreshAt) > 0 ? Number(current.lastFreshAt) : at;
      state.lastFreshAt = freshAt;
      if (state.outage) {
        const outage = { ...state.outage, reconnectAt: at, outageDurationMs: Math.max(0, at - state.outage.offlineAt), recoverySucceeded: true };
        diagnostics.outages.push(outage);
        diagnostics.transitions.push({ provider: name, state: 'ONLINE', at, reconnectAt: at, outageDurationMs: outage.outageDurationMs });
        state.outage = null;
      }
      state.status = 'ONLINE'; state.dataStatus = current.dataStatus; state.lastReason = null;
    } else {
      diagnostics.degraded = true;
      if (!state.outage) {
        state.outage = { provider: name, offlineAt: at, lastFreshAt: state.lastFreshAt, reason: current.reason,
          status: current.status, dataStatus: current.dataStatus, recoverySucceeded: false };
        diagnostics.transitions.push({ provider: name, state: 'OFFLINE', at, offlineAt: at, lastFreshAt: state.lastFreshAt, reason: current.reason,
          status: current.status, dataStatus: current.dataStatus });
      } else {
        state.outage.lastObservedAt = at;
        state.outage.reason ??= current.reason;
      }
      state.status = current.status; state.dataStatus = current.dataStatus; state.lastReason = current.reason;
      if (at - state.outage.offlineAt >= toleranceMs) expired = true;
    }
    diagnostics.providers[name] = state;
  }
  diagnostics.degraded = Object.values(diagnostics.providers).some((state) => state.outage);
  return { degraded: diagnostics.degraded, expired, diagnostics };
}

function compactSnapshot(s) {
  if (!s) return null;
  return { candidateId: s.candidateId, providerEventId: s.providerEventId, phase: s.phase, discipline: s.discipline,
    homeTeam: s.homeTeam, awayTeam: s.awayTeam, bookmakerOutcomeKey: s.bookmakerOutcomeKey,
    preparedIdentity: s.preparedIdentity ? { preparationId: s.preparedIdentity.preparationId, orientationVerified: s.preparedIdentity.orientationVerified,
      normalizedTeams: s.preparedIdentity.normalizedTeams, marketId: s.preparedIdentity.marketId } : null,
    bookmaker: s.bookmaker ? { name: s.bookmaker.name, slug: s.bookmaker.slug, outcome: s.bookmaker.outcome, odds: s.bookmaker.odds,
      orientationVerified: s.bookmaker.orientationVerified, orientationEvidence: s.bookmaker.orientationEvidence,
      orientationObservationId: s.bookmaker.orientationObservationId, requiresIndependentOrientation: s.bookmaker.requiresIndependentOrientation } : null,
    polymarket: s.polymarket ? { eventId: s.polymarket.eventId, marketId: s.polymarket.marketId, tokenId: s.polymarket.tokenId,
      outcome: s.polymarket.outcome, asks: s.polymarket.asks } : null,
    bookmakerQuoteEventId: s.bookmakerQuoteEventId, polymarketBookEventId: s.polymarketBookEventId,
    bookmakerQuoteLinkage: s.bookmakerQuoteLinkage, polymarketBookLinkage: s.polymarketBookLinkage,
    ages: s.ages, sourceTimestamps: s.sourceTimestamps, receivedTimestamps: s.receivedTimestamps,
    rawArbRoiPct: s.rawArbRoiPct, previewRoiPct: s.previewRoiPct, guaranteedProfitRub: s.guaranteedProfitRub,
    bookmakerStakeRub: s.bookmakerStakeRub, bookmakerMaxStakeRub: s.bookmakerMaxStakeRub,
    bookmakerStakeStepRub: s.bookmakerStakeStepRub, polymarketShares: s.polymarketShares,
    polymarketCostRub: s.polymarketCostRub, polymarketCostUsd: s.polymarketCostUsd, feesRub: s.feesRub,
    availableLiquidityUsdc: s.availableLiquidityUsdc, bestAsk: s.bestAsk, vwap: s.vwap,
    sourceKey: s.sourceKey, decisionAt: s.decisionAt };
}

export function ingestProofEvent(acc, event) {
  const type = event?.eventType, p = event?.payload ?? {};
  if (!type) return;
  if (type === 'CANDIDATE_BLOCKED' && p.reasonCode) {
    const reason = p.reasonCode;
    acc.missed.rejectionReasons[reason] = (acc.missed.rejectionReasons[reason] ?? 0) + 1;
  }
  if (type === 'EVENT_PREPARED' && p.phase === 'LIVE' && !p.orientationVerified)
    acc.missed.unpreparedOrientationPairs.add([p.bookmakerSlug, p.providerEventId, p.marketId].join(':'));
  const explicitShadowId = explicitShadowIdOf(p);
  if (explicitShadowId) for (const planId of [p.planId, p.rootPlanId, p.originalPlanId, p.previousPlanId]) {
    if (typeof planId === 'string' && planId) acc.planIdentities.set(planId, explicitShadowId);
  }
  const shadowId = explicitShadowId
    ?? acc.planIdentities.get(p.planId)
    ?? acc.planIdentities.get(p.rootPlanId)
    ?? acc.planIdentities.get(p.originalPlanId)
    ?? null;
  const traceId = p.traceId ?? traceIdOf(shadowId);
  if (!shadowId && !traceId) return;
  const prior = traceId ? [...acc.cases].find(([, item]) => item.traceId === traceId) : null;
  const key = shadowId ?? prior?.[0] ?? ('TRACE-' + traceId);
  if (!acc.cases.has(key) && acc.cases.size >= acc.maxCases) { acc.evidenceTruncated = true; return; }
  const c = acc.cases.get(key) ?? { shadowId: shadowId ?? ('SHADOW-' + traceId), traceId, shadow: null, inline: null, ready: null, invalidation: null, exit: null, planCheckpoints: [], evidenceOrder: {} };
  if (type === 'SHADOW_EXECUTION') { c.shadow = { shadowId: p.shadowId, planAt: p.planAt, snapshot: compactSnapshot(p.snapshot) }; c.traceId ??= traceId; }
  if (type === 'INLINE_VERIFY_RESULT') c.inline = { pass: p.pass, T_INLINE_VERIFY_START: p.T_INLINE_VERIFY_START,
    T_INLINE_VERIFY_END: p.T_INLINE_VERIFY_END, shadowToVerifyMs: p.shadowToVerifyMs, reason: p.reason, detail: p.detail };
  if (type === 'READY_TO_ACT') c.ready = { ...p, snapshot: compactSnapshot(p.snapshot) };
  if (type === 'READY_REVALIDATED') (c.revalidations ??= []).push(p);
  if (type === 'PLAN_INVALIDATED' && !c.invalidation) c.invalidation = p;
  if (type === 'OPPORTUNITY_EXITED' && (!c.traceId || c.traceId === p.traceId)) {
    c.traceId = p.traceId; c.exit = { traceId: p.traceId, at: p.at, lifetimeMs: p.lifetimeMs, firstExitReason: p.firstExitReason };
  }
  if (type === 'SHADOW_CHECKPOINT') c.shadowCheckpoints ??= [], c.shadowCheckpoints.push(p);
  c.evidenceOrder[type] ??= event.seq ?? event.recordedAt ?? null;
  acc.cases.set(key, c);
}

export function registerPlanCheckpoint(acc, shadowId, sample) {
  const c = acc.cases.get(shadowId);
  if (c) c.planCheckpoints.push(sample);
}

export function simulateBankSizes(plan, runtimeSettings, calculateArbitrage) {
  const s = plan?.snapshot;
  if (!s?.bookmaker || !Array.isArray(s.polymarket?.asks) || !s.sourceTimestamps || !s.receivedTimestamps) return [];
  const now = Number(plan.T_READY_TO_ACT ?? plan.createdAt);
  const receivedAt = Math.max(...Object.values(s.receivedTimestamps).map(Number));
  const feeRate = Number(s.polymarketCostRub) > 0 ? Number(s.feesRub ?? 0) / Number(s.polymarketCostRub) : 0;
  return [100,250,500,1000].map(bankRub => {
    const result = calculateArbitrage({ ...runtimeSettings, bankRub, odds: s.bookmaker.odds, asks: s.polymarket.asks,
      bookmakerMaxStakeRub: s.bookmakerMaxStakeRub, bookmakerStakeStepRub: s.bookmakerStakeStepRub,
      usdcRubRate: plan.fx, polymarketFeeRate: feeRate, minPotentialProfitRub: 0, minExecutableEdge: 0,
      maxExecutableEdge: 100, minExecutableStakeRub: 0, now, bookmakerTimestamp: s.sourceTimestamps.bookmaker,
      polymarketTimestamp: s.sourceTimestamps.polymarket, receivedTimestamp: receivedAt, processedTimestamp: Math.max(now, receivedAt),
      maxQuoteAgeMs: runtimeSettings.maxQuoteAgeMs });
    return { capitalRub: bankRub, state: result.state, bookmakerStakeRub: result.bookmakerStakeRub ?? null,
      polymarketCostRub: result.polymarketCostRub ?? null, polymarketCostUsd: result.polymarketCostUsd ?? null,
      polymarketShares: result.polymarketShares ?? null, bookmakerPayoutRub: result.guaranteedReturnRub ?? null,
      polymarketPayoutRub: Number.isFinite(result.polymarketShares) && Number.isFinite(Number(plan.fx)) ? result.polymarketShares * Number(plan.fx) : null,
      guaranteedProfitRub: result.guaranteedProfitRub ?? null, roiPct: result.previewRoiPct ?? null,
      bookmakerLimit: 'UNKNOWN', pmDepthSufficient: result.state === 'EXECUTABLE' && Number.isFinite(result.polymarketShares),
      availableDepthUsdc: result.availableLiquidityUsdc ?? s.availableLiquidityUsdc ?? null };
  });
}

const normalizeExit = (reason, detail = null) => ({
  BOOKMAKER_CHANGED: 'BOOKMAKER_PRICE_CHANGED', PM_CHANGED: 'PM_PRICE_CHANGED',
  STALE_BOOKMAKER: 'BOOKMAKER_STALE', STALE_PM: 'PM_STALE', SIZING_INVALID: 'SIZING_CHANGED',
  EDGE_BELOW_THRESHOLD: 'EDGE_GONE', BOOKMAKER_ODDS_MOVED: 'BOOKMAKER_PRICE_CHANGED',
  POLYMARKET_PRICE_MOVED: 'PM_PRICE_CHANGED', PM_LIQUIDITY_CHANGED: 'LIQUIDITY_CHANGED',
  SIZING_INVALIDATED: 'SIZING_CHANGED'
}[reason] ?? (reason === 'OTHER' && ['SOURCE_DISCONNECTED','ORIENTATION_INVALID'].includes(detail) ? detail : null) ?? reason ?? 'OTHER');

function depthSufficient(snapshot) {
  const asks = snapshot?.polymarket?.asks, required = Number(snapshot?.polymarketShares);
  if (!Array.isArray(asks) || !Number.isFinite(required) || required <= 0) return false;
  let remaining = required;
  for (const level of [...asks].sort((a,b)=>Number(a.price)-Number(b.price))) {
    remaining -= Math.max(0, Number(level.shares) || 0);
    if (remaining <= 1e-8) return true;
  }
  return false;
}

function correctPlan(plan) {
  const s = plan?.snapshot;
  if (!s?.bookmakerQuoteEventId || !s?.polymarketBookEventId || s.bookmakerQuoteLinkage !== 'EXACT'
    || s.polymarketBookLinkage !== 'EXACT' || !s.preparedIdentity?.orientationVerified
    || !s.bookmaker?.orientationVerified || s.bookmaker.requiresIndependentOrientation === true
    || !s.bookmaker.orientationEvidence || s.bookmaker.orientationEvidence === 'NONE'
    || !Number.isFinite(s.ages?.bookmaker) || s.ages.bookmaker > 15_000
    || !Number.isFinite(s.ages?.polymarket) || s.ages.polymarket > 15_000 || !depthSufficient(s)) return false;
  const teams = [s.homeTeam, s.awayTeam].map(normalizeTeamName);
  const book = normalizeTeamName(s.bookmaker.outcome);
  const pm = normalizeTeamName(s.polymarket?.outcome);
  return Boolean(teams[0] && teams[1] && book && pm && teams.includes(book) && teams.includes(pm) && book !== pm);
}

export function finalizeProofReport(acc, endedAt, { minFreeBytes = null, diskBefore = null, diskAfter = null } = {}) {
  const cases = [...acc.cases.values()].filter(c => c.shadow);
  const opportunities = cases.map(c => {
    const ready = c.ready, plan = ready?.snapshot ? ready : null;
    const shadowAt = c.shadow?.planAt ?? c.shadow?.snapshot?.decisionAt ?? null;
    const readyAt = ready?.originalReadyAt ?? ready?.T_READY_TO_ACT ?? ready?.createdAt ?? ready?.preparedAt ?? null;
    const exitAt = c.invalidation?.at ?? c.exit?.at ?? null;
    const sameEpisode = Boolean(ready && shadowAt && readyAt >= shadowAt
      && (!c.exit || (c.evidenceOrder.READY_TO_ACT ?? Infinity) < (c.evidenceOrder.OPPORTUNITY_EXITED ?? Infinity)));
    const lifetimeMs = readyAt && exitAt ? Math.max(0, exitAt - readyAt) : null;
    const survived500 = c.planCheckpoints.some(x => x.elapsedMs >= 500 && x.stillValid === true);
    const validEvidence = correctPlan(plan);
    const snap = ready?.snapshot ?? c.shadow?.snapshot ?? {};
    return { shadowId: c.shadowId, traceId: c.traceId, candidateId: ready?.candidateId ?? c.shadow?.snapshot?.candidateId ?? null,
      independentKey: [snap.bookmaker?.slug ?? snap.bookmakerSlug, snap.providerEventId, snap.bookmakerOutcomeKey].join('|'),
      ready: Boolean(ready), sameEpisode, inlinePass: c.inline?.pass === true,
      orientationAndLinkageCorrect: validEvidence, shadowAt, inlineStart: c.inline?.T_INLINE_VERIFY_START ?? null,
      inlineEnd: c.inline?.T_INLINE_VERIFY_END ?? null, readyAt, exitAt, invalidationObserved: Boolean(c.invalidation || c.exit),
      shadowToVerifyMs: c.inline?.shadowToVerifyMs ?? null,
      shadowToReadyMs: ready && shadowAt ? readyAt - shadowAt : null, readyLifetimeMs: lifetimeMs,
      economicReadyLifetimeMs: lifetimeMs, readyRevisionCount: ready?.revisionCount ?? ready?.revision ?? 1,
      revalidationCount: c.revalidations?.length ?? 0, revalidations: c.revalidations ?? [],
      exitReason: normalizeExit(c.invalidation?.reason ?? c.exit?.firstExitReason, c.invalidation?.detail),
      planCheckpoints: c.planCheckpoints, captureableAssisted: Boolean(sameEpisode && validEvidence && survived500),
      bookmaker: snap.bookmaker?.name ?? ready?.bookmaker ?? null, bookmakerSlug: snap.bookmaker?.slug ?? null,
      providerEventId: snap.providerEventId ?? null, teams: { home: snap.homeTeam ?? null, away: snap.awayTeam ?? null },
      bookmakerSide: snap.bookmaker?.outcome ?? ready?.bookmakerOutcome ?? null, odds: snap.bookmaker?.odds ?? ready?.bookmakerOdds ?? null,
      bookmakerQuoteAgeMs: snap.ages?.bookmaker ?? ready?.bookmakerQuoteAgeMs ?? null,
      pmHedge: snap.polymarket?.outcome ?? ready?.outcome ?? null, tokenId: snap.polymarket?.tokenId ?? ready?.tokenId ?? null,
      ask: snap.bestAsk ?? ready?.bestAsk ?? null, vwap: snap.vwap ?? ready?.vwap ?? null,
      pmBookAgeMs: snap.ages?.polymarket ?? ready?.polymarketBookAgeMs ?? null,
      availableDepthUsdc: snap.availableLiquidityUsdc ?? ready?.availableLiquidityUsdc ?? null,
      rawRoiPct: snap.rawArbRoiPct ?? ready?.rawArbRoiPct ?? null, executableRoiPct: snap.previewRoiPct ?? ready?.previewRoiPct ?? null,
      guaranteedProfitRub: snap.guaranteedProfitRub ?? ready?.guaranteedProfitRub ?? null,
      bookmakerStakeRub: snap.bookmakerStakeRub ?? ready?.bookmakerStakeRub ?? null,
      polymarketCostRub: snap.polymarketCostRub ?? ready?.costRub ?? null, snapshot: ready?.snapshot ?? null };
  });
  const ready = opportunities.filter(x => x.ready), independent = new Set(ready.filter(x => x.sameEpisode).map(x => x.independentKey));
  const captureable = ready.filter(x => x.captureableAssisted).length, safetyOk = acc.safetyViolations.length === 0
    && acc.latestHealth?.safety?.paperMode === true && acc.latestHealth?.safety?.liveTradingEnabled === false
    && acc.latestHealth?.safety?.autoExecution === false && acc.latestHealth?.telegram?.deliveryEnabled === false
    && acc.latestHealth?.telegram?.telegramInbound?.polling === false && acc.latestHealth?.telegram?.hardDisabled === true;
  const trackingComplete = ready.every(x => x.invalidationObserved);
  const evidenceCriteriaPass = independent.size >= 3 && captureable >= 2 && safetyOk && !acc.evidenceTruncated && trackingComplete
    && ready.every(x => x.orientationAndLinkageCorrect);
  const runClassification = classifyProofRun(acc.stopReason, evidenceCriteriaPass);
  const pass = runClassification.result === 'PASS';
  const lives = ready.map(x => x.readyLifetimeMs).filter(Number.isFinite).sort((a,b)=>a-b);
  const percentile = (values, p) => values.length ? values[Math.ceil(p * values.length) - 1] : null;
  const latencyDistribution = values => ({ samples: values.length, values,
    p50: values.length >= 10 ? percentile([...values].sort((a,b)=>a-b), .5) : null,
    p90: values.length >= 10 ? percentile([...values].sort((a,b)=>a-b), .9) : null,
    aggregateStatus: values.length >= 10 ? 'REASONABLE_SAMPLE' : 'INDIVIDUAL_VALUES_ONLY' });
  const byBookmaker = {};
  for (const row of opportunities.filter(x => x.ready)) {
    const key = row.bookmaker ?? 'UNKNOWN';
    byBookmaker[key] ??= { ready: 0, captureableAssisted: 0 };
    byBookmaker[key].ready++;
    if (row.captureableAssisted) byBookmaker[key].captureableAssisted++;
  }
  return { title: 'ARBPULSE PROOF OF MONETIZABILITY', startedAt: acc.startedAt, endedAt, observationDurationMs: endedAt - acc.startedAt,
    durationMsRequested: acc.durationMsRequested, stopReason: acc.stopReason, runtimePid: acc.runtimePid,
    observation: { bookmakerLiveEventsObserved: acc.observedBookmakerLivePairs?.size ?? acc.observation?.bookmakerLiveEventsObserved ?? 0,
      polymarketMatchedLiveEvents: acc.observedPmLivePairs?.size ?? acc.observation?.polymarketMatchedLiveEvents ?? 0,
      preparedLiveCoverage: acc.observation?.preparedLiveCoverage ?? { matched: 0, prepared: 0, coveragePct: null } },
    funnel: { realShadows: opportunities.length, inlineVerifyAttempts: opportunities.filter(x=>x.inlineStart !== null).length,
      inlineVerifyPass: opportunities.filter(x=>x.inlinePass).length, readyToAct: ready.length, independentReadyCases: independent.size, captureableAssisted: captureable },
    speed: { shadowToReadyMs: latencyDistribution(ready.map(x=>x.shadowToReadyMs).filter(Number.isFinite)),
      shadowToVerifyMs: latencyDistribution(ready.map(x=>x.shadowToVerifyMs).filter(Number.isFinite)) },
    readyLifetime: { individualMs: ready.map(x=>x.readyLifetimeMs),
      shortestMs: lives[0] ?? null, p25Ms: lives.length ? percentile(lives, .25) : null,
      medianMs: lives.length ? percentile(lives, .5) : null, p50Ms: lives.length ? percentile(lives, .5) : null,
      p75Ms: lives.length ? percentile(lives, .75) : null, p90Ms: lives.length ? percentile(lives, .9) : null,
      longestMs: lives.at(-1) ?? null,
      thresholds: Object.fromEntries([100,250,500,1000,2000].map(n=>[n+'ms', ready.filter(x=>x.readyLifetimeMs >= n).length])) },
    opportunities, byBookmaker, trackingComplete, evidenceTruncated: acc.evidenceTruncated,
    invalidationBreakdown: ready.reduce((out,x)=>(out[x.exitReason]=(out[x.exitReason]??0)+1,out),{}),
    missedOpportunities: { skippedUnpreparedOrientation: acc.missed.unpreparedOrientationPairs.size, rejectionReasons: acc.missed.rejectionReasons },
    safety: { violations: acc.safetyViolations, paperMode: acc.latestHealth?.safety?.paperMode ?? null,
      liveTradingEnabled: acc.latestHealth?.safety?.liveTradingEnabled ?? null, autoExecution: acc.latestHealth?.safety?.autoExecution ?? null,
      telegramDelivery: acc.latestHealth?.telegram?.deliveryEnabled ?? null, telegramPolling: acc.latestHealth?.telegram?.telegramInbound?.polling ?? null,
      telegramHardDisabled: acc.latestHealth?.telegram?.hardDisabled ?? null, bookmakerBets: 0, polymarketOrders: 0, telegramActivity: acc.telegramActivity ?? 0 },
    providerDiagnostics: acc.providerDiagnostics ?? null,
    disk: { beforeBytes: diskBefore, afterBytes: diskAfter, minFreeBytes }, runCompletion: runClassification.status,
    businessGate: { pass, numericTargetsPass: evidenceCriteriaPass, result: runClassification.result, readyForAssistedCanaryDesign: pass,
      primaryBlocker: pass ? null : runClassification.status !== 'COMPLETE' ? runClassification.primaryBlocker : acc.evidenceTruncated ? 'EVIDENCE_CAPTURE_LIMIT' : safetyOk ? opportunities.length === 0 ? 'NO_READY_TO_ACT_CASES'
      : ready.some(x=>!x.orientationAndLinkageCorrect) ? 'ORIENTATION_OR_SOURCE_LINKAGE'
      : !trackingComplete ? 'READY_INVALIDATION_UNOBSERVED'
      : captureable < 2 ? ready.every(x=>x.planCheckpoints.length === 0) ? 'READY_LIFETIME_UNOBSERVED' : 'READY_LIFETIME_UNDER_500MS'
      : independent.size < 3 ? 'INSUFFICIENT_INDEPENDENT_CASES' : 'OTHER' : 'SAFETY_VIOLATION' } };
}
