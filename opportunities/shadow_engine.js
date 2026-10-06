import { createHash } from 'node:crypto';
import { matchEvents } from '../matching/event_matcher.js';
import { matchMarkets } from '../matching/market_matcher.js';
import { normalizeTeamName } from '../normalization/teams.js';
import { normalizeMarketType } from '../normalization/markets.js';
import { resolveBookmakerLink } from '../bookmaker/link_resolver.js';
import { calculateArbitrage } from '../arbitrage/calculator.js';
import { calculateExecutableOutcomeMetrics } from '../arbitrage/calculator.js';
import { calculateVwap } from '../arbitrage/vwap.js';
import { verifyAcceptedBookmakerSnapshot, verifyPaperSnapshot } from './paper_verifier.js';

export const SHADOW_CHECKPOINTS = [250, 500, 1000, 2000, 3000, 5000];
const clone = (value) => structuredClone(value);
const n = (value) => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const age = (stamp, now) => n(stamp) > 0 && stamp <= now ? now - stamp : null;
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 20);
const keyOf = (q) => JSON.stringify([q.sourceName ?? 'api-sport', q.bookmakerSlug, String(q.providerEventId), String(q.marketId), normalizeTeamName(q.homeTeam), normalizeTeamName(q.awayTeam), q.startsAt]);
const role = (q) => q.providerOutcomeKey ?? q.outcomeId;
const marketOf = (b) => String(b.marketId ?? b.conditionId ?? b.id?.split(':')[0] ?? '');
const evidenceOf = (q) => ({ sourceKey: role(q), team: q.orientationVerified === true ? q.outcome : null, verified: q.orientationVerified === true, evidence: q.orientationEvidence ?? 'NONE', observationId: q.orientationObservationId ?? null, verificationTimestamp: q.orientationVerifiedAt ?? null });
const fresh = (q, now, limit) => age(q.sourceTimestamp, now) !== null && age(q.sourceTimestamp, now) <= limit;
const windowIdentity = (identity = {}) => ({
  preparationId: String(identity.preparationId ?? ''),
  bookmakerSlug: String(identity.bookmakerSlug ?? '').toLowerCase(),
  providerEventId: String(identity.providerEventId ?? ''),
  marketId: String(identity.marketId ?? ''),
  homeTeam: String(identity.homeTeam ?? ''),
  awayTeam: String(identity.awayTeam ?? ''),
  normalizedHomeTeam: String(identity.normalizedTeams?.home ?? identity.normalizedHomeTeam ?? ''),
  normalizedAwayTeam: String(identity.normalizedTeams?.away ?? identity.normalizedAwayTeam ?? ''),
  phase: String(identity.phase ?? ''),
  startsAt: String(identity.startsAt ?? ''),
  polymarketEventId: String(identity.polymarketEventId ?? ''),
  polymarketMarketId: String(identity.polymarketMarketId ?? ''),
  orientationObservationIds: [...new Set((Array.isArray(identity.orientationObservationIds)
    ? identity.orientationObservationIds
    : (identity.orientations ?? []).map((row) => row?.observationId))
    .map((value) => String(value ?? ''))
    .filter(Boolean))]
    .sort()
});
const sameWindowIdentity = (left, right) => JSON.stringify(windowIdentity(left)) === JSON.stringify(windowIdentity(right));

/** PAPER-only in-memory observer. It has no trader, HTTP client or DB handle. */
export class ShadowEngine {
  constructor({ getSettings, getQuotes, getMarkets, getBook, calculateDrafts, linkSnapshot = s => ({ bookmakerQuoteEventId: s.bookmakerQuoteEventId, polymarketBookEventId: s.polymarketBookEventId, bookmakerQuoteLinkage: s.bookmakerQuoteLinkage, polymarketBookLinkage: s.polymarketBookLinkage }), emit = () => null, now = Date.now, maxPrepared = 512, maxTraces = 256, sourceConnected = () => true } = {}) {
    Object.assign(this, { getSettings, getQuotes, getMarkets, getBook, calculateDrafts, linkSnapshot, emit, now, maxPrepared, maxTraces, sourceConnected });
    this.prepared = new Map(); this.byToken = new Map(); this.active = new Map(); this.completed = []; this.settling = []; this.timings = [];
    this.counts = { positiveEntries: 0, thresholdEntries: 0, shadowExecutions: 0, bookmakerDeltas: 0, polymarketDeltas: 0, checkpoints: 0, evidenceFailures: 0, capacityRejected: 0, duplicatePmRevalidationsSkipped: 0 };
    this.lastPositive = new Set(); this.sequence = 0;
    this.verifyTimings = [];
  }

  safe() { const s = this.getSettings(); return s.paperMode === true && s.liveTradingEnabled === false && s.autoExecution === false; }
  record(type, payload) { try { const event = this.emit(type, clone(payload)); if (event === false) this.counts.evidenceFailures++; return event; } catch { this.counts.evidenceFailures++; return null; } }

