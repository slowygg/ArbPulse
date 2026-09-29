import { join, resolve } from 'node:path';
import { EvidenceJournalWriter } from './writer.js';

const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const compact = (value) => JSON.stringify(value, (_, item) => typeof item === 'number' && !Number.isFinite(item) ? null : item);
const safeArray = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];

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

function opportunitySnapshot(candidate, now, depthLevels) {
  const bookmakerTimestamp = finite(candidate?.sourceTimestamps?.bookmaker ?? candidate?.bookmakerTimestamp);
  const polymarketTimestamp = finite(candidate?.sourceTimestamps?.polymarket ?? candidate?.polymarketTimestamp);
  const bookmakerAgeMs = finite(candidate?.bookmakerQuoteAgeMs) ?? sourceAge(bookmakerTimestamp, now);
  const polymarketAgeMs = finite(candidate?.polymarketBookAgeMs) ?? sourceAge(polymarketTimestamp, now);
  const freshBoth = bookmakerAgeMs !== null && polymarketAgeMs !== null && bookmakerAgeMs <= 15_000 && polymarketAgeMs <= 15_000;
  const asks = safeArray(candidate?.polymarket?.asks, depthLevels).map((ask) => ({ price: finite(ask?.price), size: finite(ask?.size) }));
  return {
    candidateId: candidateKey(candidate), eventId: candidate?.eventId ?? null, marketId: candidate?.marketId ?? null,
    sport: candidate?.sport ?? null, discipline: candidate?.discipline ?? null, phase: phaseOf(candidate),
    teams: { home: candidate?.homeTeam ?? null, away: candidate?.awayTeam ?? null },
    marketType: candidate?.marketType ?? null, status: candidate?.status ?? null, lifecycleStatus: candidate?.lifecycleStatus ?? null,
    blockReason: candidate?.blockReason ?? candidate?.reason ?? null,
    orientationVerified: candidate?.bookmaker?.orientationVerified === true || candidate?.orientationVerified === true,
    orientationEvidence: candidate?.bookmaker?.orientationEvidence ?? candidate?.orientationEvidence ?? 'NONE',
    bookmaker: {
      name: candidate?.bookmaker?.name ?? null, slug: candidate?.bookmaker?.slug ?? null,
      outcome: candidate?.bookmaker?.outcome ?? null, odds: finite(candidate?.bookmaker?.odds),
      sourceTimestamp: bookmakerTimestamp, observedAt: finite(candidate?.observedTimestamps?.bookmaker), ageMs: bookmakerAgeMs
    },
    polymarket: {
      tokenId: candidate?.polymarket?.tokenId ?? null, outcome: candidate?.polymarket?.outcome ?? null,
      sourceTimestamp: polymarketTimestamp, observedAt: finite(candidate?.observedTimestamps?.polymarket), ageMs: polymarketAgeMs,
      asks, depthLevelsCaptured: asks.length, depthCaptureLimit: depthLevels,
      depthAvailability: asks.length ? 'AVAILABLE' : 'UNAVAILABLE'
    },
    freshBoth, rawArbRoiPct: finite(candidate?.rawArbRoiPct), executableGuaranteedRoiPct: finite(candidate?.executableGuaranteedRoiPct),
    executableGuaranteedProfit: finite(candidate?.executableGuaranteedProfit), totalCapitalRequired: finite(candidate?.totalCapitalRequired),
    vwap: candidate?.polymarket?.vwap ?? candidate?.vwap ?? null,
    vwapAvailability: candidate?.polymarket?.vwap || candidate?.vwap ? 'AVAILABLE' : 'NOT_RECORDED'
  };
}

/**
 * Fail-isolated bridge used only by future PAPER runtime starts. It observes
 * already-produced in-memory values; it never fetches, scans, or sends.
 */
