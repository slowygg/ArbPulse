import { createHash } from 'node:crypto';
import { matchEvents } from '../matching/event_matcher.js';
import { matchMarkets } from '../matching/market_matcher.js';
import { normalizeTeamName } from '../normalization/teams.js';
import { normalizeMarketType } from '../normalization/markets.js';
import { resolveBookmakerLink } from '../bookmaker/link_resolver.js';
import { calculateArbitrage } from '../arbitrage/calculator.js';
import { calculateExecutableOutcomeMetrics } from '../arbitrage/calculator.js';
import { calculateVwap } from '../arbitrage/vwap.js';

export const SHADOW_CHECKPOINTS = [250, 500, 1000, 2000, 3000, 5000];
const clone = (value) => structuredClone(value);
const n = (value) => value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;
const age = (stamp, now) => n(stamp) > 0 && stamp <= now ? now - stamp : null;
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 20);
const keyOf = (q) => JSON.stringify([q.sourceName ?? 'api-sport', q.bookmakerSlug, String(q.providerEventId), String(q.marketId ?? 'match-winner'), normalizeTeamName(q.homeTeam), normalizeTeamName(q.awayTeam), q.startsAt]);
const role = (q) => q.providerOutcomeKey ?? q.outcomeId;
const marketOf = (b) => String(b.marketId ?? b.conditionId ?? b.id?.split(':')[0] ?? '');
const evidenceOf = (q) => ({ sourceKey: role(q), team: q.orientationVerified === true ? q.outcome : null, verified: q.orientationVerified === true, evidence: q.orientationEvidence ?? 'NONE', observationId: q.orientationObservationId ?? null, verificationTimestamp: q.orientationVerifiedAt ?? null });
const fresh = (q, now, limit) => age(q.sourceTimestamp, now) !== null && age(q.sourceTimestamp, now) <= limit;

/** PAPER-only in-memory observer. It has no trader, HTTP client or DB handle. */
export class ShadowEngine {
  constructor({ getSettings, getQuotes, getMarkets, getBook, calculateDrafts, emit = () => null, now = Date.now, maxPrepared = 512, maxTraces = 256, sourceConnected = () => true } = {}) {
    Object.assign(this, { getSettings, getQuotes, getMarkets, getBook, calculateDrafts, emit, now, maxPrepared, maxTraces, sourceConnected });
    this.prepared = new Map(); this.byToken = new Map(); this.active = new Map(); this.completed = []; this.settling = []; this.timings = [];
    this.counts = { positiveEntries: 0, thresholdEntries: 0, shadowExecutions: 0, bookmakerDeltas: 0, polymarketDeltas: 0, checkpoints: 0, evidenceFailures: 0, capacityRejected: 0 };
    this.lastPositive = new Set(); this.sequence = 0;
  }

  safe() { const s = this.getSettings(); return s.paperMode === true && s.liveTradingEnabled === false && s.autoExecution === false; }
  record(type, payload) { try { const event = this.emit(type, clone(payload)); if (event === false) this.counts.evidenceFailures++; return event; } catch { this.counts.evidenceFailures++; return null; } }

  prepare(quotes = this.getQuotes(), markets = this.getMarkets(), { replace = true } = {}) {
    if (!this.safe()) return;
    const groups = new Map();
    for (const q of quotes) {
      if (!q.providerEventId || !['w1', 'w2'].includes(role(q)) || normalizeMarketType(q.market) !== 'MATCH_WINNER') continue;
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
        providerEventId: String(q.providerEventId), marketId: q.marketId ?? 'match-winner', market: 'MATCH_WINNER', phase: String(q.phase).toUpperCase(), discipline: q.discipline,
        homeTeam: q.homeTeam, awayTeam: q.awayTeam, normalizedTeams: { home: normalizeTeamName(q.homeTeam), away: normalizeTeamName(q.awayTeam) }, startsAt: q.startsAt,
        polymarketEventId: home[0].eventId, polymarketMarketId: marketOf(home[0]), outcomes: [{ team: q.homeTeam, tokenId: tokens.home }, { team: q.awayTeam, tokenId: tokens.away }],
        orientationVerified: verified, orientations, oppositeTokens: opposite,
        bookmakerLink: resolveBookmakerLink({ bookmakerSlug: q.bookmakerSlug, providerEventId: q.providerEventId, sourceUrl: q.sourceUrl ?? q.eventUrl ?? q.url }),
        state: verified ? 'PREPARED' : 'MATCHED_UNPREPARED'
      };
      const previous = this.prepared.get(key);
      if (!previous && this.prepared.size >= this.maxPrepared) { this.counts.capacityRejected++; continue; }
      if (!previous || JSON.stringify(previous.identity) !== JSON.stringify(identity)) this.record('EVENT_PREPARED', { ...identity, historicalIdentityOnly: true, preparedAt: this.now() });
      this.prepared.set(key, { identity, quotes: [...pair.values()], markets: matched, lastDrafts: previous?.lastDrafts, bookmakerWindowPrepared: previous?.bookmakerWindowPrepared === true });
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
            trace.shadow = { shadowId: `SHADOW-${trace.traceId}`, planAt: now, snapshot, paperOnly: true, realOrders: 0 };
            this.counts.shadowExecutions++; this.record('SHADOW_EXECUTION', trace.shadow);
            trace.checkpoints = [];
          }
          const exactPlan = trace.shadow ? this.planSurvival(trace.shadow.snapshot, snapshot, q, executable) : null;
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

  complete(trace) { this.completed.push(clone(trace)); if (this.completed.length > this.maxTraces) this.completed.shift(); }