  prepare(quotes = this.getQuotes(), markets = this.getMarkets(), { replace = true } = {}) {
    if (!this.safe()) return;
    const groups = new Map();
    for (const q of quotes) {
      if (!q.providerEventId || !q.marketId || !['w1', 'w2'].includes(role(q)) || normalizeMarketType(q.market) !== 'MATCH_WINNER') continue;
      const key = keyOf(q); const pair = groups.get(key) ?? new Map();
      const prev = pair.get(role(q));
      if (!prev || Number(q.receivedTimestamp) >= Number(prev.receivedTimestamp)) pair.set(role(q), q);
      groups.set(key, pair);
    }
    const seen = new Set();
    for (const [key, pair] of groups) {
      if (!pair.has('w1') || !pair.has('w2')) continue;
      const q = pair.get('w1');
      const matched = markets.filter((b) => b.tokenId && matchEvents(q, b) && matchMarkets(q.market, b.market));
      const identities = new Set(matched.map((b) => `${b.eventId}|${marketOf(b)}`));
      // Exactly one binary same-market pair, with explicit participant labels.
      const home = matched.filter((b) => normalizeTeamName(b.outcome) === normalizeTeamName(q.homeTeam));
      const away = matched.filter((b) => normalizeTeamName(b.outcome) === normalizeTeamName(q.awayTeam));
      if (identities.size !== 1 || matched.length !== 2 || home.length !== 1 || away.length !== 1 || home[0].tokenId === away[0].tokenId) continue;
      seen.add(key);
      const orientations = ['w1', 'w2'].map((k) => evidenceOf(pair.get(k)));
      const verified = orientations.every((o) => o.verified && o.evidence !== 'NONE')
        && new Set(orientations.map((o) => normalizeTeamName(o.team))).size === 2
        && orientations.every((o) => [normalizeTeamName(q.homeTeam), normalizeTeamName(q.awayTeam)].includes(normalizeTeamName(o.team)));
      const tokens = { home: home[0].tokenId, away: away[0].tokenId };
      const opposite = verified ? Object.fromEntries(orientations.map((o) => [o.sourceKey, normalizeTeamName(o.team) === normalizeTeamName(q.homeTeam) ? tokens.away : tokens.home])) : null;
      const identity = {
        preparationId: `PREP-${digest(key)}`, provider: q.sourceName ?? 'api-sport', bookmaker: q.bookmakerName, bookmakerSlug: q.bookmakerSlug,
        providerEventId: String(q.providerEventId), marketId: q.marketId, market: 'MATCH_WINNER', phase: String(q.phase).toUpperCase(), discipline: q.discipline,
        homeTeam: q.homeTeam, awayTeam: q.awayTeam, normalizedTeams: { home: normalizeTeamName(q.homeTeam), away: normalizeTeamName(q.awayTeam) }, startsAt: q.startsAt,
        polymarketEventId: home[0].eventId, polymarketMarketId: marketOf(home[0]), outcomes: [{ team: q.homeTeam, tokenId: tokens.home }, { team: q.awayTeam, tokenId: tokens.away }],
        orientationVerified: verified, orientations, oppositeTokens: opposite,
        bookmakerLink: resolveBookmakerLink({ bookmakerSlug: q.bookmakerSlug, providerEventId: q.providerEventId, sourceUrl: q.sourceUrl ?? q.eventUrl ?? q.url }),
        state: verified ? 'PREPARED' : 'MATCHED_UNPREPARED'
      };
      const previous = this.prepared.get(key);
      if (!previous && this.prepared.size >= this.maxPrepared) { this.counts.capacityRejected++; continue; }
      if (!previous || JSON.stringify(previous.identity) !== JSON.stringify(identity)) this.record('EVENT_PREPARED', { ...identity, historicalIdentityOnly: true, preparedAt: this.now() });
      const windowAcknowledgement = previous?.windowAcknowledgement
        && sameWindowIdentity(identity, previous.windowAcknowledgement.identity)
        ? previous.windowAcknowledgement
        : null;
      this.prepared.set(key, { identity, quotes: [...pair.values()], markets: matched, lastDrafts: previous?.lastDrafts,
        bookmakerWindowPrepared: Boolean(windowAcknowledgement), windowAcknowledgement });
    }
    if (replace) for (const [key, row] of this.prepared) if (!seen.has(key)) {
      this.prepared.delete(key);
      for (const k of ['w1', 'w2']) this.lastPositive.delete(`${row.identity.preparationId}:${k}`);
    }
    this.byToken.clear();
    for (const [key, row] of this.prepared) for (const b of row.markets) { const keys = this.byToken.get(String(b.tokenId)) ?? new Set(); keys.add(key); this.byToken.set(String(b.tokenId), keys); }
  }

  sourceChanged({ source, quotes = [], tokenIds = [], deltaReceivedAt = this.now() } = {}) {
    if (!this.safe()) return;
    if (source === 'bookmaker' || source === 'merged') this.counts.bookmakerDeltas++;
    if (source === 'polymarket' || source === 'merged') this.counts.polymarketDeltas++;
    const keys = new Set();
    if (source === 'bookmaker' || source === 'merged') {
      const eventIds = new Set(quotes.map((q) => String(q.providerEventId)));
      const current = this.getQuotes().filter((q) => eventIds.has(String(q.providerEventId)));
      this.prepare(current, this.getMarkets(), { replace: false });
      for (const q of current) if (this.prepared.has(keyOf(q))) keys.add(keyOf(q));
      // An inactive/removed board can carry no winner quotes. Check existing
      // active traces too; missing quote is evidence, not a retained old price.
      if (!quotes.length) for (const t of this.active.values()) keys.add(t.preparedKey);
    }
    if (source === 'polymarket' || source === 'merged') for (const token of tokenIds) for (const key of this.byToken.get(String(token)) ?? []) keys.add(key);
    this.evaluate(keys, { deltaReceivedAt, source });
  }