export class LiveEvidenceJournal {
  constructor({ enabled = false, sessionId, paperSoakSessionId = null, runtimePort = null, directory = resolve('data/evidence'), maxQueue = 2_000, depthLevels = 5, now = () => Date.now(), writer = null } = {}) {
    this.enabled = enabled === true;
    this.sessionId = sessionId ?? `runtime-${new Date(now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
    this.paperSoakSessionId = paperSoakSessionId || null;
    this.runtimePort = runtimePort ?? null;
    this.depthLevels = Math.max(1, Math.min(20, Number(depthLevels) || 5));
    this.now = now;
    this.writer = writer ?? new EvidenceJournalWriter({ file: join(directory, `${this.sessionId}.jsonl`), maxQueue });
    this.started = false;
    this.closed = false;
    this.lastByKey = new Map();
    this.candidates = new Map();
    this.failures = 0;
    this.lastFailure = null;
  }

  record(eventType, payload, { source = 'runtime', key = null, recordedAt = this.now() } = {}) {
    if (!this.enabled || this.closed) return false;
    try {
      const signature = compact(payload);
      if (key && this.lastByKey.get(key) === signature) return false;
      const written = this.writer.append({ eventType, sessionId: this.sessionId, recordedAt, source, payload });
      if (written && key) this.lastByKey.set(key, signature);
      return written;
    } catch (error) {
      this.failures += 1;
      this.lastFailure = String(error?.message ?? error).slice(0, 300);
      return false;
    }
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
    return this.record('RUNTIME_HEALTH', { health, baseline }, { key: `health:${compact({ health, baseline })}` });
  }

  observeQuoteVersions(quotes = [], context = {}) {
    let observed = 0;
    for (const quote of quotes) {
      const payload = {
        provider: 'api-sport', eventId: quote?.providerEventId ?? quote?.eventId ?? context.matchId ?? null,
        bookmaker: quote?.bookmakerName ?? quote?.bookmakerSlug ?? null, bookmakerSlug: quote?.bookmakerSlug ?? null,
        selection: quote?.outcome ?? quote?.outcomeId ?? null, market: quote?.market ?? 'Match Winner', odds: finite(quote?.odds),
        sourceTimestamp: finite(quote?.sourceTimestamp), receivedTimestamp: finite(quote?.receivedTimestamp ?? context.frameReceivedAt),
        frameReceivedAt: finite(context.frameReceivedAt), quoteCacheUpdatedAt: finite(context.quoteCacheUpdatedAt),
        isBettingActive: quote?.isBettingActive ?? null, phase: quote?.phase ?? 'UNKNOWN',
        orientationVerified: quote?.orientationVerified === true, sourceTimestampChanged: quote?.sourceTimestampChanged ?? null,
        oddsChanged: quote?.oddsChanged ?? null
      };
      const identity = `${payload.eventId}|${payload.bookmakerSlug}|${payload.selection}|${payload.market}`;
      if (this.record('BOOKMAKER_QUOTE_VERSION', payload, { source: 'api-sport-ws', key: `quote:${identity}` })) observed += 1;
    }
    return observed;
  }

  observeOpportunities(opportunities = [], { health = null, baseline = null, now = this.now() } = {}) {
    this.observeRuntimeHealth(health, { baseline });
    const visible = new Set();
    for (const candidate of opportunities) {
      const snapshot = opportunitySnapshot(candidate, now, this.depthLevels);
      const id = snapshot.candidateId;
      visible.add(id);
      const previous = this.candidates.get(id);
      const first = !previous;
      const changed = compact(previous?.snapshot) !== compact(snapshot);
      if (first) {
        this.record('EVENT_MATCH_CREATED', { candidateId: id, eventId: snapshot.eventId, teams: snapshot.teams, sport: snapshot.sport, discipline: snapshot.discipline, phase: snapshot.phase }, { source: 'opportunity-detector', key: `event:${id}` });
        this.record('MARKET_MATCH_CREATED', { candidateId: id, eventId: snapshot.eventId, marketId: snapshot.marketId, marketType: snapshot.marketType, phase: snapshot.phase }, { source: 'opportunity-detector', key: `market:${id}` });
        this.record('CANDIDATE_CREATED', snapshot, { source: 'opportunity-detector', key: `candidate:${id}:created` });
      } else if (changed) {
        this.record('EVENT_MATCH_UPDATED', { candidateId: id, eventId: snapshot.eventId, phase: snapshot.phase, teams: snapshot.teams }, { source: 'opportunity-detector', key: `event-updated:${id}` });
        this.record('MARKET_MATCH_UPDATED', { candidateId: id, marketId: snapshot.marketId, marketType: snapshot.marketType, phase: snapshot.phase }, { source: 'opportunity-detector', key: `market-updated:${id}` });
        this.record('CANDIDATE_UPDATED', snapshot, { source: 'opportunity-detector', key: `candidate:${id}:updated` });
      }
      if (first || previous.snapshot.freshBoth !== snapshot.freshBoth) this.record(snapshot.freshBoth ? 'FRESH_BOTH_ENTERED' : 'FRESH_BOTH_EXITED', { candidateId: id, phase: snapshot.phase, bookmakerAgeMs: snapshot.bookmaker.ageMs, polymarketAgeMs: snapshot.polymarket.ageMs }, { source: 'freshness' });
      const positive = snapshot.rawArbRoiPct !== null && snapshot.rawArbRoiPct > 0;
      const wasPositive = previous?.positive === true;
      if (positive && !wasPositive) this.record('RAW_ARB_ENTERED', snapshot, { source: 'arbitrage' });
      if (positive && wasPositive && changed) this.record('RAW_ARB_UPDATED', snapshot, { source: 'arbitrage', key: `raw:${id}` });
      if (!positive && wasPositive) this.record('RAW_ARB_EXITED', snapshot, { source: 'arbitrage' });
      if (snapshot.status === 'UNVERIFIED_MAPPING') this.record('CANDIDATE_BLOCKED', snapshot, { source: 'safety', key: `blocked:${id}` });
      if (first || previous.snapshot.orientationVerified !== snapshot.orientationVerified || previous.snapshot.orientationEvidence !== snapshot.orientationEvidence) this.record('ORIENTATION_EVIDENCE_CHANGED', { candidateId: id, orientationVerified: snapshot.orientationVerified, orientationEvidence: snapshot.orientationEvidence, phase: snapshot.phase }, { source: 'orientation', key: `orientation:${id}` });
      if ((first || changed) && (snapshot.freshBoth || positive)) this.record('POLYMARKET_BOOK_VERSION', { candidateId: id, eventId: snapshot.eventId, phase: snapshot.phase, ...snapshot.polymarket }, { source: 'polymarket-cache', key: `pm:${id}` });
      this.candidates.set(id, { snapshot, positive });
    }
    for (const [id, previous] of this.candidates) {
      if (visible.has(id) || previous.disappeared) continue;
      previous.disappeared = true;
      this.record('CANDIDATE_DISAPPEARED', { candidateId: id, phase: previous.snapshot.phase, lastKnownStatus: previous.snapshot.status }, { source: 'opportunity-detector' });
    }
  }

  observeTelegram(event, payload) {
    const type = event === 'attempt' ? 'TELEGRAM_ALERT_ATTEMPT' : event === 'sent' || event === 'delivery' ? 'TELEGRAM_ALERT_SENT' : 'TELEGRAM_ALERT_FAILED';
    return this.record(type, payload, { source: 'telegram', key: event === 'delivery' ? `telegram-delivery:${payload.signalId ?? payload.candidateId}` : null });
  }

  observeManual(eventType, payload) {
    return this.record(eventType, payload, { source: 'manual-calibration' });
  }

  observeError(area, error) {
    return this.record('RUNTIME_ERROR', { area, message: String(error?.message ?? error).slice(0, 300) }, { source: 'evidence-journal' });
  }

  async close(reason = 'shutdown') {
    if (this.closed) return;
    this.record('SESSION_STOPPED', { reason, metrics: this.getStatus() }, { key: 'session:stop' });
    this.closed = true;
    await this.writer.close();
  }

  getStatus() {
    return { enabled: this.enabled, active: this.started && !this.closed, sessionId: this.sessionId, paperSoakSessionId: this.paperSoakSessionId, runtimePort: this.runtimePort, depthLevels: this.depthLevels, failures: this.failures, lastFailure: this.lastFailure, ...this.writer.metrics() };
  }
}