  tick() {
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

  acknowledgeWindow(preparationId, prepared) {
    if (!this.safe()) return false;
    const row = [...this.prepared.values()].find((r) => r.identity.preparationId === preparationId);
    if (!row) return false;
    row.bookmakerWindowPrepared = prepared === true;
    this.record('OPERATOR_ACTION', { preparationId, action: 'WINDOW_ACKNOWLEDGED', bookmakerWindowPrepared: row.bookmakerWindowPrepared, at: this.now(), scope: 'EXACT_EVENT_MARKET_TEAMS', operatorAcknowledgementOnly: true });
    return true;
  }

  preparationReport() {
    const now = this.now(), limit = this.getSettings().maxQuoteAgeMs;
    const quoteGroups = new Map();
    for (const q of this.getQuotes()) { const key = keyOf(q); const qs = quoteGroups.get(key) ?? []; qs.push(q); quoteGroups.set(key, qs); }
    const events = [...this.prepared.values()].map(({ identity, markets, lastDrafts, bookmakerWindowPrepared }) => {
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
    // Rebuild exact orientation/market identity from CURRENT quotes, never from
    // the historical shadow entry. Every calculation below is local/cache-only.
    this.prepare();
    const row = this.prepared.get(trace.preparedKey);
    if (!row?.identity.orientationVerified) return reject('ORIENTATION_INVALID');
    const q = row.quotes.find((q) => role(q) === trace.shadow.snapshot.bookmakerOutcomeKey);
    if (!q?.orientationVerified || q.isBettingActive === false) return reject('ORIENTATION_INVALID');
    if (!fresh(q, startedAt, this.getSettings().maxQuoteAgeMs)) return reject('STALE_BOOKMAKER');
    const tokenId = row.identity.oppositeTokens[role(q)];
    const market = row.markets.find((b) => b.tokenId === tokenId);
    const book = this.getBook(tokenId);
    if (!book || !fresh({ sourceTimestamp: book.sourceTimestamp ?? book.timestamp }, startedAt, this.getSettings().maxQuoteAgeMs)) return reject('STALE_PM');
    if (!this.sourceConnected()) return reject('OTHER', 'SOURCE_DISCONNECTED');
    if (tokenId !== trace.shadow.snapshot.polymarket.tokenId) return reject('ORIENTATION_INVALID', 'OPPOSITE_OUTCOME_CHANGED');
    const books = [{ ...market, ...book, tokenId, id: market.id, sourceTimestamp: book.sourceTimestamp ?? book.timestamp }];
    const p = this.calculateDrafts([q], books, startedAt).find((d) => d.bookmakerOutcomeKey === role(q));
    if (!p) return reject('OTHER', 'NO_CURRENT_DRAFT');
    if (p.rawArbRoiPct < this.getSettings().minOpportunityEdge * 100) return reject('EDGE_GONE');
    if (p.bookmaker.odds !== trace.shadow.snapshot.bookmaker.odds || p.vwap !== trace.shadow.snapshot.vwap) return reject('PRICE_MOVED');
    if (p.status !== 'EXECUTABLE') return reject(p.sizingPreviewAvailable === false && /liquidity/i.test(p.reason ?? p.sizingPreviewUnavailableReason ?? '') ? 'INSUFFICIENT_LIQUIDITY' : 'OTHER', p.reason ?? p.status);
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
    if (!this.safe()) return { state: 'PAPER_REQUIRED' };
    const trace = [...this.active.values()].find((t) => t.shadow?.shadowId === shadowId);
    if (!trace || trace.exit) return { state: 'STALE_REPRICE_REQUIRED' };
    this.evaluate(new Set([trace.preparedKey]));
    const current = this.active.get(trace.candidateId);
    if (!current || current.exit || current.last.status !== 'EXECUTABLE' || !current.last.preparedIdentity.orientationVerified) return { state: 'STALE_REPRICE_REQUIRED' };
    const p = current.last;
    const plan = { state: 'READY_TO_SUBMIT', paperOnly: true, submitsOrders: false, preparedAt: this.now(), expiresAt: Math.min(p.sourceTimestamps.bookmaker, p.sourceTimestamps.polymarket) + this.getSettings().maxQuoteAgeMs,
      shadowId, tokenId: p.polymarket.tokenId, outcome: p.polymarket.outcome, shares: p.polymarketShares, vwap: p.vwap, maxPrice: p.maxConsumedPrice, maxCostUsd: p.polymarketCostUsd, costRub: p.polymarketCostRub, feesRub: p.feesRub, bookmakerStakeRub: p.bookmakerStakeRub, guaranteedProfitRub: p.guaranteedProfitRub, previewRoiPct: p.previewRoiPct, sourceTimestamps: p.sourceTimestamps };
    this.record('SHADOW_ORDER_PREPARED', plan); return plan;
  }

  report() {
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
    return { safety: { paperOnly: true, realOrders: 0 }, events, counts: { ...this.counts }, traces: clone([...this.completed, ...this.settling, ...this.active.values()]), timings: clone(this.timings), bounded: { maxPrepared: this.maxPrepared, maxActiveAndSettling: this.maxTraces, maxCompleted: this.maxTraces, maxTimingSamples: 1000 }, evidenceFailures: this.counts.evidenceFailures };
  }
}

function keyOfFromIdentity(i) { return JSON.stringify([i.provider, i.bookmakerSlug, i.providerEventId, String(i.marketId), i.normalizedTeams.home, i.normalizedTeams.away, i.startsAt]); }