  evaluate(keys, { deltaReceivedAt = null, source = 'checkpoint' } = {}) {
    if (!this.safe() || !keys.size) return;
    const now = this.now(); const settings = this.getSettings();
    const available = this.getQuotes(); const groups = new Map();
    for (const q of available) { const key = keyOf(q); if (!keys.has(key)) continue; const list = groups.get(key) ?? []; list.push(q); groups.set(key, list); }
    for (const key of keys) {
      const row = this.prepared.get(key); if (!row) continue;
      const qs = groups.get(key) ?? [];
      const books = row.markets.flatMap((market) => { const book = this.getBook(market.tokenId); return book ? [{ ...market, ...book, id: market.id, tokenId: market.tokenId, sourceTimestamp: book.sourceTimestamp ?? book.timestamp }] : []; });
      const drafts = this.calculateDrafts(qs, books, now);
      for (const sourceKey of ['w1', 'w2']) {
        const q = qs.find((quote) => role(quote) === sourceKey);
        const draft = drafts.find((d) => d.bookmakerOutcomeKey === sourceKey && (!row.identity.orientationVerified || d.polymarket?.tokenId === row.identity.oppositeTokens[sourceKey]));
        const candidateKey = `${row.identity.preparationId}:${sourceKey}`;
        const admitted = draft && n(draft.rawArbRoiPct) !== null && draft.rawArbRoiPct >= settings.minOpportunityEdge * 100;
        const stamps = draft?.sourceTimestamps;
        const ages = { bookmaker: age(stamps?.bookmaker, now), polymarket: age(stamps?.polymarket, now) };
        const freshBoth = ages.bookmaker !== null && ages.polymarket !== null && Math.max(ages.bookmaker, ages.polymarket) <= settings.maxQuoteAgeMs;
        if (draft?.rawArbRoiPct > 0 && !this.lastPositive.has(candidateKey)) { this.counts.positiveEntries++; this.lastPositive.add(candidateKey); }
        if (!(draft?.rawArbRoiPct > 0)) this.lastPositive.delete(candidateKey);
        const executable = Boolean(admitted && freshBoth && row.identity.orientationVerified && q?.orientationVerified === true && draft?.status === 'EXECUTABLE' && this.sourceConnected());
        const valid = Boolean(admitted && freshBoth && !['INVALID', 'STALE', 'SUSPICIOUS'].includes(draft.calculationState));
        let trace = this.active.get(candidateKey);
        row.lastDrafts ??= new Map();
        row.lastDrafts.set(sourceKey, { rawArbRoiPct: draft?.rawArbRoiPct ?? null, status: draft?.status ?? null });
        // Do not clone full books/participant identities for cold or invalid
        // decisions. Immutable snapshots are needed only for actual traces.
        if (!trace && !valid) continue;
        const snapshot = draft ? { ...clone(draft), candidateId: candidateKey, preparedIdentity: clone(row.identity), ages, decisionAt: now, historicalOnly: true } : null;
        if (trace?.exit && valid && source !== 'checkpoint') {
          if (this.settling.length >= this.maxTraces) { this.counts.capacityRejected++; continue; }
          this.settling.push(trace); this.active.delete(candidateKey); trace = null;
        }
        if (!trace && valid) {
          if (this.active.size + this.settling.length >= this.maxTraces) { this.counts.capacityRejected++; continue; }
          trace = { traceId: `TRACE-${digest(candidateKey)}-${++this.sequence}`, candidateId: candidateKey, preparedKey: key, enteredAt: now, entry: snapshot, last: snapshot, checkpoints: [], shadow: null, exit: null, lastExecutableAt: executable ? now : null };
          this.active.set(candidateKey, trace); this.counts.thresholdEntries++;
          const entryEvent = this.record('OPPORTUNITY_ENTERED', { traceId: trace.traceId, tEnter: now, snapshot });
          if (entryEvent?.payload?.snapshot) {
            snapshot.bookmakerQuoteEventId = entryEvent.payload.snapshot.bookmakerQuoteEventId;
            snapshot.polymarketBookEventId = entryEvent.payload.snapshot.polymarketBookEventId;
            snapshot.bookmakerQuoteLinkage = entryEvent.payload.snapshot.bookmakerQuoteLinkage;
            snapshot.polymarketBookLinkage = entryEvent.payload.snapshot.polymarketBookLinkage;
          }
        }
        if (trace) {
          if (executable && !trace.shadow) {
            Object.assign(snapshot, this.linkSnapshot(snapshot));
            trace.shadow = { shadowId: `SHADOW-${trace.traceId}`, planAt: now, snapshot, paperOnly: true, realOrders: 0 };
            this.counts.shadowExecutions++; this.record('SHADOW_EXECUTION', trace.shadow);
            this.inlineVerify(trace);
            trace.checkpoints = [];
          }
          if (trace.readyPlan && trace.planState === 'READY_TO_ACT') this.validatePlan(trace);
          // Once a READY revision has been issued, survival is measured from
          // that newest immutable plan, never from the original PM book.
          const survivalPlan = trace.readyPlan?.snapshot ?? trace.shadow?.snapshot;
          const exactPlan = trace.shadow ? this.planSurvival(survivalPlan, snapshot, q, executable) : null;
          const survived = trace.shadow ? exactPlan.survived : executable;
          if (survived) trace.lastExecutableAt = now;
          let reason = this.exitReason(trace.last, snapshot, q, row, now, valid, executable);
          if (trace.shadow && !survived) {
            reason = this.exitReason(trace.last, snapshot, q, row, now, false, false);
            if (!reason || reason === 'OTHER' || reason === 'SIZING_INVALIDATED') reason = exactPlan.reason;
          }
          if (reason && !trace.exit) {
            trace.exit = { at: now, lifetimeMs: now - trace.enteredAt, firstExitReason: reason, before: trace.last, after: snapshot, lastExecutableAt: trace.lastExecutableAt };
            this.record('OPPORTUNITY_EXITED', { traceId: trace.traceId, ...trace.exit });
          }
          for (const offset of SHADOW_CHECKPOINTS) {
            const checkpointBase = trace.shadow?.planAt ?? trace.enteredAt;
            if (now < checkpointBase + offset || trace.checkpoints.some((c) => c.offsetMs === offset)) continue;
            const checkpoint = { offsetMs: offset, observedAt: now, observationDelayMs: now - checkpointBase - offset, survived: survived && !trace.exit, firstExitReason: trace.exit?.firstExitReason ?? null, rawArbRoiPct: draft?.rawArbRoiPct ?? null, previewRoiPct: exactPlan?.previewRoiPct ?? draft?.previewRoiPct ?? null, guaranteedProfitRub: exactPlan?.guaranteedProfitRub ?? draft?.guaranteedProfitRub ?? null };
            trace.checkpoints.push(checkpoint); this.counts.checkpoints++;
            this.record('SHADOW_CHECKPOINT', { traceId: trace.traceId, shadowId: trace.shadow?.shadowId ?? null, ...checkpoint });
          }
          if (snapshot) trace.last = snapshot;
          if (trace.exit && trace.checkpoints.length === SHADOW_CHECKPOINTS.length) { this.complete(trace); this.active.delete(candidateKey); }
        }
      }
    }
    if (deltaReceivedAt && keys.size) {
      const decisionAt = this.now(); this.timings.push({ source, deltaReceivedAt, decisionAt, deltaToDecisionMs: Math.max(0, decisionAt - deltaReceivedAt), affectedPreparedEvents: keys.size });
      if (this.timings.length > 1000) this.timings.shift();
    }
  }

