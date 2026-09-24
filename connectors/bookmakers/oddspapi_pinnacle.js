import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { RequestGate, retryAfterMs } from '../request_gate.js';

const API_BASE = 'https://api.oddspapi.io/v4';
const ESPORTS = new Map([
  [16, { league: 'Dota 2', marketId: '161' }],
  [17, { league: 'CS2', marketId: '171' }],
  [18, { league: 'League of Legends', marketId: '181' }]
]);

const asArray = (value) => Array.isArray(value) ? value : [];
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const timestamp = (value, fallback) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

async function defaultFetchJson(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  const details = payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`;
  const error = new Error(`OddsPapi request failed: ${details}`);
  error.retryAfterMs = Math.max(retryAfterMs(response.headers.get('retry-after')), Number(payload?.error?.retryMs) || 0);
  throw error;
}

function mapFixture(fixture) {
  const sport = ESPORTS.get(Number(fixture.sportId));
  const fixtureId = fixture.fixtureId ?? fixture.id;
  if (!sport || !fixtureId) return null;
  return {
    id: String(fixtureId),
    sport: 'esports',
    league: fixture.tournamentName ?? sport.league,
    homeTeam: fixture.participant1Name ?? fixture.participant1ShortName ?? fixture.homeTeam ?? '',
    awayTeam: fixture.participant2Name ?? fixture.participant2ShortName ?? fixture.awayTeam ?? '',
    startsAt: fixture.startTime ?? fixture.startsAt,
    sportId: Number(fixture.sportId),
    marketId: String(fixture.marketId ?? sport.marketId),
    sourceName: 'OddsPapi',
    bookmakers: ['Pinnacle'],
    oddsAvailable: { Pinnacle: true }
  };
}

/** Maps the two-way esports Winner market into one neutral quote per team. */
export function mapPinnacleWinnerQuotes(fixture, payload, { maxStakeRub = 10_000, stakeStepRub = 10, observedAt = Date.now() } = {}) {
  const event = mapFixture(fixture);
  if (!event) return [];
  const board = payload?.bookmakerOdds?.pinnacle;
  const market = board?.markets?.[event.marketId];
  if (!board?.bookmakerIsActive || board?.suspended || !market?.marketActive || !market?.outcomes) return [];

  const outcomes = Object.entries(market.outcomes).sort(([left], [right]) => Number(left) - Number(right));
  const teamNames = [event.homeTeam, event.awayTeam];
  return outcomes.slice(0, 2).flatMap(([outcomeId, outcome], index) => {
    const player = outcome?.players?.['0'] ?? Object.values(outcome?.players ?? {})[0];
    const odds = numeric(player?.price);
    if (!player?.active || odds === null || odds <= 1 || !teamNames[index]) return [];
    return [{
      ...event,
      id: `${event.id}:${event.marketId}:${outcomeId}`,
      market: 'match winner',
      outcome: teamNames[index],
      outcomeId: String(outcomeId),
      odds,
      maxStakeRub,
      stakeStepRub,
      providerLimit: numeric(player.limit),
      bookmakerName: 'Pinnacle',
      bookmakerSlug: 'pinnacle',
      sourceTimestamp: timestamp(player.changedAt ?? player.bookmakerChangedAt, observedAt),
      timestamp: observedAt,
      receivedTimestamp: observedAt,
      processedTimestamp: Date.now(),
      url: board.fixturePath ?? 'https://www.pinnacle.com/',
      sourcePriority: 60,
      requiresIndependentOrientation: true,
      providerOutcomeRole: index === 0 ? 'home' : 'away'
    }];
  });
}

export class OddsPapiPinnacleConnector extends BookmakerConnector {
  constructor({
    apiKey,
    fetchJson = defaultFetchJson,
    sportIds = [...ESPORTS.keys()],
    fixtureCacheMs = 5 * 60_000,
    quoteCacheMs = 10_000,
    horizonDays = 9,
    maxMatchedFixtures = 12,
    maxStakeRub = 10_000,
    stakeStepRub = 10,
    requestGapMs = 2_100
  } = {}) {
    super('Pinnacle');
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    this.sportIds = sportIds.filter((id) => ESPORTS.has(Number(id))).map(Number);
    this.fixtureCacheMs = fixtureCacheMs;
    this.quoteCacheMs = quoteCacheMs;
    this.horizonDays = Math.min(Math.max(Number(horizonDays) || 9, 1), 9);
    this.maxMatchedFixtures = Math.max(1, Number(maxMatchedFixtures) || 12);
    this.maxStakeRub = maxStakeRub;
    this.stakeStepRub = stakeStepRub;
    this.fixtures = [];
    this.fixtureBatches = new Map();
    this.fixturesLoadedAt = 0;
    this.quoteCache = new Map();
    this.lastError = apiKey ? null : 'ODDSPAPI_API_KEY is not configured.';
    this.lastSuccessAt = 0;
    this.requestGate = new RequestGate({ minGapMs: requestGapMs });
    this.fixtureRequest = null;
  }

  buildUrl(path, params = {}) {
    const url = new URL(`/v4/${path}`, API_BASE);
    url.searchParams.set('apiKey', this.apiKey);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  async refreshFixtures({ force = false } = {}) {
    if (this.fixtureRequest) return this.fixtureRequest;
    this.fixtureRequest = this.loadFixtures({ force });
    try { return await this.fixtureRequest; }
    finally { this.fixtureRequest = null; }
  }

  async loadFixtures({ force = false } = {}) {
    if (!this.apiKey) return [];
    if (this.requestGate.blocked) return this.fixtures;
    const now = Date.now();
    if (!force && this.fixturesLoadedAt && now - this.fixturesLoadedAt < this.fixtureCacheMs) return this.fixtures;
    const from = new Date(now - 60 * 60_000).toISOString();
    const to = new Date(now + this.horizonDays * 24 * 60 * 60_000).toISOString();
    const errors = [];
    let successfulSports = 0;
    for (const sportId of this.sportIds) {
      try {
        const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl('fixtures', { sportId, from, to, statusId: 0, hasOdds: true, bookmakers: 'pinnacle' })));
        this.fixtureBatches.set(sportId, asArray(payload));
        successfulSports += 1;
      } catch (error) {
        errors.push(`${ESPORTS.get(sportId)?.league ?? sportId}: ${String(error.message).split(this.apiKey).join('[redacted]')}`);
        break;
      }
    }
    const merged = [...this.fixtureBatches.values()].flat();
    if (successfulSports || this.fixtureBatches.size) {
      this.fixtures = merged.map(mapFixture).filter(Boolean);
      this.fixturesLoadedAt = errors.length ? now - Math.max(0, this.fixtureCacheMs - 30_000) : now;
      if (successfulSports) this.lastSuccessAt = now;
      this.lastError = errors.length ? `Partial OddsPapi response: ${errors.join('; ')}` : null;
      return this.fixtures;
    }
    this.lastError = errors.join('; ') || 'OddsPapi returned no fixture data.';
    if (!this.fixtures.length) throw new Error(this.lastError);
    return this.fixtures;
  }

  async getEvents() {
    return (await this.refreshFixtures()).map((fixture) => ({ ...fixture }));
  }

  async getQuotes({ events, force = false, bookmakerName } = {}) {
    if (events?.length === 0 || (bookmakerName && bookmakerName !== this.name)) return [];
    if (!this.apiKey) return [];
    const fixtures = await this.refreshFixtures();
    const targets = events
      ? fixtures.filter((fixture) => events.some((event) => matchEvents(fixture, event)))
      : fixtures;
    const quotes = [];
    for (const fixture of targets.slice(0, this.maxMatchedFixtures)) {
      const cached = this.quoteCache.get(fixture.id);
      if (!force && cached && Date.now() - cached.fetchedAt < this.quoteCacheMs) {
        quotes.push(...cached.quotes);
        continue;
      }
      if (this.requestGate.blocked) {
        if (force) throw new Error('Fresh OddsPapi prices unavailable: provider cooldown is active.');
        if (cached) quotes.push(...cached.quotes);
        continue;
      }
      try {
        const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl('odds', { fixtureId: fixture.id, bookmakers: 'pinnacle', language: 'en', verbosity: 3 })));
        const observedAt = Date.now();
        const mapped = mapPinnacleWinnerQuotes(fixture, payload, {
          maxStakeRub: this.maxStakeRub,
          stakeStepRub: this.stakeStepRub,
          observedAt
        });
        this.quoteCache.set(fixture.id, { fetchedAt: observedAt, quotes: mapped });
        quotes.push(...mapped);
        this.lastSuccessAt = observedAt;
        this.lastError = null;
      } catch (error) {
        this.lastError = String(error.message).split(this.apiKey).join('[redacted]');
        if (force) throw new Error('Fresh OddsPapi prices unavailable.');
        if (cached) quotes.push(...cached.quotes);
      }
    }
    return quotes;
  }

  async getLimit(quote) {
    return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  getStatus() {
    return {
      source: 'oddspapi-rest',
      connected: Boolean(this.apiKey && this.lastSuccessAt && !this.requestGate.blocked),
      realtime: false,
      bookmaker: 'Pinnacle',
      lastError: this.lastError,
      fixtureCount: this.fixtures.length,
      lastSuccessAt: this.lastSuccessAt || null,
      nextRetryAt: this.requestGate.retryAt || null,
      retryPaused: this.requestGate.blocked
    };
  }
}
