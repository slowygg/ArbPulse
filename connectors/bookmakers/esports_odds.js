import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { RequestGate, retryAfterMs } from '../request_gate.js';

const API_BASE = 'https://api.esportsodds.gg/v1/cs2';
const asArray = (value) => Array.isArray(value) ? value : [];

async function defaultFetchJson(url, apiKey) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8_000)
  });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  const details = payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`;
  const error = new Error(`EsportsOdds request failed: ${details}`);
  error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'));
  throw error;
}

export function mapEsportsOddsEvent(match) {
  const providerEventId = match?.providerEventId ?? match?.id;
  const homeTeam = match?.team_a_name ?? match?.homeTeam;
  const awayTeam = match?.team_b_name ?? match?.awayTeam;
  const startsAt = match?.scheduled_at ?? match?.startsAt;
  if (!providerEventId || !homeTeam || !awayTeam || !Number.isFinite(Date.parse(startsAt))) return null;
  return {
    id: String(match.id).startsWith('esports-odds:') ? String(match.id) : `esports-odds:${providerEventId}`,
    providerEventId: String(providerEventId).replace(/^esports-odds:/, ''),
    sport: 'esports',
    league: match.tournament_name ?? match.league ?? 'CS2',
    homeTeam,
    awayTeam,
    startsAt: new Date(startsAt).toISOString(),
    status: match.status ?? 'scheduled',
    sourceName: 'EsportsOdds',
    referenceOnly: true
  };
}

export function mapEsportsOddsQuotes(match, payload, { observedAt = Date.now() } = {}) {
  const event = mapEsportsOddsEvent(match);
  if (!event) return [];
  return asArray(payload?.data ?? payload).filter((line) => line?.source === 'eo_market').flatMap((line) => {
    const odds = Number(line.price);
    if (!line.label || !Number.isFinite(odds) || odds <= 1) return [];
    const capturedAt = Date.parse(line.captured_at);
    return [{
      ...event,
      id: `${event.id}:eo-market:${line.outcome_key ?? line.label}`,
      market: 'match winner',
      outcome: line.label,
      outcomeId: String(line.outcome_key ?? ''),
      odds,
      maxStakeRub: 0,
      stakeStepRub: 1,
      bookmakerName: 'EO Market Consensus',
      bookmakerSlug: 'eo-market',
      sourceTimestamp: Number.isFinite(capturedAt) ? Math.min(capturedAt, observedAt) : observedAt,
      timestamp: observedAt,
      receivedTimestamp: observedAt,
      processedTimestamp: Date.now(),
      url: 'https://esportsodds.gg/',
      referenceOnly: true,
      sourcePriority: 80,
      explicitOutcomeLabels: true,
      bookCount: Number(line.book_count) || null
    }];
  });
}

export class EsportsOddsConnector extends BookmakerConnector {
  constructor({ apiKey, fetchJson = defaultFetchJson, cacheMs = 60_000, maxMatchedFixtures = 20 } = {}) {
    super('EO Market Consensus');
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    this.cacheMs = Math.max(10_000, Number(cacheMs) || 60_000);
    this.maxMatchedFixtures = Math.max(1, Number(maxMatchedFixtures) || 20);
    this.fixtures = [];
    this.loadedAt = 0;
    this.quoteCache = new Map();
    this.lastSuccessAt = 0;
    this.lastError = apiKey ? null : 'ESPORTS_ODDS_API_KEY is not configured.';
    this.requestGate = new RequestGate();
  }

  async refreshFixtures({ force = false } = {}) {
    if (!this.apiKey) return [];
    if (!force && this.loadedAt && Date.now() - this.loadedAt < this.cacheMs) return this.fixtures;
    try {
      const url = new URL(`${API_BASE}/matches`);
      url.searchParams.set('limit', '100');
      const payload = await this.requestGate.run(() => this.fetchJson(url.toString(), this.apiKey));
      const now = Date.now();
      this.fixtures = asArray(payload?.data ?? payload).map(mapEsportsOddsEvent).filter((event) => event && Date.parse(event.startsAt) > now - 60_000);
      this.loadedAt = now;
      this.lastSuccessAt = now;
      this.lastError = null;
    } catch (error) {
      this.lastError = String(error?.message ?? error).split(this.apiKey).join('[redacted]');
      if (force) throw new Error('Fresh EsportsOdds events unavailable.');
    }
    return this.fixtures;
  }

  async getEvents({ events } = {}) {
    if (events?.length === 0) return [];
    const fixtures = await this.refreshFixtures();
    return (events?.length ? fixtures.filter((fixture) => events.some((event) => matchEvents(fixture, event))) : fixtures)
      .map((event) => ({ ...event, bookmakers: ['EO Market Consensus'], oddsAvailable: { 'EO Market Consensus': true } }));
  }

  async getQuotes({ events, force = false } = {}) {
    if (events?.length === 0 || !this.apiKey) return [];
    const fixtures = await this.refreshFixtures({ force });
    const targets = (events?.length ? fixtures.filter((fixture) => events.some((event) => matchEvents(fixture, event))) : fixtures)
      .slice(0, this.maxMatchedFixtures);
    const quotes = [];
    for (const fixture of targets) {
      const cached = this.quoteCache.get(fixture.providerEventId);
      if (!force && cached && Date.now() - cached.fetchedAt < this.cacheMs) {
        quotes.push(...cached.quotes);
        continue;
      }
      try {
        const url = new URL(`${API_BASE}/odds`);
        url.searchParams.set('match', fixture.providerEventId);
        url.searchParams.set('source', 'eo_market');
        const payload = await this.requestGate.run(() => this.fetchJson(url.toString(), this.apiKey));
        const observedAt = Date.now();
        const mapped = mapEsportsOddsQuotes(fixture, payload, { observedAt });
        this.quoteCache.set(fixture.providerEventId, { fetchedAt: observedAt, quotes: mapped });
        quotes.push(...mapped);
        this.lastSuccessAt = observedAt;
        this.lastError = null;
      } catch (error) {
        this.lastError = String(error?.message ?? error).split(this.apiKey).join('[redacted]');
        if (force) throw new Error('Fresh EsportsOdds prices unavailable.');
        if (cached) quotes.push(...cached.quotes);
      }
    }
    return quotes;
  }

  async getLimit() { return { maxStakeRub: 0, stakeStepRub: 1 }; }

  getStatus() {
    return {
      source: 'esports-odds-rest',
      connected: Boolean(this.apiKey && this.lastSuccessAt && !this.requestGate.blocked),
      realtime: false,
      bookmaker: 'EO Market Consensus',
      bookmakers: [],
      referenceOnly: true,
      fixtureCount: this.fixtures.length,
      lastSuccessAt: this.lastSuccessAt || null,
      nextRetryAt: this.requestGate.retryAt || null,
      lastError: this.lastError
    };
  }
}
