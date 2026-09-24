import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { RequestGate, retryAfterMs } from '../request_gate.js';

const API_BASE = 'https://api.odds-api.io/v3';
const asArray = (value) => Array.isArray(value) ? value : [];
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const parsedTime = (value, fallback) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.min(parsed, fallback) : fallback;
};

async function defaultFetchJson(url, apiKey) {
  const requestUrl = new URL(url);
  requestUrl.searchParams.set('apiKey', apiKey);
  const response = await fetch(requestUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  const details = payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`;
  const error = new Error(`Odds-API.io request failed: ${details}`);
  error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'));
  throw error;
}

export function mapOddsApiIoEvent(event) {
  const id = event?.id;
  const startsAt = event?.date ?? event?.startsAt;
  if (id === undefined || id === null || !event?.home || !event?.away || !Number.isFinite(Date.parse(startsAt))) return null;
  return {
    id: `odds-api-io:${id}`,
    providerEventId: String(id),
    sport: 'esports',
    league: event.league?.name ?? event.league ?? event.sport?.name ?? 'Esports',
    homeTeam: event.home,
    awayTeam: event.away,
    startsAt: new Date(startsAt).toISOString(),
    status: event.status ?? 'pending',
    sourceName: 'Odds-API.io',
    bookmakers: ['MelBet'],
    oddsAvailable: { MelBet: true }
  };
}

/** Maps an explicit home/away ML response; no P1/P2 positional guessing is used. */
export function mapOddsApiIoWinnerQuotes(payload, {
  bookmaker = 'MelBet',
  maxStakeRub = 10_000,
  stakeStepRub = 10,
  observedAt = Date.now()
} = {}) {
  const event = mapOddsApiIoEvent(payload);
  if (!event || !['pending', 'upcoming', 'notstarted', 'scheduled'].includes(String(event.status).toLowerCase())) return [];
  const market = asArray(payload.bookmakers?.[bookmaker]).find((candidate) => /^(ml|moneyline|match winner|winner)$/i.test(String(candidate?.name ?? '')));
  const oddsRow = asArray(market?.odds)[0];
  if (!oddsRow) return [];
  const sourceTimestamp = parsedTime(market.updatedAt, observedAt);
  return [
    ['home', event.homeTeam, numeric(oddsRow.home)],
    ['away', event.awayTeam, numeric(oddsRow.away)]
  ].flatMap(([outcomeId, outcome, odds]) => odds && odds > 1 ? [{
    ...event,
    id: `${event.id}:match-winner:${bookmaker.toLowerCase()}:${outcomeId}`,
    market: 'match winner',
    outcome,
    outcomeId,
    odds,
    maxStakeRub,
    stakeStepRub,
    bookmakerName: bookmaker,
    bookmakerSlug: bookmaker.toLowerCase(),
    sourceTimestamp,
    timestamp: observedAt,
    receivedTimestamp: observedAt,
    processedTimestamp: Date.now(),
    url: payload.urls?.[bookmaker] ?? 'https://melbet.com/',
    sourcePriority: 100,
    explicitOutcomeLabels: true
  }] : []);
}

export class OddsApiIoConnector extends BookmakerConnector {
  constructor({
    apiKey,
    fetchJson = defaultFetchJson,
    bookmaker = 'MelBet',
    fixtureCacheMs = 60_000,
    quoteCacheMs = 10_000,
    maxMatchedFixtures = 20,
    maxStakeRub = 10_000,
    stakeStepRub = 10,
    webSocketFactory = null,
    webSocketUrl = 'wss://api.odds-api.io/v3/ws'
  } = {}) {
    super(bookmaker);
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    this.bookmaker = bookmaker;
    this.fixtureCacheMs = Math.max(10_000, Number(fixtureCacheMs) || 60_000);
    this.quoteCacheMs = Math.max(1_000, Number(quoteCacheMs) || 10_000);
    this.maxMatchedFixtures = Math.max(1, Number(maxMatchedFixtures) || 20);
    this.maxStakeRub = maxStakeRub;
    this.stakeStepRub = stakeStepRub;
    this.webSocketFactory = webSocketFactory;
    this.webSocketUrl = webSocketUrl;
    this.streamSocket = null;
    this.streamConnected = false;
    this.streamReconnect = null;
    this.lastStreamMessageAt = 0;
    this.streamError = null;
    this.fixtures = [];
    this.fixturesLoadedAt = 0;
    this.quoteCache = new Map();
    this.lastSuccessAt = 0;
    this.lastError = apiKey ? null : 'ODDS_API_IO_KEY is not configured.';
    this.requestGate = new RequestGate();
  }

  buildUrl(path, params = {}) {
    const url = new URL(`/v3/${path}`, API_BASE);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    return url.toString();
  }

  async refreshFixtures({ force = false } = {}) {
    if (!this.apiKey) return [];
    if (!force && this.fixturesLoadedAt && Date.now() - this.fixturesLoadedAt < this.fixtureCacheMs) return this.fixtures;
    if (this.requestGate.blocked) return this.fixtures;
    try {
      const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl('events', { sport: 'esports', limit: 500 }), this.apiKey));
      const now = Date.now();
      this.fixtures = asArray(payload?.data ?? payload).map(mapOddsApiIoEvent).filter((event) => event && Date.parse(event.startsAt) > now - 60_000);
      this.fixturesLoadedAt = now;
      this.lastSuccessAt = now;
      this.lastError = null;
      this.ensureRealtime();
    } catch (error) {
      this.lastError = String(error?.message ?? error).split(this.apiKey).join('[redacted]');
      if (force) throw new Error('Fresh Odds-API.io events unavailable.');
    }
    return this.fixtures;
  }

  async getEvents({ events } = {}) {
    if (events?.length === 0) return [];
    const fixtures = await this.refreshFixtures();
    return events?.length ? fixtures.filter((fixture) => events.some((event) => matchEvents(fixture, event))) : fixtures;
  }

  async getQuotes({ events, force = false, bookmakerName } = {}) {
    if (events?.length === 0 || (bookmakerName && bookmakerName !== this.bookmaker) || !this.apiKey) return [];
    const fixtures = await this.refreshFixtures({ force });
    const targets = (events?.length ? fixtures.filter((fixture) => events.some((event) => matchEvents(fixture, event))) : fixtures)
      .slice(0, this.maxMatchedFixtures);
    const quotes = [];
    for (const fixture of targets) {
      const cached = this.quoteCache.get(fixture.providerEventId);
      if (!force && cached && Date.now() - cached.fetchedAt < this.quoteCacheMs) {
        quotes.push(...cached.quotes);
        continue;
      }
      try {
        const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl('odds', {
          eventId: fixture.providerEventId,
          bookmakers: this.bookmaker
        }), this.apiKey));
        const observedAt = Date.now();
        const mapped = mapOddsApiIoWinnerQuotes(payload, {
          bookmaker: this.bookmaker,
          maxStakeRub: this.maxStakeRub,
          stakeStepRub: this.stakeStepRub,
          observedAt
        });
        this.quoteCache.set(fixture.providerEventId, { fetchedAt: observedAt, quotes: mapped });
        quotes.push(...mapped);
        this.lastSuccessAt = observedAt;
        this.lastError = null;
      } catch (error) {
        this.lastError = String(error?.message ?? error).split(this.apiKey).join('[redacted]');
        if (force) throw new Error('Fresh Odds-API.io prices unavailable.');
        if (cached) quotes.push(...cached.quotes);
      }
    }
    return quotes;
  }

  ensureRealtime() {
    if (!this.webSocketFactory || !this.apiKey || !this.fixtures.length) return;
    if (!this.streamSocket || this.streamSocket.readyState > 1) this.connectRealtime();
  }

  connectRealtime() {
    if (!this.webSocketFactory || !this.apiKey || !this.fixtures.length || this.streamSocket?.readyState <= 1) return;
    if (this.streamReconnect) clearTimeout(this.streamReconnect);
    this.streamReconnect = null;
    const url = new URL(this.webSocketUrl);
    url.searchParams.set('apiKey', this.apiKey);
    url.searchParams.set('markets', 'ML');
    url.searchParams.set('sport', 'esports');
    const socket = this.webSocketFactory(url.toString());
    this.streamSocket = socket;
    this.streamConnected = false;
    socket.addEventListener('open', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = true;
      this.streamError = null;
    });
    socket.addEventListener('message', (event) => {
      if (this.streamSocket !== socket) return;
      this.lastStreamMessageAt = Date.now();
      try {
        const message = JSON.parse(String(event.data));
        if (message.type !== 'updated') return;
        if (message.bookie && String(message.bookie).toLowerCase() !== this.bookmaker.toLowerCase()) return;
        const eventId = String(message.id ?? '');
        if (eventId) this.quoteCache.delete(eventId);
      } catch {
        this.streamError = 'Odds-API.io WebSocket sent malformed data.';
      }
    });
    socket.addEventListener('close', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = false;
      this.streamSocket = null;
      this.streamReconnect = setTimeout(() => this.connectRealtime(), 3_000);
      this.streamReconnect.unref?.();
    });
    socket.addEventListener('error', () => {
      if (this.streamSocket === socket) this.streamError = 'Odds-API.io WebSocket connection failed.';
    });
  }

  stopRealtime() {
    if (this.streamReconnect) clearTimeout(this.streamReconnect);
    this.streamReconnect = null;
    const socket = this.streamSocket;
    this.streamSocket = null;
    this.streamConnected = false;
    if (socket?.readyState <= 1) socket.close();
  }

  async getLimit(quote) {
    return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  getStatus() {
    return {
      source: this.streamConnected ? 'odds-api-io-websocket' : 'odds-api-io-rest',
      connected: this.streamConnected || Boolean(this.apiKey && this.lastSuccessAt && !this.requestGate.blocked),
      realtime: this.streamConnected,
      bookmaker: this.bookmaker,
      bookmakers: [this.bookmaker],
      fixtureCount: this.fixtures.length,
      lastSuccessAt: this.lastSuccessAt || null,
      nextRetryAt: this.requestGate.retryAt || null,
      retryPaused: this.requestGate.blocked,
      lastError: this.streamError ?? this.lastError,
      lastStreamMessageAt: this.lastStreamMessageAt || null
    };
  }
}
