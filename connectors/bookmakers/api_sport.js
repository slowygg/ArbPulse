import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { RequestGate, retryAfterMs } from '../request_gate.js';

const API_BASE = 'https://api.api-sport.ru/v2';
const BOOKMAKER_NAMES = new Map([
  ['betboom', 'BetBoom'],
  ['melbet', 'MelBet'],
  ['pari', 'PARI'],
  ['marathon', 'Marathon']
]);
const BOOKMAKER_URLS = new Map([
  ['betboom', 'https://betboom.ru/'],
  ['melbet', 'https://melbet.com/'],
  ['pari', 'https://pari.ru/'],
  ['marathon', 'https://www.marathonbet.com/']
]);

const asArray = (value) => Array.isArray(value) ? value : Object.values(value ?? {});
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const localized = (value) => typeof value === 'string' ? value : value?.en ?? value?.ru ?? '';
const isoDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const utcDay = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};
const isDailyQuotaError = (error) => /out of usage for today|limit\s+\d+\s+api requests per day|daily.+limit/i.test(error?.message ?? '');
const nextUtcQuotaProbe = (now) => {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 5);
};
const apiSportPhase = (status) => {
  const normalized = String(status ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (['notstarted', 'pending', 'scheduled', 'upcoming'].includes(normalized)) return 'prematch';
  if (['inprogress', 'live'].includes(normalized)) return 'live';
  return null;
};
const apiSportDiscipline = (match) => {
  const description = [
    match?.category?.name,
    match?.category?.translations?.ru,
    match?.tournament?.name,
    match?.game?.name,
    match?.gameName,
    match?.discipline?.name
  ].filter(Boolean).join(' ');
  if (/counter[\s-]*strike|\bcs2\b|\bcsgo\b/i.test(description)) return 'cs2';
  if (/\bdota\s*2\b/i.test(description)) return 'dota2';
  return null;
};

function mergeObjects(current, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return changes;
  const next = { ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}) };
  for (const [key, value] of Object.entries(changes)) next[key] = value && typeof value === 'object' && !Array.isArray(value)
    ? mergeObjects(next[key], value)
    : value;
  return next;
}

/** Applies API-Sport snapshots/deltas while replacing bookmaker boards atomically. */
export function applyApiSportStreamMessage(cache, message, receivedAt = Date.now()) {
  const matchId = String(message?.matchId ?? message?.data?.id ?? '');
  if (!matchId) return false;
  if (message.type === 'match_deleted') return cache.delete(matchId);
  if (message.type === 'match_snapshot' && message.data) {
    cache.set(matchId, { ...message.data, receivedTimestamp: receivedAt });
    return true;
  }
  if (message.type !== 'match_delta') return false;
  const previous = cache.get(matchId);
  if (!previous) return false;
  let next = previous;
  for (const changes of [message.changes?.added, message.changes?.updated]) {
    if (!changes) continue;
    next = mergeObjects(next, changes);
    if (changes.oddsBk) {
      next.oddsBk = { ...(next.oddsBk ?? {}) };
      for (const [bookmaker, board] of Object.entries(changes.oddsBk)) next.oddsBk[bookmaker] = board;
    }
  }
  cache.set(matchId, { ...next, receivedTimestamp: receivedAt });
  return true;
}