  planSurvival(plan, current, quote, executable) {
    if (!current || !quote || !executable) return { survived: false, reason: 'OTHER' };
    const settings = this.getSettings();
    const order = calculateVwap(current.polymarket.asks, plan.polymarketShares);
    if (!order.fillable) return { survived: false, reason: 'PM_LIQUIDITY_CHANGED' };
    const pmCostRub = order.costUsdc * settings.usdcRubRate;
    const metrics = calculateExecutableOutcomeMetrics({ bookmakerStakeRub: plan.bookmakerStakeRub, polymarketCostRub: pmCostRub,
      feesRub: pmCostRub * settings.polymarketFeeRate, bookmakerPayoutRub: plan.bookmakerStakeRub * quote.odds, polymarketPayoutRub: plan.polymarketShares * settings.usdcRubRate });
    const survives = metrics && metrics.totalCapitalRequired <= plan.workingCapitalRub + 1e-7
      && plan.bookmakerStakeRub <= quote.maxStakeRub
      && metrics.executableGuaranteedProfit >= settings.minPotentialProfitRub
      && metrics.executableGuaranteedRoiPct >= settings.minExecutableEdge * 100
      && metrics.executableGuaranteedRoiPct <= settings.maxExecutableEdge * 100;
    return { survived: Boolean(survives), reason: order.vwap !== plan.vwap ? 'VWAP_CHANGED' : 'SIZING_INVALIDATED', previewRoiPct: metrics?.executableGuaranteedRoiPct, guaranteedProfitRub: metrics?.executableGuaranteedProfit };
  }

  exitReason(before, after, q, row, now, valid, executable) {
    if (!this.sourceConnected()) return 'SOURCE_DISCONNECTED';
    if (!q || q.isBettingActive === false) return 'BOOKMAKER_MARKET_SUSPENDED';
    if (!fresh(q, now, this.getSettings().maxQuoteAgeMs)) return 'BOOKMAKER_STALE';
    if (!after || after.ages.polymarket === null || after.ages.polymarket > this.getSettings().maxQuoteAgeMs) return 'POLYMARKET_STALE';
    if (valid && (!before?.preparedIdentity?.orientationVerified || executable)) return null;
    if (before?.bookmaker?.odds !== after.bookmaker?.odds) return 'BOOKMAKER_ODDS_MOVED';
    if (before?.bestAsk !== after.bestAsk) return 'POLYMARKET_PRICE_MOVED';
    if (before?.vwap !== after.vwap) return 'VWAP_CHANGED';
    if (after.calculationState === 'THEORETICAL' && before?.availableLiquidityUsdc !== after.availableLiquidityUsdc) return 'PM_LIQUIDITY_CHANGED';
    if (after.rawArbRoiPct < this.getSettings().minOpportunityEdge * 100) return 'EDGE_BELOW_THRESHOLD';
    if (!after.sizingPreviewAvailable) return 'SIZING_INVALIDATED';
    return 'OTHER';
  }

  complete(trace) { if (trace.exit) this.invalidatePlan(trace, 'EDGE_GONE', trace.exit.firstExitReason); this.completed.push(clone(trace)); if (this.completed.length > this.maxTraces) this.completed.shift(); }

  tick() {
    this.invalidatePlans();
    this.evaluate(new Set([...this.active.values()].map((t) => t.preparedKey)));
    const now = this.now();
    for (const [key, t] of this.active) {
      if (this.prepared.has(t.preparedKey)) continue;
      if (!t.exit) {
        t.exit = { at: now, lifetimeMs: now - t.enteredAt, firstExitReason: 'OTHER', detail: 'EXACT_EVENT_MARKET_IDENTITY_NO_LONGER_AVAILABLE', before: t.last, after: null };
        this.record('OPPORTUNITY_EXITED', { traceId: t.traceId, ...t.exit });
      }
      this.settling.push(t); this.active.delete(key);
    }
    for (const t of this.settling) {
      const base = t.shadow?.planAt ?? t.enteredAt;
      for (const offset of SHADOW_CHECKPOINTS) {
        if (now < base + offset || t.checkpoints.some((c) => c.offsetMs === offset)) continue;
        const checkpoint = { offsetMs: offset, observedAt: now, observationDelayMs: now - base - offset, survived: false, firstExitReason: t.exit.firstExitReason };
        t.checkpoints.push(checkpoint); this.counts.checkpoints++;
        this.record('SHADOW_CHECKPOINT', { traceId: t.traceId, shadowId: t.shadow?.shadowId ?? null, ...checkpoint });
      }
    }
    const done = this.settling.filter((t) => t.checkpoints.length === SHADOW_CHECKPOINTS.length);
    done.forEach((t) => this.complete(t)); this.settling = this.settling.filter((t) => !done.includes(t));
  }

  capitalScales(snapshot) {
    const s = this.getSettings();
    return [2000, 5000, 10000, 20000].map((bankRub) => {
      const c = calculateArbitrage({ ...s, bankRub, odds: snapshot.bookmaker.odds, asks: snapshot.polymarket.asks,
        bookmakerMaxStakeRub: snapshot.bookmakerMaxStakeRub, bookmakerStakeStepRub: snapshot.bookmakerStakeStepRub,
        now: snapshot.decisionAt, bookmakerTimestamp: snapshot.sourceTimestamps.bookmaker, polymarketTimestamp: snapshot.sourceTimestamps.polymarket,
        receivedTimestamp: Math.max(...Object.values(snapshot.receivedTimestamps)), processedTimestamp: snapshot.decisionAt });
      return { capitalRub: bankRub, bookmakerStakeRub: c.bookmakerStakeRub, polymarketCostRub: c.polymarketCostRub, polymarketCostUsd: c.polymarketCostUsd, vwap: c.vwap, guaranteedProfitRub: c.guaranteedProfitRub, previewRoiPct: c.previewRoiPct, capacityBlocker: c.state !== 'EXECUTABLE' ? c.reason : c.effectiveBankRub < bankRub ? 'CONFIGURED_CAPITAL_LIMIT' : 'BOOKMAKER_LIMIT_UNKNOWN', bookmakerLimit: 'UNKNOWN' };
    });
  }

