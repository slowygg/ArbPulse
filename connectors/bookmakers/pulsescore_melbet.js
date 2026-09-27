import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { RequestGate, retryAfterMs } from '../request_gate.js';

const API_BASE = 'https://api.pulsescore.net/api/melbet';
const DEFAULT_EVENT_EXPIRY_GRACE_MS = 3 * 60 * 60_000;
const asArray = (value) => Array.isArray(value) ? value : [];
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const sourceTime = (value, fallback) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.min(parsed, fallback) : fallback;
};
const eventExpiryGrace = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_EVENT_EXPIRY_GRACE_MS;
};

async function defaultFetchJson(url, apiKey) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip', 'X-Secret': apiKey },
    signal: AbortSignal.timeout(15_000)
  });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  const details = payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`;
  const error = new Error(`PulseScore request failed: ${details}`);
  error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'));
  throw error;
}

export function mapPulseScoreEvent(event, {
  now = Date.now(),
  expiryGraceMs = DEFAULT_EVENT_EXPIRY_GRACE_MS
} = {}) {
  const id = event?.eventId ?? event?.id;
  const startsAt = event?.startTime ?? event?.startsAt;
  if (id === undefined || id === null || !event?.home || !event?.away || !Number.isFinite(Date.parse(startsAt))) return null;
  const startTime = Date.parse(startsAt);
  const grace = eventExpiryGrace(expiryGraceMs);
  if (event.live !== true && Number(now) - startTime > grace) return null;
  return {
    id: `pulsescore:melbet:${id}`,
    providerEventId: String(id),
    sport: 'esports',
    league: event.league ?? 'Esports',
    homeTeam: event.home,
    awayTeam: event.away,
    startsAt: new Date(startsAt).toISOString(),
    status: event.live ? 'live' : 'scheduled',
    sourceName: 'PulseScore',
    bookmakers: ['MelBet'],
    oddsAvailable: { MelBet: true },
    referenceOnly: true
  };
}

/**
 * PulseScore labels MelBet outcomes as HOME/AWAY. On the free REST tier these
 * quotes are used only to resolve P1/P2 team orientation, never as an
 * executable price or independent freshness confirmation.
 */
export function mapPulseScoreWinnerQuotes(event, {
  maxStakeRub = 10_000,
  stakeStepRub = 10,
  observedAt = Date.now(),
  now = Date.now(),
  expiryGraceMs = DEFAULT_EVENT_EXPIRY_GRACE_MS
} = {}) {
  const mappedEvent = mapPulseScoreEvent(event, { now, expiryGraceMs });
  if (!mappedEvent || event.live) return [];
  const market = asArray(event.markets).find((candidate) => {
    const type = String(candidate?.canonicalMarket ?? '').replace(/[\s-]+/g, '_').toUpperCase();
    const period = String(candidate?.period ?? 'FULL_TIME').replace(/[\s-]+/g, '_').toUpperCase();
    const roles = new Set(asArray(candidate?.selections).map((selection) => String(selection?.canonicalOutcome ?? '').toUpperCase()));
    const explicitTwoWayResult = roles.has('HOME') && roles.has('AWAY') && !roles.has('DRAW')
      && /result|winner|moneyline/i.test(String(candidate?.rawName ?? ''));
    return ['FULL_TIME', 'MATCH'].includes(period)
      && (['MATCH_RESULT', 'MATCH_WINNER', 'MONEYLINE'].includes(type) || explicitTwoWayResult);
  });
  if (!market?.isActive && market?.isActive !== undefined) return [];
  const timestamp = sourceTime(market?.updatedAt ?? event?.updatedAt, observedAt);
  const teams = { HOME: mappedEvent.homeTeam, AWAY: mappedEvent.awayTeam };
  return asArray(market?.selections).flatMap((selection) => {
    const role = String(selection?.canonicalOutcome ?? selection?.name ?? '').toUpperCase();
    const outcome = teams[role];
    const odds = numeric(selection?.odds ?? selection?.price);
    if (!outcome || !odds || odds <= 1 || selection?.isActive === false) return [];
    return [{
      ...mappedEvent,
      id: `${mappedEvent.id}:match-winner:melbet:${role.toLowerCase()}`,
      market: 'match winner',
      outcome,
      outcomeId: role.toLowerCase(),
      odds,
      maxStakeRub,
      stakeStepRub,
      bookmakerName: 'MelBet',
      bookmakerSlug: 'melbet',
      sourceTimestamp: timestamp,
      timestamp: observedAt,
      receivedTimestamp: observedAt,
      processedTimestamp: Date.now(),
      url: event.deepLink ?? event.url ?? 'https://melbet.com/',
      sourcePriority: 0,
      explicitOutcomeLabels: true,
      providerOutcomeRole: role.toLowerCase(),
      referenceOnly: true,
      mappingOnly: true
    }];
  });
}

export class PulseScoreMelbetConnector extends BookmakerConnector {
  constructor({
    apiKey,
    fetchJson = defaultFetchJson,
    cacheMs = 2 * 60 * 60_000,
    expiryGraceMs = DEFAULT_EVENT_EXPIRY_GRACE_MS,
    maxStakeRub = 10_000,
    stakeStepRub = 10
  } = {}) {
    super('MelBet');
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    // 2h default stays below 500 calls/month during continuous operation.
    this.cacheMs = Math.max(60_000, Number(cacheMs) || 2 * 60 * 60_000);
    this.expiryGraceMs = eventExpiryGrace(expiryGraceMs);
    this.maxStakeRub = maxStakeRub;
    this.stakeStepRub = stakeStepRub;
    this.events = [];
    this.loadedAt = 0;
    this.lastSuccessAt = 0;
    this.lastError = apiKey ? null : 'PULSESCORE_API_KEY is not configured.';
    this.requestGate = new RequestGate();
  }

  buildUrl() {
    const url = new URL('/api/melbet/esports/events', API_BASE);
    url.searchParams.set('page', '1');
    url.searchParams.set('limit', '30');
    return url.toString();
  }

  async refresh({ force = false } = {}) {
    if (!this.apiKey) return this.events;
    if (!force && this.loadedAt && Date.now() - this.loadedAt < this.cacheMs) return this.events;
    if (this.requestGate.blocked) return this.events;
    try {
      const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl(), this.apiKey));
      const now = Date.now();
      this.events = asArray(payload?.events ?? payload?.data ?? payload)
        .filter((event) => mapPulseScoreEvent(event, { now, expiryGraceMs: this.expiryGraceMs }));
      this.loadedAt = now;
      this.lastSuccessAt = now;
      this.lastError = null;
    } catch (error) {
      this.lastError = String(error?.message ?? error).split(this.apiKey).join('[redacted]');
      if (force) throw new Error('Fresh PulseScore MelBet data unavailable.');
    }
    return this.events;
  }

  async getEvents({ events, force = false } = {}) {
    if (events?.length === 0) return [];
    const sourceEvents = await this.refresh({ force });
    const now = Date.now();
    const mapped = sourceEvents.map((event) => mapPulseScoreEvent(event, { now, expiryGraceMs: this.expiryGraceMs })).filter(Boolean);
    return events?.length ? mapped.filter((event) => events.some((candidate) => matchEvents(event, candidate))) : mapped;
  }

  async getQuotes({ events, force = false, bookmakerName } = {}) {
    if (events?.length === 0 || (bookmakerName && bookmakerName !== 'MelBet') || !this.apiKey) return [];
    const sourceEvents = await this.refresh({ force });
    const now = Date.now();
    return sourceEvents
      .filter((event) => {
        const mapped = mapPulseScoreEvent(event, { now, expiryGraceMs: this.expiryGraceMs });
        return mapped && (!events?.length || events.some((candidate) => matchEvents(mapped, candidate)));
      })
      .flatMap((event) => mapPulseScoreWinnerQuotes(event, {
        maxStakeRub: this.maxStakeRub,
        stakeStepRub: this.stakeStepRub,
        observedAt: this.loadedAt || now,
        now,
        expiryGraceMs: this.expiryGraceMs
      }));
  }

  async getLimit(quote) {
    return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  getStatus() {
    return {
      source: 'pulsescore-rest',
      connected: Boolean(this.apiKey && this.lastSuccessAt && !this.requestGate.blocked),
      realtime: false,
      bookmaker: 'MelBet',
      bookmakers: ['MelBet'],
      referenceOnly: true,
      mappingOnly: true,
      fixtureCount: this.events.length,
      lastSuccessAt: this.lastSuccessAt || null,
      nextRetryAt: this.requestGate.retryAt || null,
      retryPaused: this.requestGate.blocked,
      lastError: this.lastError
    };
  }
}