async function defaultFetchJson(url, apiKey) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', Authorization: apiKey },
    signal: AbortSignal.timeout(8_000)
  });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  const details = payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`;
  const error = new Error(`API-Sport request failed: ${details}`);
  error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'));
  throw error;
}

export function mapApiSportEvent(match) {
  const discipline = apiSportDiscipline(match);
  const providerRawStatus = match?.status ?? null;
  const phase = apiSportPhase(providerRawStatus);
  if (!match?.id || !discipline || !phase || !match.homeTeam?.name || !match.awayTeam?.name) return null;
  const startsAt = isoDate(match.startTimestamp ?? match.dateEvent);
  if (!startsAt) return null;
  return {
    id: `api-sport:${match.id}`,
    providerEventId: String(match.id),
    sport: 'esports',
    discipline,
    league: match.tournament?.name ?? (discipline === 'dota2' ? 'Dota 2' : 'CS2'),
    homeTeam: match.homeTeam.name,
    awayTeam: match.awayTeam.name,
    startsAt,
    status: providerRawStatus,
    providerRawStatus,
    phase,
    sourceName: 'API-Sport'
  };
}

function mapApiSportDiagnosticEvent(match, bookmakers) {
  const event = mapApiSportEvent(match);
  if (!event) return null;
  const names = bookmakers.map((slug) => BOOKMAKER_NAMES.get(slug) ?? slug);
  const winnerBookmakers = new Set(mapApiSportWinnerQuotes(match, { bookmakers }).map((quote) => quote.bookmakerName));
  return {
    ...event,
    bookmakers: names,
    oddsAvailable: Object.fromEntries(bookmakers.map((slug) => [BOOKMAKER_NAMES.get(slug) ?? slug, Boolean(match.hasBkOdds?.[slug])])),
    winnerMarketAvailable: Object.fromEntries(names.map((name) => [name, winnerBookmakers.has(name)]))
  };
}

function winnerIndex(stake, market, index) {
  const values = [stake?.key, stake?.stakeKey, stake?.code, localized(stake?.name), asArray(market?.stakeKeys)[index]]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).toLowerCase().replace(/[\s_-]+/g, ''));
  const meanings = new Set(values.flatMap((value) => {
    if (/^(win1|w1|п1|home|team1)$/.test(value)) return [0];
    if (/^(win2|w2|п2|away|team2)$/.test(value)) return [1];
    return [];
  }));
  return meanings.size === 1 ? [...meanings][0] : -1;
}

function optionalSourceTime(value, observedAt) {
  if (value === undefined || value === null || value === '') return null;
  let parsed = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)
    ? Date.parse(value)
    : numeric(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  // API providers sometimes serialize Unix seconds even when the documented field is milliseconds.
  if (parsed >= 1_000_000_000 && parsed < 1_000_000_000_000) parsed *= 1_000;
  return Math.min(parsed, observedAt);
}

function wholeMatchMarket(candidate) {
  const keys = asArray(candidate?.stakeKeys).map((key) => String(key).toLowerCase());
  const name = localized(candidate?.name);
  if (/\b(map|карта|round|period|set)\b/i.test(name)) return false;
  const rawStage = candidate?.oddsStage ?? candidate?.stage ?? candidate?.period;
  if (rawStage !== undefined && rawStage !== null && rawStage !== '') {
    const stage = String(rawStage?.slug ?? rawStage?.key ?? rawStage?.name ?? rawStage).toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!['match', 'matchwinner', 'fullmatch', 'fullgame', 'overall'].includes(stage)) return false;
  }
  return !candidate?.hasArgument && keys.includes('w1') && keys.includes('w2');
}

function isActiveMatch(match, now = Date.now()) {
  const event = mapApiSportEvent(match);
  if (!event) return false;
  if (event.phase === 'live') return true;
  const startsAt = Date.parse(event.startsAt);
  return event.phase === 'prematch' && Number.isFinite(startsAt) && startsAt > now;
}

/** Maps API-Sport's two-way result market into one neutral quote per team and bookmaker. */
export function mapApiSportWinnerQuotes(match, {
  bookmakers = ['betboom', 'melbet', 'pari', 'marathon'],
  maxStakeRub = 10_000,
  stakeStepRub = 10,
  observedAt = Date.now()
} = {}) {
  const event = mapApiSportEvent(match);
  if (!event) return [];
  const quotes = [];
  for (const bookmakerSlug of bookmakers) {
    const board = match.oddsBk?.[bookmakerSlug];
    if (!board?.isBettingActive) continue;
    const market = asArray(board.markets).find(wholeMatchMarket);
    if (!market) continue;
    const teams = [event.homeTeam, event.awayTeam];
    asArray(market.stakes).forEach((stake, index) => {
      const teamIndex = winnerIndex(stake, market, index);
      const line = asArray(stake?.lines).find((candidate) => candidate?.argument === undefined || candidate?.argument === null || candidate?.argument === '')
        ?? (asArray(stake?.lines).length === 1 ? asArray(stake?.lines)[0] : null);
      const odds = numeric(stake?.factor) ?? numeric(line?.factor);
      if (teamIndex < 0 || !teams[teamIndex] || odds === null || odds <= 1) return;
      const bookmakerUpdatedAt = optionalSourceTime(board.updatedAt ?? board.changedAt, observedAt);
      const lineUpdatedAt = optionalSourceTime(line?.dateUpdateMs ?? line?.changedAt ?? stake?.dateUpdateMs ?? stake?.changedAt, observedAt);
      const sourceTimestamp = lineUpdatedAt ?? bookmakerUpdatedAt ?? observedAt;
      const outcomeKey = teamIndex === 0 ? 'w1' : 'w2';
      quotes.push({
        ...event,
        id: `${event.id}:match-winner:${bookmakerSlug}:${outcomeKey}`,
        market: 'match winner',
        marketId: market.id ?? market.marketId ?? market.key ?? null,
        oddsStage: market.oddsStage ?? market.stage ?? market.period ?? null,
        outcome: teams[teamIndex],
        outcomeId: outcomeKey,
        odds,
        maxStakeRub,
        stakeStepRub,
        bookmakerName: BOOKMAKER_NAMES.get(bookmakerSlug) ?? bookmakerSlug,
        bookmakerSlug,
        sourceTimestamp,
        sourceUpdatedAt: sourceTimestamp,
        bookmakerUpdatedAt,
        lineUpdatedAt,
        timestamp: observedAt,
        receivedTimestamp: observedAt,
        receivedAt: observedAt,
        quoteAgeMs: Math.max(0, observedAt - sourceTimestamp),
        processedTimestamp: Date.now(),
        url: BOOKMAKER_URLS.get(bookmakerSlug) ?? null,
        sourcePriority: 10,
        requiresIndependentOrientation: true,
        providerOutcomeRole: outcomeKey
      });
    });
  }
  return quotes;
}

export class ApiSportBookmakerConnector extends BookmakerConnector {
  constructor({
    apiKey,
    fetchJson = defaultFetchJson,
    bookmakers = ['betboom', 'melbet', 'pari', 'marathon'],
    cacheMs = 2 * 60 * 60_000,
    horizonDays = 3,
    maxStakeRub = 10_000,
    stakeStepRub = 10,
    webSocketFactory = null,
    webSocketUrl = 'wss://ws.api.api-sport.ru/'
  } = {}) {
    super(bookmakers.map((slug) => BOOKMAKER_NAMES.get(slug) ?? slug).join(' + '));
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    this.bookmakers = [...new Set(bookmakers.map((slug) => slug.toLowerCase()).filter((slug) => BOOKMAKER_NAMES.has(slug)))];
    this.cacheMs = Math.max(60_000, Number(cacheMs) || 2 * 60 * 60_000);
    this.horizonDays = Math.min(Math.max(Number(horizonDays) || 3, 1), 7);
    this.maxStakeRub = maxStakeRub;
    this.stakeStepRub = stakeStepRub;
    this.webSocketFactory = webSocketFactory;
    this.webSocketUrl = webSocketUrl;
    this.batches = new Map();
    this.streamMatches = new Map();
    this.streamTargets = new Map();
    this.streamSubscribed = false;
    this.streamSubscriptionRequested = false;
    this.streamReady = false;
    this.streamNeedsResync = false;
    this.streamSocket = null;
    this.streamConnected = false;
    this.streamReconnect = null;
    this.streamHeartbeat = null;
    this.lastStreamMessageAt = 0;
    this.streamError = null;
    this.lastError = apiKey ? null : 'API_SPORT_API_KEY is not configured.';
    this.lastSuccessAt = 0;
    this.quotaBlockedUntil = 0;
    this.requestGate = new RequestGate();
  }

  buildUrl(date) {
    const url = new URL('/v2/esports/matches', API_BASE);
    url.searchParams.set('date', date);
    url.searchParams.set('with_bk_odds', 'true');
    url.searchParams.set('bookmaker_ids', this.bookmakers.join(','));
    url.searchParams.set('limit', '500');
    return url.toString();
  }

  datesForEvents(events = []) {
    const eventDates = [...new Set(events.map((event) => utcDay(event.startsAt)).filter(Boolean))].sort();
    if (eventDates.length) return eventDates.slice(0, this.horizonDays);
    return Array.from({ length: this.horizonDays }, (_, index) => utcDay(Date.now() + index * 86_400_000));
  }

  async refreshDates(dates, { force = false } = {}) {
    if (!this.apiKey || !this.bookmakers.length) return [];
    const requested = new Set(dates);
    const cachedMatches = () => [...this.batches.entries()].filter(([date]) => requested.has(date)).flatMap(([, batch]) => batch.matches);
    if (Date.now() < this.quotaBlockedUntil || this.requestGate.blocked) {
      if (force) throw new Error('Fresh API-Sport prices unavailable: provider cooldown is active.');
      return cachedMatches();
    }
    const errors = [];
    for (const date of dates) {
      const cached = this.batches.get(date);
      if (!force && cached && Date.now() - cached.fetchedAt < this.cacheMs) continue;
      try {
        const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl(date), this.apiKey));
        const fetchedAt = Date.now();
        const matches = asArray(payload?.matches ?? payload?.data ?? payload).filter((match) => mapApiSportEvent(match)).map((match) => ({ ...match, receivedTimestamp: fetchedAt }));
        this.batches.set(date, { fetchedAt, matches });
        this.lastSuccessAt = fetchedAt;
        this.streamNeedsResync = false;
        this.quotaBlockedUntil = 0;
      } catch (error) {
        errors.push(`${date}: ${String(error.message).split(this.apiKey).join('[redacted]')}`);
        if (isDailyQuotaError(error)) {
          const now = Date.now();
          const retryingAfterReset = this.quotaBlockedUntil > 0 && now >= this.quotaBlockedUntil;
          this.quotaBlockedUntil = retryingAfterReset ? now + 30 * 60_000 : nextUtcQuotaProbe(now);
          this.requestGate.retryAt = this.quotaBlockedUntil;
        }
        break;
      }
    }
    this.lastError = errors.length ? `Partial API-Sport response: ${errors.join('; ')}` : null;
    if (force && errors.length) throw new Error('Fresh API-Sport prices unavailable.');
    return cachedMatches();
  }

  async getEvents({ events } = {}) {
    if (events?.length === 0) return [];
    const matches = await this.refreshDates(this.datesForEvents(events));
    const active = matches.filter((match) => isActiveMatch(match));
    this.ensureRealtime(active);
    return active.map((match) => this.freshestMatch(match)).map((match) => mapApiSportDiagnosticEvent(match, this.bookmakers)).filter(Boolean);
  }

  async getQuotes({ events, force = false, bookmakerName } = {}) {
    if (events?.length === 0) return [];
    const bookmakers = bookmakerName ? this.bookmakers.filter((slug) => BOOKMAKER_NAMES.get(slug) === bookmakerName) : this.bookmakers;
    if (!bookmakers.length) return [];
    const matches = await this.refreshDates(this.datesForEvents(events), { force });
    if (this.streamNeedsResync) return [];
    const active = matches.filter((match) => isActiveMatch(match));
    this.ensureRealtime(active);
    const targets = events
      ? active.filter((match) => {
          const event = mapApiSportEvent(match);
          return event && events.some((candidate) => matchEvents(event, candidate));
        })
      : active;
    return targets.map((match) => this.freshestMatch(match)).flatMap((match) => mapApiSportWinnerQuotes(match, {
      bookmakers,
      maxStakeRub: this.maxStakeRub,
      stakeStepRub: this.stakeStepRub,
      observedAt: match.receivedTimestamp
    }));
  }

  freshestMatch(restMatch) {
    const streamed = this.streamMatches.get(String(restMatch.id));
    return this.streamConnected && this.streamReady && streamed
      && (streamed.receivedTimestamp ?? 0) >= (restMatch.receivedTimestamp ?? 0)
      ? streamed
      : restMatch;
  }

  ensureRealtime(matches) {
    if (!this.webSocketFactory || !this.apiKey) return;
    const nextTargets = new Map(matches.map((match) => [String(match.id), match]));
    const removed = [...this.streamTargets.keys()].filter((id) => !nextTargets.has(id));
    this.streamTargets = nextTargets;
    for (const id of removed) this.streamMatches.delete(id);
    if (!nextTargets.size) {
      this.stopRealtime();
      return;
    }
    if (!this.streamSocket || this.streamSocket.readyState > 1) this.connectRealtime();
    else if (this.streamConnected) this.subscribeSport();
  }

  connectRealtime() {
    if (!this.streamTargets.size || this.streamSocket?.readyState <= 1) return;
    if (this.streamReconnect) clearTimeout(this.streamReconnect);
    this.streamReconnect = null;
    const url = new URL(this.webSocketUrl);
    url.searchParams.set('apiKey', this.apiKey);
    const socket = this.webSocketFactory(url.toString());
    this.streamSocket = socket;
    this.streamConnected = false;
    socket.addEventListener('message', (event) => {
      if (this.streamSocket !== socket) return;
      this.lastStreamMessageAt = Date.now();
      try {
        const message = JSON.parse(String(event.data));
        if (message.type === 'connected') {
          this.streamConnected = true;
          this.streamReady = false;
          this.streamSubscribed = false;
          this.streamSubscriptionRequested = false;
          this.streamMatches.clear();
          this.streamError = null;
          this.subscribeSport();
        } else if (message.type === 'subscribed' || message.type === 'already_subscribed') {
          this.streamSubscribed = true;
          this.streamSubscriptionRequested = false;
        } else if (message.type === 'error') {
          this.streamError = `API-Sport WebSocket: ${message.code ?? 'provider error'}`;
        } else {
          const applied = applyApiSportStreamMessage(this.streamMatches, message, Date.now());
          if (applied && message.type === 'match_snapshot') {
            this.streamReady = true;
            this.streamNeedsResync = false;
          }
        }
      } catch { this.streamError = 'API-Sport WebSocket sent malformed data.'; }
    });
    socket.addEventListener('close', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = false;
      this.streamReady = false;
      this.streamSubscribed = false;
      this.streamSubscriptionRequested = false;
      this.streamNeedsResync = true;
      this.streamSocket = null;
      this.streamMatches.clear();
      if (this.streamHeartbeat) clearInterval(this.streamHeartbeat);
      this.streamHeartbeat = null;
      if (this.streamTargets.size) {
        this.streamReconnect = setTimeout(() => this.connectRealtime(), 3_000);
        this.streamReconnect.unref?.();
      }
    });
    socket.addEventListener('error', () => {
      if (this.streamSocket === socket) this.streamError = 'API-Sport WebSocket connection failed.';
    });
    this.streamHeartbeat = setInterval(() => {
      if (this.streamSocket !== socket || socket.readyState !== 1) return;
      if (this.lastStreamMessageAt && Date.now() - this.lastStreamMessageAt > 90_000) socket.close();
      else this.sendStream({ action: 'ping' });
    }, 30_000);
    this.streamHeartbeat.unref?.();
  }

  subscribeSport() {
    if (this.streamSubscribed || this.streamSubscriptionRequested) return;
    this.streamSubscriptionRequested = this.sendStream({ action: 'subscribe', type: 'sport', sportSlug: 'esports', withBkOdds: true });
  }

  sendStream(message) {
    if (this.streamSocket?.readyState !== 1) return false;
    this.streamSocket.send(JSON.stringify(message));
    return true;
  }

  stopRealtime() {
    if (this.streamReconnect) clearTimeout(this.streamReconnect);
    if (this.streamHeartbeat) clearInterval(this.streamHeartbeat);
    this.streamReconnect = null;
    this.streamHeartbeat = null;
    const socket = this.streamSocket;
    this.streamSocket = null;
    this.streamConnected = false;
    this.streamSubscribed = false;
    this.streamSubscriptionRequested = false;
    this.streamReady = false;
    this.streamNeedsResync = false;
    this.streamMatches.clear();
    if (socket?.readyState <= 1) socket.close();
  }

  async getLimit(quote) {
    return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  getStatus() {
    const matches = [...this.batches.values()].flatMap((batch) => batch.matches);
    const availability = Object.fromEntries(this.bookmakers.map((slug) => [
      BOOKMAKER_NAMES.get(slug) ?? slug,
      matches.filter((match) => match.hasBkOdds?.[slug]).length
    ]));
    return {
      source: this.streamConnected ? 'api-sport-websocket' : 'api-sport-rest',
      connected: this.streamConnected || Boolean(this.apiKey && this.lastSuccessAt && Date.now() >= this.quotaBlockedUntil && !this.requestGate.blocked),
      realtime: this.streamConnected && this.streamReady,
      streamSubscribed: this.streamSubscribed,
      streamReady: this.streamReady,
      streamNeedsResync: this.streamNeedsResync,
      bookmaker: this.name,
      bookmakers: this.bookmakers.map((slug) => BOOKMAKER_NAMES.get(slug) ?? slug),
      availability,
      quotaBlocked: Date.now() < this.quotaBlockedUntil,
      quotaBlockedUntil: this.quotaBlockedUntil || null,
      nextRetryAt: Math.max(this.quotaBlockedUntil, this.requestGate.retryAt) || null,
      retryPaused: Date.now() < this.quotaBlockedUntil || this.requestGate.blocked,
      lastError: this.streamError ?? this.lastError,
      fixtureCount: matches.length,
      lastSuccessAt: this.lastSuccessAt || null,
      realtimeMatchCount: this.streamMatches.size,
      lastStreamMessageAt: this.lastStreamMessageAt || null
    };
  }
}