  acknowledgeWindow(preparationId, { prepared = true, operatorConfirmed = false, expectedIdentity = null } = {}) {
    if (!this.safe()) return { ok: false, error: 'PAPER_MODE_REQUIRED' };
    const row = [...this.prepared.values()].find((r) => r.identity.preparationId === preparationId);
    if (!row) return { ok: false, error: 'EXACT_PREPARATION_NOT_FOUND' };
    if (prepared !== true) {
      row.bookmakerWindowPrepared = false;
      row.windowAcknowledgement = null;
      this.record('OPERATOR_ACTION', { preparationId, action: 'WINDOW_ACKNOWLEDGEMENT_CLEARED', bookmakerWindowPrepared: false, at: this.now(), scope: 'EXACT_PREPARATION_IDENTITY', operatorAcknowledgementOnly: true });
      return { ok: true, prepared: false, acknowledgement: null };
    }
    if (row.identity.orientationVerified !== true) return { ok: false, error: 'ORIENTATION_VERIFICATION_REQUIRED' };
    if (operatorConfirmed !== true) return { ok: false, error: 'EXPLICIT_WINDOW_CONFIRMATION_REQUIRED' };
    if (!expectedIdentity || !sameWindowIdentity(row.identity, expectedIdentity)) return { ok: false, error: 'EVENT_IDENTITY_CHANGED' };
    const acknowledgedAt = this.now();
    const identity = windowIdentity(row.identity);
    const acknowledgement = {
      id: `WINDOW-${digest(`${JSON.stringify(identity)}|${acknowledgedAt}`)}`,
      acknowledgedAt,
      identity,
      scope: 'EXACT_PREPARATION_IDENTITY'
    };
    row.bookmakerWindowPrepared = true;
    row.windowAcknowledgement = acknowledgement;
    this.record('OPERATOR_ACTION', { preparationId, action: 'WINDOW_ACKNOWLEDGED', bookmakerWindowPrepared: true,
      acknowledgementId: acknowledgement.id, acknowledgedAt, identity, scope: acknowledgement.scope, operatorAcknowledgementOnly: true });
    return { ok: true, prepared: true, acknowledgement: clone(acknowledgement) };
  }

  preparationReport() {
    const now = this.now(), limit = this.getSettings().maxQuoteAgeMs;
    const quoteGroups = new Map();
    for (const q of this.getQuotes()) { const key = keyOf(q); const qs = quoteGroups.get(key) ?? []; qs.push(q); quoteGroups.set(key, qs); }
    const events = [...this.prepared.values()].map(({ identity, markets, lastDrafts, bookmakerWindowPrepared, windowAcknowledgement }) => {
      const qs = quoteGroups.get(keyOfFromIdentity(identity)) ?? [];
      const providerOutcomes = ['w1', 'w2'].map((key) => {
        const q = qs.find((q) => role(q) === key);
        return { sourceKey: key, odds: q?.odds ?? null, sourceTimestamp: q?.sourceTimestamp ?? null,
          receivedTimestamp: q?.receivedTimestamp ?? null, sourceAgeMs: age(q?.sourceTimestamp, now), quoteEventId: q?.quoteEventId ?? null };
      });
      const bookmakerFresh = qs.length === 2 && qs.every((q) => fresh(q, now, limit));
      const outcomes = markets.map((b) => {
        const book = this.getBook(b.tokenId); const sourceTimestamp = book?.sourceTimestamp ?? book?.timestamp;
        return { team: b.outcome, tokenId: b.tokenId, sourceTimestamp: sourceTimestamp ?? null,
          sourceAgeMs: age(sourceTimestamp, now), fresh: Boolean(book && fresh({ sourceTimestamp }, now, limit)) };
      });
      const polymarketFresh = outcomes.length === 2 && outcomes.every((b) => b.fresh);
      const proximity = Math.max(...['w1', 'w2'].map((key) => lastDrafts?.get(key)?.rawArbRoiPct ?? -Infinity));
      return { ...identity, outcomes, providerOutcomes, bookmakerWindowPrepared: bookmakerWindowPrepared === true,
        bookmakerWindowAcknowledgement: windowAcknowledgement ? clone(windowAcknowledgement) : null,
        bookmakerFresh, polymarketFresh, currentRawEdgeProximityPct: Number.isFinite(proximity) ? proximity : null,
        state: !identity.orientationVerified ? 'MATCHED_UNPREPARED' : !bookmakerFresh || !polymarketFresh ? 'STALE' : 'HOT' };
    });
    const producing = new Set(events.filter((e) => e.bookmakerFresh).map((e) => e.bookmakerSlug));
    events.sort((a, b) => (b.phase === 'LIVE') - (a.phase === 'LIVE')
      || Number(b.bookmakerFresh && b.polymarketFresh) - Number(a.bookmakerFresh && a.polymarketFresh)
      || Number(producing.has(b.bookmakerSlug)) - Number(producing.has(a.bookmakerSlug))
      || (b.currentRawEdgeProximityPct ?? -Infinity) - (a.currentRawEdgeProximityPct ?? -Infinity));
    const coverage = (rows) => { const live = rows.filter((e) => e.phase === 'LIVE'); const prepared = live.filter((e) => e.orientationVerified);
      return { matchedLiveEvents: live.length, preparedLiveEvents: prepared.length, preparedCoveragePct: live.length ? prepared.length * 100 / live.length : null }; };
    return { events, ...coverage(events), byBookmaker: Object.fromEntries(['melbet', 'pari', 'marathon', 'betboom'].map((slug) => [slug, coverage(events.filter((e) => e.bookmakerSlug === slug))])),
      prominent: events.filter((e) => e.phase === 'LIVE' || e.bookmakerFresh).slice(0, 8), historicalIdentityOnly: true };
  }

  prepareTrade(shadowId, { capitalRub = null } = {}) {
    const startedAt = this.now();
    const reject = (state, detail = null) => ({ state, detail, paperOnly: true, submitsOrders: false });
    if (!this.safe()) return reject('PAPER_REQUIRED');
    const trace = [...this.active.values()].find((t) => t.shadow?.shadowId === shadowId);
    if (!trace || trace.exit) return reject('EDGE_GONE', trace?.exit?.firstExitReason);
    this.validatePlan(trace);
    if (trace.planState === 'PLAN_INVALIDATED') return reject('PLAN_INVALIDATED', trace.planInvalidation.reason);
    if (capitalRub === null && trace.readyPlan && trace.planState === 'READY_TO_ACT') return clone(trace.readyPlan);
    // Rebuild exact orientation/market identity from CURRENT quotes, never from
    // the historical shadow entry. Every calculation below is local/cache-only.
    this.prepare();
    const row = this.prepared.get(trace.preparedKey);
    const verification = this.verifySnapshot(trace.shadow.snapshot, row);
    if (!verification.pass) return reject(['BOOKMAKER_CHANGED', 'PM_CHANGED', 'VWAP_CHANGED'].includes(verification.reason) ? 'PRICE_MOVED' : verification.reason, verification.detail);
    const q = row.quotes.find((q) => role(q) === trace.shadow.snapshot.bookmakerOutcomeKey);
    const tokenId = row.identity.oppositeTokens[role(q)];
    const book = this.getBook(tokenId);
    const p = verification.snapshot;
    let sizing = p;
    if (capitalRub !== null) {
      if (![100, 250, 500].includes(capitalRub)) return reject('OTHER', 'INVALID_CANARY_CAP');
      sizing = calculateArbitrage({ ...this.getSettings(), bankRub: capitalRub, odds: q.odds, asks: book.asks,
        bookmakerMaxStakeRub: q.maxStakeRub, bookmakerStakeStepRub: q.stakeStepRub, now: startedAt,
        bookmakerTimestamp: q.sourceTimestamp, polymarketTimestamp: book.sourceTimestamp ?? book.timestamp,
        receivedTimestamp: Math.max(q.receivedTimestamp, book.receivedTimestamp), processedTimestamp: startedAt });
      if (sizing.state !== 'EXECUTABLE') return reject('OTHER', `CANARY_${sizing.state}: ${sizing.reason}`);
    }
    const preparedAt = this.now();
    const expiresAt = Math.min(preparedAt + 2000, Math.min(q.sourceTimestamp, book.sourceTimestamp ?? book.timestamp) + this.getSettings().maxQuoteAgeMs);
    if (expiresAt <= preparedAt) return reject('OTHER', 'EXPIRED_DURING_PREPARATION');
    const plan = { state: 'READY_TO_ACT', paperOnly: true, submitsOrders: false, shadowId, candidateId: trace.candidateId,
      preparedAt, expiresAt, systemPreparationLatencyMs: preparedAt - startedAt, capitalRub: sizing.workingCapitalRub,
      tokenId, outcome: p.polymarket.outcome, shares: sizing.polymarketShares, bestAsk: sizing.bestAsk, vwap: sizing.vwap,
      maxPrice: sizing.maxConsumedPrice, maxCostUsd: sizing.polymarketCostUsd, costRub: sizing.polymarketCostRub, feesRub: sizing.feesRub,
      bookmakerStakeRub: sizing.bookmakerStakeRub, bookmakerOdds: q.odds, bookmakerOutcome: q.outcome,
      profitIfBookmakerWinsRub: sizing.profitIfBookmakerWinsRub, profitIfPolymarketWinsRub: sizing.profitIfPolymarketWinsRub,
      guaranteedProfitRub: sizing.guaranteedProfitRub, previewRoiPct: sizing.previewRoiPct, rawArbRoiPct: p.rawArbRoiPct,
      fx: this.getSettings().usdcRubRate, rounding: { bookmakerStakeStepRub: q.stakeStepRub }, availableLiquidityUsdc: p.availableLiquidityUsdc,
      sourceTimestamps: p.sourceTimestamps, orientationEvidenceId: q.orientationObservationId ?? null,
      ordering: 'UNPROVEN_DO_NOT_ACT', abortConditions: ['TTL_EXPIRED', 'PRICE_MOVED', 'SOURCE_STALE', 'ORIENTATION_CHANGED', 'INSUFFICIENT_LIQUIDITY'],
      snapshot: { ...clone(p), candidateId: trace.candidateId, preparedIdentity: clone(row.identity) } };
    const evidence = this.record('SHADOW_ORDER_PREPARED', plan);
    if (evidence === false || this.counts.evidenceFailures > 0) return reject('OTHER', 'CRITICAL_EVIDENCE_UNAVAILABLE');
    if (evidence?.payload?.snapshot) plan.snapshot = clone(evidence.payload.snapshot);
    plan.evidenceId = evidence?.eventId ?? null;
    return clone(plan);
  }

  prepareOrder(shadowId) {
    const plan = this.prepareTrade(shadowId);
    if (plan.state === 'PAPER_REQUIRED') return plan;
    if (plan.state !== 'READY_TO_ACT') return { state: 'STALE_REPRICE_REQUIRED', reason: plan.detail ?? plan.state };
    return { ...plan, state: 'READY_TO_SUBMIT' }; // Legacy label only; never submits and never renews TTL.
  }

  report() {
    this.invalidatePlans();
    const now = this.now(), limit = this.getSettings().maxQuoteAgeMs;
    const quoteGroups = new Map();
    for (const q of this.getQuotes()) { const key = keyOf(q); const qs = quoteGroups.get(key) ?? []; qs.push(q); quoteGroups.set(key, qs); }
    const events = [...this.prepared.values()].map(({ identity, markets }) => {
      const qs = quoteGroups.get(keyOfFromIdentity(identity)) ?? [];
      const bookmakerFresh = qs.length === 2 && qs.every((q) => fresh(q, now, limit));
      const polymarketFresh = markets.every((b) => { const book = this.getBook(b.tokenId); return book && fresh({ sourceTimestamp: book.sourceTimestamp ?? book.timestamp }, now, limit); });
      const shadow = [...this.active.values()].some((t) => t.entry.preparedIdentity.preparationId === identity.preparationId && t.shadow && !t.exit);
      return { ...identity, bookmakerFresh, polymarketFresh, state: !identity.orientationVerified ? 'MATCHED_UNPREPARED' : !bookmakerFresh || !polymarketFresh ? 'STALE' : shadow ? 'SHADOW_EXECUTABLE' : 'HOT' };
    });
    return { safety: { paperOnly: true, realOrders: 0 }, events, counts: { ...this.counts }, traces: clone([...this.completed, ...this.settling, ...this.active.values()]), timings: clone(this.timings), inlineVerifyTimings: clone(this.verifyTimings), bounded: { maxPrepared: this.maxPrepared, maxActiveAndSettling: this.maxTraces, maxCompleted: this.maxTraces, maxTimingSamples: 1000 }, evidenceFailures: this.counts.evidenceFailures };
  }

  verifySnapshot(snapshot, row = this.prepared.get(keyOfFromIdentity(snapshot.preparedIdentity))) {
    try { return verifyPaperSnapshot({ expected: snapshot, row, quotes: this.getQuotes().filter(q => keyOf(q) === keyOfFromIdentity(snapshot.preparedIdentity)),
      getBook: this.getBook, calculateDrafts: this.calculateDrafts, linkSnapshot: this.linkSnapshot,
      settings: this.getSettings(), now: this.now(), connected: this.sourceConnected() }); }
    catch { return { pass: false, state: 'OTHER', reason: 'OTHER', detail: 'CURRENT_VERIFICATION_UNAVAILABLE', paperOnly: true }; }
  }

  verifyAcceptedBookmakerSnapshot(snapshot, row = this.prepared.get(keyOfFromIdentity(snapshot.preparedIdentity))) {
    try { return verifyAcceptedBookmakerSnapshot({ expected: snapshot, row, quotes: this.getQuotes().filter(q => keyOf(q) === keyOfFromIdentity(snapshot.preparedIdentity)),
      getBook: this.getBook, linkSnapshot: this.linkSnapshot, settings: this.getSettings(),
      now: this.now(), connected: this.sourceConnected() }); }
    catch { return { pass: false, state: 'OTHER', reason: 'OTHER', detail: 'CURRENT_PM_REVALIDATION_UNAVAILABLE', paperOnly: true }; }
  }

  bookmakerWindowEvidence(snapshot, row = this.prepared.get(keyOfFromIdentity(snapshot.preparedIdentity))) {
    if (!row || row.identity.preparationId !== snapshot?.preparedIdentity?.preparationId) return { pass: false, reason: 'BOOKMAKER_WINDOW_IDENTITY_CHANGED' };
    if (row.bookmakerWindowPrepared !== true || !row.windowAcknowledgement?.id
      || !sameWindowIdentity(row.identity, row.windowAcknowledgement.identity)) return { pass: false, reason: 'BOOKMAKER_WINDOW_NOT_PREPARED' };
    return { pass: true, acknowledgementId: row.windowAcknowledgement.id };
  }

  verifyById(id) {
    const trace = [...this.active.values()].find(t => t.shadow?.shadowId === id || t.candidateId === id || t.shadow?.snapshot.matchKey === id);
    if (!trace?.shadow || trace.exit) return { pass: false, state: 'EDGE_GONE', reason: 'EDGE_GONE' };
    this.prepare();
    return this.verifySnapshot(trace.shadow.snapshot);
  }

  inlineVerify(trace) {
    const T_SHADOW = trace.shadow.planAt, T_INLINE_VERIFY_START = this.now();
    const result = this.verifySnapshot(trace.shadow.snapshot);
    const T_INLINE_VERIFY_END = this.now();
    trace.inlineVerification = { ...result, T_SHADOW, T_INLINE_VERIFY_START, T_INLINE_VERIFY_END, shadowToVerifyMs: T_INLINE_VERIFY_END - T_SHADOW };
    this.record('INLINE_VERIFY_RESULT', { shadowId: trace.shadow.shadowId, ...trace.inlineVerification });
    if (result.pass && this.counts.evidenceFailures === 0) {
      const p = result.snapshot, createdAt = this.now();
      const expiresAt = Math.min(createdAt + 2000, Math.min(...Object.values(p.sourceTimestamps)) + this.getSettings().maxQuoteAgeMs);
      if (expiresAt > createdAt) {
        const rootPlanId = `PLAN-${trace.shadow.shadowId}`;
        const plan = { planId: rootPlanId, rootPlanId, originalPlanId: rootPlanId, revision: 1, revisionCount: 1,
          originalReadyAt: createdAt, state: 'READY_TO_ACT', paperOnly: true, submitsOrders: false,
          candidateId: trace.candidateId, shadowId: trace.shadow.shadowId, providerEventId: p.providerEventId, bookmaker: p.bookmaker.name,
          teams: { home: p.homeTeam, away: p.awayTeam }, market: p.preparedIdentity.marketId, orientationEvidenceId: p.bookmaker.orientationObservationId,
          createdAt, preparedAt: createdAt, expiresAt, ttlMs: expiresAt - createdAt, capitalRub: p.workingCapitalRub,
          bookmakerOutcome: p.bookmaker.outcome, bookmakerOdds: p.bookmaker.odds, bookmakerStakeRub: p.bookmakerStakeRub,
          bookmakerQuoteVersion: p.bookmakerQuoteEventId, bookmakerQuoteAgeMs: p.ages.bookmaker,
          polymarketEventId: p.polymarketEventId, polymarketMarketId: p.polymarketMarketId, tokenId: p.polymarket.tokenId, outcome: p.polymarket.outcome,
          bestAsk: p.bestAsk, vwap: p.vwap, shares: p.polymarketShares, maxCostUsd: p.polymarketCostUsd, costRub: p.polymarketCostRub,
          polymarketBookVersion: p.polymarketBookEventId, polymarketBookAgeMs: p.ages.polymarket,
          feesRub: p.feesRub, previewRoiPct: p.previewRoiPct, rawArbRoiPct: p.rawArbRoiPct, guaranteedProfitRub: p.guaranteedProfitRub,
          maxPrice: p.maxConsumedPrice, fx: this.getSettings().usdcRubRate, availableLiquidityUsdc: p.availableLiquidityUsdc,
          rounding: { bookmakerStakeStepRub: p.bookmakerStakeStepRub }, ordering: 'UNPROVEN_DO_NOT_ACT',
          profitIfBookmakerWinsRub: p.profitIfBookmakerWinsRub, profitIfPolymarketWinsRub: p.profitIfPolymarketWinsRub,
          snapshot: clone(p), T_SHADOW, T_INLINE_VERIFY_START, T_INLINE_VERIFY_END, T_READY_TO_ACT: createdAt,
          shadowToVerifyMs: T_INLINE_VERIFY_END - T_SHADOW, shadowToReadyMs: createdAt - T_SHADOW };
        trace.readyPlan = deepFreeze(plan); trace.planState = 'READY_TO_ACT';
        this.record('VERIFIED_SHADOW', { shadowId: trace.shadow.shadowId, snapshot: p, T_INLINE_VERIFY_END });
        this.record('READY_TO_ACT', plan);
        if (this.counts.evidenceFailures > 0) this.invalidatePlan(trace, 'OTHER', 'CRITICAL_EVIDENCE_UNAVAILABLE');
      }
    }
    this.verifyTimings.push({ T_SHADOW, T_INLINE_VERIFY_START, T_INLINE_VERIFY_END,
      T_READY_TO_ACT: trace.readyPlan?.createdAt ?? null, shadowToVerifyMs: T_INLINE_VERIFY_END - T_SHADOW,
      shadowToReadyMs: trace.readyPlan ? trace.readyPlan.createdAt - T_SHADOW : null, pass: result.pass });
    if (this.verifyTimings.length > 1000) this.verifyTimings.shift();
  }

  invalidatePlan(trace, reason, detail = null) {
    if (trace.planState !== 'READY_TO_ACT') return;
    const rootPlanId = trace.readyPlan.rootPlanId ?? trace.readyPlan.originalPlanId ?? `PLAN-${trace.shadow.shadowId}`;
    trace.planState = 'PLAN_INVALIDATED'; trace.planInvalidation = {
      planId: trace.readyPlan.planId, rootPlanId, originalPlanId: rootPlanId,
      shadowId: trace.shadow.shadowId, at: this.now(), reason, detail
    };
    this.record('PLAN_INVALIDATED', trace.planInvalidation);
  }

  validatePlan(trace) {
    if (trace.planState !== 'READY_TO_ACT') return;
    if (this.now() >= trace.readyPlan.expiresAt) return this.invalidatePlan(trace, 'TTL_EXPIRED');
    const result = this.verifySnapshot(trace.readyPlan.snapshot);
    if (!result.pass) this.invalidatePlan(trace, result.reason, result.detail);
    else if (result.pmVersionChanged) {
      const attachedVersion = trace.readyPlan.polymarketBookVersion;
      const currentVersion = result.snapshot?.polymarketBookEventId;
      if (attachedVersion != null && currentVersion != null && String(attachedVersion) === String(currentVersion))
        this.counts.duplicatePmRevalidationsSkipped++;
      else this.reissueReadyPlan(trace, result);
    }
  }

  reissueReadyPlan(trace, result) {
    const oldPlan = trace.readyPlan;
    const snapshot = result.snapshot;
    const now = this.now();
    const revision = Number(oldPlan.revisionCount ?? oldPlan.revision ?? 1) + 1;
    const rootPlanId = oldPlan.rootPlanId ?? oldPlan.originalPlanId ?? `PLAN-${trace.shadow.shadowId}`;
    const sourceStamps = Object.values(snapshot.sourceTimestamps ?? {}).map(Number).filter(Number.isFinite);
    const expiresAt = Math.min(now + 2000, (sourceStamps.length ? Math.min(...sourceStamps) : now) + this.getSettings().maxQuoteAgeMs);
    if (!(expiresAt > now)) return this.invalidatePlan(trace, 'STALE_PM');
    const next = {
      ...oldPlan,
      planId: `${rootPlanId}-R${revision}`,
      rootPlanId,
      originalPlanId: rootPlanId,
      revision,
      revisionCount: revision,
      originalReadyAt: oldPlan.originalReadyAt ?? oldPlan.createdAt,
      revisedAt: now,
      revisedFromPlanId: oldPlan.planId,
      createdAt: now,
      preparedAt: now,
      T_READY_TO_ACT: now,
      expiresAt,
      ttlMs: expiresAt - now,
      bookmakerOutcome: snapshot.bookmaker?.outcome,
      bookmakerOdds: snapshot.bookmaker?.odds,
      bookmakerStakeRub: snapshot.bookmakerStakeRub,
      bookmakerQuoteVersion: snapshot.bookmakerQuoteEventId,
      bookmakerQuoteAgeMs: snapshot.ages?.bookmaker,
      polymarketEventId: snapshot.polymarketEventId,
      polymarketMarketId: snapshot.polymarketMarketId,
      tokenId: snapshot.polymarket?.tokenId,
      outcome: snapshot.polymarket?.outcome,
      bestAsk: snapshot.bestAsk,
      vwap: snapshot.vwap,
      shares: snapshot.polymarketShares,
      maxCostUsd: snapshot.polymarketCostUsd,
      costRub: snapshot.polymarketCostRub,
      polymarketBookVersion: snapshot.polymarketBookEventId,
      polymarketBookAgeMs: snapshot.ages?.polymarket,
      feesRub: snapshot.feesRub,
      previewRoiPct: snapshot.previewRoiPct,
      rawArbRoiPct: snapshot.rawArbRoiPct,
      guaranteedProfitRub: snapshot.guaranteedProfitRub,
      availableLiquidityUsdc: snapshot.availableLiquidityUsdc,
      profitIfBookmakerWinsRub: snapshot.profitIfBookmakerWinsRub,
      profitIfPolymarketWinsRub: snapshot.profitIfPolymarketWinsRub,
      sourceTimestamps: snapshot.sourceTimestamps,
      snapshot: clone(snapshot),
      shadowToReadyMs: oldPlan.shadowToReadyMs,
      revisionShadowToReadyMs: now - (oldPlan.T_SHADOW ?? now),
      revalidationLatencyMs: now - (oldPlan.revisedAt ?? oldPlan.createdAt)
    };
    trace.readyPlan = deepFreeze(next);
    trace.planState = 'READY_TO_ACT';
    const details = {
      planId: next.planId,
      rootPlanId,
      originalPlanId: rootPlanId,
      previousPlanId: oldPlan.planId,
      shadowId: trace.shadow.shadowId,
      originalReadyAt: next.originalReadyAt,
      revalidatedAt: now,
      revision,
      revalidationLatencyMs: next.revalidationLatencyMs,
      ...result.revalidation
    };
    const evidence = this.record('READY_REVALIDATED', details);
    this.record('READY_TO_ACT', next);
    if (evidence === false || this.counts.evidenceFailures > 0) this.invalidatePlan(trace, 'OTHER', 'CRITICAL_EVIDENCE_UNAVAILABLE');
  }

  invalidatePlans() {
    for (const trace of [...this.active.values(), ...this.settling]) {
      if (trace.planState !== 'READY_TO_ACT') continue;
      if (trace.exit) this.invalidatePlan(trace, 'EDGE_GONE', trace.exit.firstExitReason);
      else this.validatePlan(trace);
    }
  }
}

function deepFreeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; }

function keyOfFromIdentity(i) { return JSON.stringify([i.provider, i.bookmakerSlug, i.providerEventId, String(i.marketId), i.normalizedTeams.home, i.normalizedTeams.away, i.startsAt]); }
