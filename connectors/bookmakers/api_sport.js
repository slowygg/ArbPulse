import { BookmakerConnector } from './base.js';
import { matchEvents } from '../../matching/event_matcher.js';
import { normalizeTeamName } from '../../normalization/teams.js';
import { canonicalMatchWinnerMarketId } from '../../normalization/markets.js';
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

export const OrientationEvidence = Object.freeze({
  PROVIDER_TEAM_ID: 'PROVIDER_TEAM_ID',
  PROVIDER_TEAM_NAME: 'PROVIDER_TEAM_NAME',
  PROVIDER_EXPLICIT_HOME_AWAY: 'PROVIDER_EXPLICIT_HOME_AWAY',
  MANUAL_EVENT_VERIFICATION: 'MANUAL_EVENT_VERIFICATION',
  DOCUMENTED_PROVIDER_CONTRACT: 'DOCUMENTED_PROVIDER_CONTRACT',
  NONE: 'NONE'
});

const asArray = (value) => Array.isArray(value) ? value : Object.values(value ?? {});
const keyedEntries = (value) => Array.isArray(value)
  ? value.map((item, index) => ({ item, sourceKey: item?.sourceKey ?? null, index }))
  : Object.entries(value ?? {}).map(([sourceKey, item], index) => ({ item, sourceKey, index }));
const numeric = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const localized = (value) => typeof value === 'string' ? value : value?.en ?? value?.ru ?? '';
const compactToken = (value) => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const isoDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const utcDay = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};
const isDailyQuotaError = (error) => /out of usage for today|limit\s+\d+\s+api requests per day|daily.+limit/i.test(error?.message ?? '');
const REST_REQUEST_REASONS = new Set(['BOOTSTRAP', 'HOT_POLL', 'MANUAL_REFRESH', 'OTHER']);
const REST_ENDPOINT = '/v2/esports/matches';

function restRequestReason(value) {
  const reason = String(value ?? 'OTHER').toUpperCase();
  return REST_REQUEST_REASONS.has(reason) ? reason : 'OTHER';
}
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
  const streamTimestamp = optionalSourceTime(message?.timestamp, receivedAt);
  const previous = cache.get(matchId);
  if (streamTimestamp !== null && Number.isFinite(previous?.streamTimestamp) && streamTimestamp < previous.streamTimestamp) return false;
  if (message.type === 'match_deleted') return cache.delete(matchId);
  if (message.type === 'match_snapshot' && message.data) {
    cache.set(matchId, { ...message.data, receivedTimestamp: receivedAt, streamTimestamp: streamTimestamp ?? receivedAt });
    return true;
  }
  if (message.type !== 'match_delta') return false;
  if (!previous) return false;
  if (Number.isFinite(previous.streamTimestamp) && streamTimestamp === null) return false;
  let next = previous;
  for (const changes of [message.changes?.added, message.changes?.updated]) {
    if (!changes) continue;
    next = mergeObjects(next, changes);
    if (changes.oddsBk) {
      next.oddsBk = { ...(next.oddsBk ?? {}) };
      for (const [bookmaker, board] of Object.entries(changes.oddsBk)) next.oddsBk[bookmaker] = board;
    }
  }
  cache.set(matchId, { ...next, receivedTimestamp: receivedAt, streamTimestamp: streamTimestamp ?? previous.streamTimestamp ?? null });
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
  error.httpStatus = response.status;
  error.code = response.status === 401 ? 'AUTH_REJECTED'
    : response.status === 403 ? 'ENTITLEMENT_OR_FORBIDDEN'
      : response.status === 429 ? 'RATE_LIMITED' : 'PROVIDER_ERROR';
  error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'));
  throw error;
}

function classifyApiSportError(error) {
  if (error?.code) return String(error.code);
  if (error?.httpStatus === 401 || /unauthori[sz]ed|invalid.+key/i.test(error?.message ?? '')) return 'AUTH_REJECTED';
  if (error?.httpStatus === 403 || /forbidden|entitlement/i.test(error?.message ?? '')) return 'ENTITLEMENT_OR_FORBIDDEN';
  if (error?.httpStatus === 429 || isDailyQuotaError(error) || /rate.?limit|quota/i.test(error?.message ?? '')) return 'RATE_LIMITED';
  if (/timeout|timed out|network|fetch failed|econn|enotfound|abort/i.test(error?.message ?? '')) return 'NETWORK_ERROR';
  return 'PROVIDER_ERROR';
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

function providerOutcomeKey(value) {
  const token = compactToken(value);
  if (['w1', 'win1', 'п1'].includes(token)) return 'w1';
  if (['w2', 'win2', 'п2'].includes(token)) return 'w2';
  return null;
}

/**
 * Resolve the provider's opaque W1/W2 outcome identifier separately from any
 * claim about home/away orientation. Object keys are part of the provider
 * payload, while market.stakeKeys[index] is only positional fallback data.
 */
function resolveProviderOutcomeKey(stake, market, index, sourceKey) {
  const explicitSourceKey = providerOutcomeKey(sourceKey ?? stake?.sourceKey);
  const directKeys = [stake?.key, stake?.stakeKey, stake?.code, localized(stake?.name)]
    .map(providerOutcomeKey).filter(Boolean);
  if (explicitSourceKey) {
    // A real object key wins over array ordering, but it may not contradict
    // another identity declared by the same stake.
    return directKeys.every((key) => key === explicitSourceKey) ? explicitSourceKey : null;
  }
  const positionalKey = providerOutcomeKey(asArray(market?.stakeKeys)[index]);
  const candidates = [...directKeys, positionalKey].filter(Boolean);
  return new Set(candidates).size === 1 ? candidates[0] ?? null : null;
}

function explicitParticipantIds(stake) {
  return [
    stake?.teamId,
    stake?.participantId,
    stake?.team?.id,
    stake?.participant?.id,
    stake?.outcome?.teamId,
    stake?.outcome?.participantId,
    stake?.selection?.teamId,
    stake?.selection?.participantId
  ].filter((value) => value !== undefined && value !== null && value !== '').map(String);
}

function explicitParticipantNames(stake) {
  return [
    stake?.teamName,
    stake?.participantName,
    stake?.team?.name,
    stake?.participant?.name,
    stake?.outcome?.teamName,
    stake?.outcome?.participantName,
    stake?.outcome?.name,
    stake?.selection?.teamName,
    stake?.selection?.participantName,
    stake?.selection?.name,
    stake?.label,
    stake?.choice,
    typeof stake?.outcome === 'string' ? stake.outcome : null,
    localized(stake?.name)
  ].filter((value) => typeof value === 'string' && value.trim());
}

function explicitHomeAwayIndex(stake, market, index) {
  const values = [stake?.key, stake?.stakeKey, stake?.code, localized(stake?.name), asArray(market?.stakeKeys)[index]]
    .map(compactToken)
    .filter(Boolean);
  const meanings = new Set(values.flatMap((value) => {
    if (['home', 'homewin', 'winhome', 'победахозяев'].includes(value)) return [0];
    if (['away', 'awaywin', 'winaway', 'победагостей'].includes(value)) return [1];
    return [];
  }));
  return meanings.size === 1 ? [...meanings][0] : -1;
}

/**
 * Resolve participant orientation only from identity-bearing provider fields.
 * Positional W1/W2 labels intentionally remain unverified until API-Sport
 * publishes a contract that binds them to Match.homeTeam/awayTeam.
 */
export function resolveApiSportOrientation(match, stake, market, index) {
  const homeId = match?.homeTeam?.id;
  const awayId = match?.awayTeam?.id;
  const ids = explicitParticipantIds(stake);
  if (ids.length) {
    const matches = new Set(ids.flatMap((id) => {
      const sides = [];
      if (homeId !== undefined && homeId !== null && String(homeId) === id) sides.push(0);
      if (awayId !== undefined && awayId !== null && String(awayId) === id) sides.push(1);
      return sides;
    }));
    if (matches.size === 1) return { teamIndex: [...matches][0], verified: true, evidence: OrientationEvidence.PROVIDER_TEAM_ID, conflict: null };
    return { teamIndex: winnerIndex(stake, market, index), verified: false, evidence: OrientationEvidence.NONE, conflict: 'TEAM_ID_MISMATCH' };
  }

  const homeName = normalizeTeamName(match?.homeTeam?.name);
  const awayName = normalizeTeamName(match?.awayTeam?.name);
  const names = explicitParticipantNames(stake).map(normalizeTeamName).filter(Boolean);
  if (names.length && homeName && awayName && homeName !== awayName) {
    const matches = new Set(names.flatMap((name) => name === homeName ? [0] : name === awayName ? [1] : []));
    if (matches.size === 1) return { teamIndex: [...matches][0], verified: true, evidence: OrientationEvidence.PROVIDER_TEAM_NAME, conflict: null };
    if (matches.size > 1) return { teamIndex: winnerIndex(stake, market, index), verified: false, evidence: OrientationEvidence.NONE, conflict: 'AMBIGUOUS_TEAM_NAME' };
  }

  const explicitSide = explicitHomeAwayIndex(stake, market, index);
  if (explicitSide >= 0) return { teamIndex: explicitSide, verified: true, evidence: OrientationEvidence.PROVIDER_EXPLICIT_HOME_AWAY, conflict: null };
  return { teamIndex: winnerIndex(stake, market, index), verified: false, evidence: OrientationEvidence.NONE, conflict: null };
}

function optionalSourceTime(value, observedAt) {
  if (value === undefined || value === null || value === '') return null;
  let parsed = typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)
    ? Date.parse(value)
    : numeric(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  // API providers sometimes serialize Unix seconds even when the documented field is milliseconds.
  if (parsed >= 1_000_000_000 && parsed < 1_000_000_000_000) parsed *= 1_000;
  return parsed;
}

function wholeMatchMarket(candidate) {
  const keys = asArray(candidate?.stakeKeys).map(compactToken);
  const name = localized(candidate?.name);
  if (/\b(map|карта|round|period|set|handicap|spread|total)\b/i.test(name)) return false;
  const rawStage = candidate?.oddsStage ?? candidate?.stage ?? candidate?.period;
  if (rawStage !== undefined && rawStage !== null && rawStage !== '') {
    const stage = String(rawStage?.slug ?? rawStage?.key ?? rawStage?.name ?? rawStage).toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!['match', 'matchwinner', 'fullmatch', 'fullgame', 'overall'].includes(stage)) return false;
  }
  const hasWinnerPair = (keys.includes('w1') && keys.includes('w2'))
    || (keys.includes('homewin') && keys.includes('awaywin'));
  const stakeLabels = asArray(candidate?.stakes).flatMap((stake, index) => [
    stake?.key, stake?.stakeKey, stake?.code, localized(stake?.name), asArray(candidate?.stakeKeys)[index]
  ]).map(compactToken).filter(Boolean);
  const drawInclusive = [...keys, ...stakeLabels].some((key) => ['x', 'draw', 'tie', 'ничья'].includes(key));
  // A draw-inclusive 3-way board is not equivalent to the two-outcome hedge.
  // Extra provider outcomes are rejected rather than silently ignored.
  return !candidate?.hasArgument && hasWinnerPair && !drawInclusive && asArray(candidate?.stakes).length === 2;
}

function isActiveMatch(match, now = Date.now()) {
  const event = mapApiSportEvent(match);
  if (!event) return false;
  if (event.phase === 'live') return true;
  const startsAt = Date.parse(event.startsAt);
  return event.phase === 'prematch' && Number.isFinite(startsAt) && startsAt > now;
}

const FRESHNESS_AGE_BUCKETS = Object.freeze(['0-5s', '5-15s', '15-30s', '30-60s', '60-120s', '120+s']);

function freshnessAgeBucket(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return null;
  if (ageMs <= 5_000) return '0-5s';
  if (ageMs <= 15_000) return '5-15s';
  if (ageMs <= 30_000) return '15-30s';
  if (ageMs <= 60_000) return '30-60s';
  if (ageMs <= 120_000) return '60-120s';
  return '120+s';
}

function emptyFreshnessDiagnostics() {
  return {
    winnerQuotesObserved: 0,
    sourceAgeDistribution: Object.fromEntries(FRESHNESS_AGE_BUCKETS.map((bucket) => [bucket, 0])),
    activeSamePriceOldReobservations: 0,
    changedPriceNewTimestamp: 0,
    activeBookmakerBoardsObserved: 0,
    inactiveOrSuspendedBookmakerBoards: 0,
    outOfOrderDeltas: 0,
    freshQuoteWindows: 0,
    unknownOrFutureSourceTimestamp: 0
  };
}

function deltaBookmakerBoards(message) {
  return ['added', 'updated'].flatMap((kind) => Object.values(message?.changes?.[kind]?.oddsBk ?? {}));
}

/** Maps API-Sport's two-way result market into one neutral quote per team and bookmaker. */
export function mapApiSportWinnerQuotes(match, {
  bookmakers = ['betboom', 'melbet', 'pari', 'marathon'],
  maxStakeRub = 10_000,
  stakeStepRub = 10,
  observedAt = Date.now(),
  eventOrientationResolver = null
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
    keyedEntries(market.stakes).forEach(({ item: stake, sourceKey, index }) => {
      const outcomeKey = resolveProviderOutcomeKey(stake, market, index, sourceKey);
      // Missing or self-contradictory provider outcome identity is not safe
      // enough to normalize, regardless of how the stake array is ordered.
      if (!outcomeKey) return;
      const providerOrientation = resolveApiSportOrientation(match, stake, market, index);
      // Only a manually observed record for this exact provider event/bookmaker
      // and this exact home/away pair can lift opaque W1/W2 orientation.
      // Provider conflicts still fail closed rather than being overwritten.
      const manualOrientation = ['marathon', 'melbet', 'pari'].includes(bookmakerSlug) && typeof eventOrientationResolver === 'function' && !providerOrientation.verified && !providerOrientation.conflict
        ? eventOrientationResolver?.({
          bookmakerSlug,
          providerEventId: event.providerEventId,
          homeTeam: event.homeTeam,
          awayTeam: event.awayTeam,
          marketId: canonicalMatchWinnerMarketId(market.id ?? market.marketId ?? market.key),
          providerOutcomeKey: outcomeKey
        })
        : null;
      const orientation = manualOrientation?.verified === true && [0, 1].includes(manualOrientation.teamIndex)
        ? { ...manualOrientation, conflict: null }
        : providerOrientation;
      // Marathon's W1/W2 pair has no safe positional relationship to event
      // teams. A provisional provider index is never exposed as a Marathon
      // participant unless the exact event has verified orientation evidence.
      const teamIndex = bookmakerSlug === 'marathon' && !orientation.verified ? -1 : orientation.teamIndex;
      const line = asArray(stake?.lines).find((candidate) => candidate?.argument === undefined || candidate?.argument === null || candidate?.argument === '')
        ?? (asArray(stake?.lines).length === 1 ? asArray(stake?.lines)[0] : null);
      const odds = numeric(stake?.factor) ?? numeric(line?.factor);
      if (odds === null || odds <= 1) return;
      // W1/W2 is an opaque provider outcome identity, not proof of the team.
      // Retain a quote even when orientation is unknown, but never fabricate a
      // participant name. It cannot match a Polymarket outcome or become a
      // candidate until independent orientation evidence exists.
      const outcome = teamIndex >= 0 && teams[teamIndex] ? teams[teamIndex] : null;
      const bookmakerUpdatedAt = optionalSourceTime(board.updatedAt ?? board.changedAt, observedAt);
      const lineUpdatedAt = optionalSourceTime(line?.dateUpdateMs ?? line?.changedAt ?? stake?.dateUpdateMs ?? stake?.changedAt, observedAt);
      // Receipt time is not source freshness. Missing provider timestamps stay
      // unknown so the detector can fail closed instead of rejuvenating a line.
      const sourceTimestamp = lineUpdatedAt ?? bookmakerUpdatedAt ?? null;
      quotes.push({
        ...event,
        id: `${event.id}:match-winner:${bookmakerSlug}:${outcomeKey}`,
        market: 'match winner',
        marketId: canonicalMatchWinnerMarketId(market.id ?? market.marketId ?? market.key),
        oddsStage: market.oddsStage ?? market.stage ?? market.period ?? null,
        outcome,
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
        quoteAgeMs: Number.isFinite(sourceTimestamp) ? Math.max(0, observedAt - sourceTimestamp) : null,
        processedTimestamp: Date.now(),
        url: BOOKMAKER_URLS.get(bookmakerSlug) ?? null,
        sourcePriority: 10,
        orientationVerified: orientation.verified,
        orientationEvidence: orientation.evidence,
        orientationConflict: orientation.conflict,
        orientationObservationId: orientation.observationId ?? null,
        orientationVerifiedAt: orientation.verificationTimestamp ?? null,
        orientationCalibrationQuoteAgeMs: orientation.calibrationQuoteAgeMs ?? null,
        requiresIndependentOrientation: !orientation.verified,
        providerOutcomeRole: orientation.verified ? (teamIndex === 0 ? 'home' : 'away') : outcomeKey,
        providerOutcomeKey: outcomeKey,
        independentQuoteVerified: false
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
    freshnessMs = 15_000,
    webSocketFactory = null,
    webSocketUrl = 'wss://ws.api.api-sport.ru/',
    onOddsDelta = null,
    createEventOrientationResolver = null,
    rawMarketDiagnostics = null,
    restRequestLogLimit = 200
  } = {}) {
    super(bookmakers.map((slug) => BOOKMAKER_NAMES.get(slug) ?? slug).join(' + '));
    this.apiKey = apiKey;
    this.fetchJson = fetchJson;
    this.bookmakers = [...new Set(bookmakers.map((slug) => slug.toLowerCase()).filter((slug) => BOOKMAKER_NAMES.has(slug)))];
    this.cacheMs = Math.max(60_000, Number(cacheMs) || 2 * 60 * 60_000);
    this.horizonDays = Math.min(Math.max(Number(horizonDays) || 3, 1), 7);
    this.maxStakeRub = maxStakeRub;
    this.stakeStepRub = stakeStepRub;
    this.freshnessMs = Math.max(1_000, Number(freshnessMs) || 15_000);
    this.webSocketFactory = webSocketFactory;
    this.webSocketUrl = webSocketUrl;
    this.onOddsDelta = typeof onOddsDelta === 'function' ? onOddsDelta : null;
    this.createEventOrientationResolver = typeof createEventOrientationResolver === 'function' ? createEventOrientationResolver : null;
    this.rawMarketDiagnostics = rawMarketDiagnostics?.captureMatch ? rawMarketDiagnostics : null;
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
    this.lastWsUpdateAt = 0;
    this.lastRestSnapshotAt = 0;
    this.restRequestsSession = 0;
    this.restRequestsToday = 0;
    this.restRequestReasonCounts = Object.fromEntries([...REST_REQUEST_REASONS].map((reason) => [reason, 0]));
    this.restRequestLogLimit = Math.max(1, Math.min(1_000, Number(restRequestLogLimit) || 200));
    this.recentRestRequests = [];
    this.restRequestDay = utcDay(Date.now());
    this.wsFrames = 0;
    this.wsAcks = 0;
    this.wsOddsDeltas = 0;
    this.recentWsOddsDeltaTiming = [];
    // Shadow-only evidence. These counters never feed quote freshness or execution.
    this.freshnessDiagnostics = emptyFreshnessDiagnostics();
    this.winnerQuoteObservations = new Map();
    this.recentWinnerQuoteObservations = [];
    this.lastNormalizedQuotes = [];
    this.streamError = null;
    this.lastError = apiKey ? null : 'API_SPORT_API_KEY is not configured.';
    this.lastErrorClass = apiKey ? null : 'NOT_CONFIGURED';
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

  async refreshDates(dates, { force = false, reason = 'OTHER' } = {}) {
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
      const request = this.beginRestRequest({ reason, date });
      try {
        const payload = await this.requestGate.run(() => this.fetchJson(this.buildUrl(date), this.apiKey));
        const fetchedAt = Date.now();
        this.finishRestRequest(request, { success: true, finishedAt: fetchedAt });
        const matches = asArray(payload?.matches ?? payload?.data ?? payload).filter((match) => mapApiSportEvent(match)).map((match) => ({ ...match, receivedTimestamp: fetchedAt }));
        for (const match of matches) {
          try { await this.rawMarketDiagnostics?.captureMatch(match, { event: mapApiSportEvent(match), capturedAt: fetchedAt }); } catch { /* Diagnostics must never affect ingestion. */ }
        }
        this.batches.set(date, { fetchedAt, matches });
        this.lastSuccessAt = fetchedAt;
        this.lastRestSnapshotAt = fetchedAt;
        this.lastErrorClass = null;
        this.streamNeedsResync = false;
        this.quotaBlockedUntil = 0;
      } catch (error) {
        this.lastErrorClass = classifyApiSportError(error);
        this.finishRestRequest(request, { success: false, errorClass: this.lastErrorClass, finishedAt: Date.now() });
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

  async getEvents({ events, reason = null } = {}) {
    if (events?.length === 0) return [];
    const matches = await this.refreshDates(this.datesForEvents(events), {
      reason: reason ?? (this.batches.size === 0 ? 'BOOTSTRAP' : 'OTHER')
    });
    const active = matches.filter((match) => isActiveMatch(match));
    this.ensureRealtime(active);
    return active.map((match) => this.freshestMatch(match)).map((match) => mapApiSportDiagnosticEvent(match, this.bookmakers)).filter(Boolean);
  }

  async getQuotes({ events, force = false, bookmakerName, reason = null } = {}) {
    if (events?.length === 0) return [];
    const bookmakers = bookmakerName ? this.bookmakers.filter((slug) => BOOKMAKER_NAMES.get(slug) === bookmakerName) : this.bookmakers;
    if (!bookmakers.length) return [];
    const matches = await this.refreshDates(this.datesForEvents(events), {
      force,
      reason: reason ?? (force ? 'MANUAL_REFRESH' : 'OTHER')
    });
    if (this.streamNeedsResync) return [];
    const active = matches.filter((match) => isActiveMatch(match));
    this.ensureRealtime(active);
    const targets = events
      ? active.filter((match) => {
          const event = mapApiSportEvent(match);
          return event && events.some((candidate) => matchEvents(event, candidate));
        })
      : active;
    const eventOrientationResolver = this.getEventOrientationResolver();
    const quotes = targets.map((match) => this.freshestMatch(match)).flatMap((match) => mapApiSportWinnerQuotes(match, {
      bookmakers,
      maxStakeRub: this.maxStakeRub,
      stakeStepRub: this.stakeStepRub,
      observedAt: match.receivedTimestamp,
      eventOrientationResolver
    }));
    this.lastNormalizedQuotes = quotes.map((quote) => ({ ...quote }));
    return quotes;
  }

  getNormalizedQuotes() {
    return this.lastNormalizedQuotes.map((quote) => ({ ...quote }));
  }

  /** Local evidence application only: never fetches or rejuvenates a quote. */
  refreshOrientationEvidence() {
    const resolver = this.getEventOrientationResolver();
    this.lastNormalizedQuotes = this.lastNormalizedQuotes.map((q) => {
      if (q.orientationConflict) return q;
      const resolved = resolver?.({ ...q, providerOutcomeKey: q.providerOutcomeKey });
      if (!resolved?.verified || ![0, 1].includes(resolved.teamIndex)) {
        if (q.orientationEvidence !== 'MANUAL_EVENT_VERIFICATION') return q;
        return { ...q, outcome: null, orientationVerified: false, orientationEvidence: 'NONE', orientationObservationId: null, orientationVerifiedAt: null, requiresIndependentOrientation: true, providerOutcomeRole: q.providerOutcomeKey };
      }
      return { ...q, outcome: [q.homeTeam, q.awayTeam][resolved.teamIndex], orientationVerified: true,
        orientationEvidence: resolved.evidence, orientationObservationId: resolved.observationId,
        orientationVerifiedAt: resolved.verificationTimestamp, requiresIndependentOrientation: false,
        providerOutcomeRole: resolved.teamIndex === 0 ? 'home' : 'away' };
    });
    return this.getNormalizedQuotes();
  }

  getEventOrientationResolver() {
    try {
      const resolver = this.createEventOrientationResolver?.();
      return typeof resolver === 'function' ? resolver : null;
    } catch {
      // Calibration evidence is supplemental; an unavailable local store must
      // never make provider quotes more permissive.
      return null;
    }
  }

  freshestMatch(restMatch) {
    const streamed = this.streamMatches.get(String(restMatch.id));
    return this.streamConnected && this.streamReady && streamed
      && (streamed.receivedTimestamp ?? 0) >= (restMatch.receivedTimestamp ?? 0)
      ? streamed
      : restMatch;
  }

  ensureRealtime(matches) {
    if (this.realtimeStopped || !this.webSocketFactory || !this.apiKey) return;
    const nextTargets = new Map(matches.map((match) => [String(match.id), match]));
    const removed = [...this.streamTargets.keys()].filter((id) => !nextTargets.has(id));
    this.streamTargets = nextTargets;
    for (const id of removed) this.streamMatches.delete(id);
    if (this.streamConnected && this.streamReady) this.seedStreamFromTargets();
    if (!nextTargets.size) {
      this.stopRealtime();
      return;
    }
    if (!this.streamSocket || this.streamSocket.readyState > 1) this.connectRealtime();
    else if (this.streamConnected) this.subscribeSport();
  }

  connectRealtime() {
    if (this.realtimeStopped || !this.streamTargets.size || this.streamSocket?.readyState <= 1) return;
    if (this.streamReconnect) clearTimeout(this.streamReconnect);
    this.streamReconnect = null;
    const url = new URL(this.webSocketUrl);
    url.searchParams.set('apiKey', this.apiKey);
    const socket = this.webSocketFactory(url.toString());
    this.streamSocket = socket;
    this.streamConnected = false;
    socket.addEventListener('message', (event) => {
      if (this.streamSocket !== socket) return;
      const receivedAt = Date.now();
      this.lastStreamMessageAt = receivedAt;
      this.wsFrames += 1;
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
          this.wsAcks += 1;
          this.streamSubscribed = true;
          this.streamSubscriptionRequested = false;
          // Sport subscriptions are delta streams and do not promise an initial
          // match_snapshot. The REST response is the documented initial state;
          // after the ACK it becomes the baseline for subsequent WS deltas.
          this.seedStreamFromTargets();
          this.streamReady = true;
          this.streamNeedsResync = false;
        } else if (message.type === 'error') {
          this.streamError = `API-Sport WebSocket: ${message.code ?? 'provider error'}`;
        } else {
          const matchId = String(message?.matchId ?? message?.data?.id ?? '');
          const previous = this.streamMatches.get(matchId);
          const incomingTimestamp = optionalSourceTime(message?.timestamp, receivedAt);
          const outOfOrder = message.type === 'match_delta' && incomingTimestamp !== null
            && Number.isFinite(previous?.streamTimestamp) && incomingTimestamp < previous.streamTimestamp;
          const applied = applyApiSportStreamMessage(this.streamMatches, message, receivedAt);
          const cacheMutatedAt = applied ? Date.now() : null;
          if (applied) {
            const updated = this.streamMatches.get(matchId);
            try { Promise.resolve(this.rawMarketDiagnostics?.captureMatch(updated, { event: mapApiSportEvent(updated), capturedAt: receivedAt })).catch(() => {}); } catch { /* Diagnostics are failure-isolated. */ }
          }
          if (outOfOrder && !applied) this.freshnessDiagnostics.outOfOrderDeltas += 1;
          if (applied) this.lastWsUpdateAt = this.lastStreamMessageAt;
          if (applied && message.type === 'match_delta' && hasOddsDelta(message)) {
            this.wsOddsDeltas += 1;
            this.recordWsOddsDeltaTiming(message, this.lastStreamMessageAt, cacheMutatedAt);
          }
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

  seedStreamFromTargets() {
    for (const [id, match] of this.streamTargets) {
      if (this.streamMatches.has(id)) continue;
      this.streamMatches.set(id, {
        ...match,
        receivedTimestamp: match.receivedTimestamp ?? 0,
        streamTimestamp: Number.isFinite(match.receivedTimestamp) ? match.receivedTimestamp : null
      });
    }
  }

  sendStream(message) {
    if (this.streamSocket?.readyState !== 1) return false;
    this.streamSocket.send(JSON.stringify(message));
    return true;
  }

  stopRealtime({ permanent = false } = {}) {
    if (permanent) this.realtimeStopped = true;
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

  recordWsOddsDeltaTiming(message, receivedAt, cacheMutatedAt = null) {
    const matchId = String(message?.matchId ?? message?.data?.id ?? '');
    const cachedMatch = this.streamMatches.get(matchId);
    const eventOrientationResolver = this.getEventOrientationResolver();
    const quoteSourceTimestamps = cachedMatch
      ? [...new Set(mapApiSportWinnerQuotes(cachedMatch, {
        bookmakers: this.bookmakers,
        observedAt: receivedAt,
        eventOrientationResolver
      }).map((quote) => quote.sourceTimestamp).filter(Number.isFinite))].sort((a, b) => a - b)
      : [];
    const timing = {
      matchId: matchId || null,
      frameReceivedAt: receivedAt,
      frameSourceTimestamp: optionalSourceTime(message?.timestamp, receivedAt),
      quoteCacheUpdatedAt: cachedMatch?.receivedTimestamp ?? receivedAt,
      quoteSourceTimestamps
    };
    this.recentWsOddsDeltaTiming.push(timing);
    if (this.recentWsOddsDeltaTiming.length > 10) this.recentWsOddsDeltaTiming.shift();
    // This structural snapshot is intentionally passed only to the in-process
    // observer callback. It does not affect cache freshness or scan decisions.
    const winnerQuotes = this.recordWinnerQuoteObservations(cachedMatch, message, receivedAt);
    // The PM-triggered hot path must see the just-applied WS version rather
    // than the previous REST/full-scan snapshot. Replace this event atomically,
    // including removal of suspended outcomes. Keep the same quote objects so
    // the observer's immutable quoteEventId is preserved in this cache.
    if (cachedMatch) this.lastNormalizedQuotes = [
      ...this.lastNormalizedQuotes.filter((quote) => String(quote.providerEventId) !== matchId),
      ...winnerQuotes
    ];
    const quoteNormalizedAt = Date.now();
    try { this.onOddsDelta?.({ receivedAt, cacheMutatedAt, quoteNormalizedAt, ...timing, winnerQuotes }); } catch { /* Refresh scheduling must not disrupt the stream. */ }
  }

  recordWinnerQuoteObservations(cachedMatch, message, receivedAt) {
    for (const board of deltaBookmakerBoards(message)) {
      if (board?.isBettingActive === true) this.freshnessDiagnostics.activeBookmakerBoardsObserved += 1;
      if (board?.isBettingActive === false) this.freshnessDiagnostics.inactiveOrSuspendedBookmakerBoards += 1;
    }
    if (!cachedMatch) return [];
    const quotes = mapApiSportWinnerQuotes(cachedMatch, {
      bookmakers: this.bookmakers,
      observedAt: receivedAt,
      eventOrientationResolver: this.getEventOrientationResolver()
    });
    const observedQuotes = [];
    let sawFreshQuote = false;
    for (const quote of quotes) {
      const key = `${quote.providerEventId}|${quote.bookmakerSlug}|${quote.outcomeId}`;
      const sourceTimestamp = Number.isFinite(quote.sourceTimestamp) ? quote.sourceTimestamp : null;
      const sourceAgeMs = sourceTimestamp !== null && sourceTimestamp <= receivedAt ? receivedAt - sourceTimestamp : null;
      const bucket = freshnessAgeBucket(sourceAgeMs);
      const previous = this.winnerQuoteObservations.get(key);
      const reobserved = Boolean(previous);
      const oddsChanged = reobserved && previous.odds !== quote.odds;
      const sourceTimestampChanged = reobserved && previous.sourceTimestamp !== sourceTimestamp;
      const msSincePreviousObservation = reobserved ? receivedAt - previous.receivedAt : null;
      this.freshnessDiagnostics.winnerQuotesObserved += 1;
      if (bucket) this.freshnessDiagnostics.sourceAgeDistribution[bucket] += 1;
      else this.freshnessDiagnostics.unknownOrFutureSourceTimestamp += 1;
      if (sourceAgeMs !== null && sourceAgeMs <= this.freshnessMs) sawFreshQuote = true;
      if (reobserved && !oddsChanged && sourceAgeMs !== null && sourceAgeMs > this.freshnessMs) {
        this.freshnessDiagnostics.activeSamePriceOldReobservations += 1;
      }
      if (reobserved && oddsChanged && sourceTimestamp !== null && sourceTimestamp > (previous.sourceTimestamp ?? -Infinity)) {
        this.freshnessDiagnostics.changedPriceNewTimestamp += 1;
      }
      this.winnerQuoteObservations.set(key, { odds: quote.odds, sourceTimestamp, receivedAt });
      this.recentWinnerQuoteObservations.push({
        eventId: quote.providerEventId,
        bookmaker: quote.bookmakerName,
        outcomeKey: quote.outcomeId,
        odds: quote.odds,
        providerSourceTimestamp: sourceTimestamp,
        localReceivedTimestamp: receivedAt,
        wsFrameReceivedTimestamp: receivedAt,
        isBettingActive: true,
        oddsChanged,
        sameQuoteReobserved: reobserved,
        sourceTimestampChanged,
        msSincePreviousObservation,
        sourceAgeMs
      });
      observedQuotes.push({
        ...quote,
        receivedTimestamp: receivedAt,
        isBettingActive: true,
        oddsChanged,
        sourceTimestampChanged,
        sameQuoteReobserved: reobserved,
        msSincePreviousObservation
      });
      if (this.recentWinnerQuoteObservations.length > 50) this.recentWinnerQuoteObservations.shift();
    }
    if (sawFreshQuote) this.freshnessDiagnostics.freshQuoteWindows += 1;
    return observedQuotes;
  }

  async getLimit(quote) {
    return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub };
  }

  beginRestRequest({ now = Date.now(), reason = 'OTHER', date = null } = {}) {
    const day = utcDay(now);
    if (day !== this.restRequestDay) {
      this.restRequestDay = day;
      this.restRequestsToday = 0;
    }
    this.restRequestsSession += 1;
    this.restRequestsToday += 1;
    const normalizedReason = restRequestReason(reason);
    this.restRequestReasonCounts[normalizedReason] += 1;
    return {
      endpoint: REST_ENDPOINT,
      category: 'ESPORTS_MATCHES',
      reason: normalizedReason,
      date: date === null || date === undefined ? null : String(date),
      requestedAt: now
    };
  }

  finishRestRequest(request, { success, finishedAt = Date.now(), errorClass = null } = {}) {
    if (!request) return;
    this.recentRestRequests.push({
      endpoint: REST_ENDPOINT,
      category: request.category ?? 'ESPORTS_MATCHES',
      reason: restRequestReason(request.reason),
      date: request.date ?? null,
      requestedAt: Number(request.requestedAt) || finishedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - (Number(request.requestedAt) || finishedAt)),
      success: success === true,
      errorClass: success === true ? null : String(errorClass ?? 'PROVIDER_ERROR').slice(0, 80)
    });
    if (this.recentRestRequests.length > this.restRequestLogLimit) this.recentRestRequests.splice(0, this.recentRestRequests.length - this.restRequestLogLimit);
  }

  getRestRequestDiagnostics() {
    return {
      restRequestsSession: this.restRequestsSession,
      restRequestsToday: this.restRequestsToday,
      wsFrames: this.wsFrames,
      wsOddsDeltas: this.wsOddsDeltas,
      targetedEventRefreshSupported: false,
      documentedRequestShape: 'DATE_SCOPED_ESPORTS_MATCHES',
      byReason: { ...this.restRequestReasonCounts },
      recent: this.recentRestRequests.map((row) => ({ ...row }))
    };
  }

  getStatus() {
    const now = Date.now();
    const matches = [...this.batches.values()].flatMap((batch) => batch.matches).map((match) => this.freshestMatch(match));
    const eventOrientationResolver = this.getEventOrientationResolver();
    const availability = Object.fromEntries(this.bookmakers.map((slug) => [BOOKMAKER_NAMES.get(slug) ?? slug, matches.filter((match) => match.hasBkOdds?.[slug]).length]));
    const bookmakerCoverage = Object.fromEntries(this.bookmakers.map((slug) => {
      const name = BOOKMAKER_NAMES.get(slug) ?? slug;
      const oddsEvents = matches.filter((match) => match.hasBkOdds?.[slug]).length;
      const quotes = matches.flatMap((match) => mapApiSportWinnerQuotes(match, { bookmakers: [slug], observedAt: match.receivedTimestamp ?? now, eventOrientationResolver }));
      const freshQuotes = quotes.filter((quote) => Number.isFinite(quote.sourceTimestamp) && quote.sourceTimestamp > 0 && quote.sourceTimestamp <= now && now - quote.sourceTimestamp <= this.freshnessMs).length;
      return [name, { configured: true, configuredEvents: matches.length, rawOddsEvents: oddsEvents, oddsEvents, winnerMarkets: new Set(quotes.map((quote) => quote.providerEventId)).size, quotes: quotes.length, freshQuotes }];
    }));
    const configured = Boolean(this.apiKey && this.bookmakers.length);
    const retryAt = Math.max(this.quotaBlockedUntil, this.requestGate.retryAt) || null;
    const retryInFlight = this.requestGate.inFlight > 0;
    const authPaused = ['AUTH_REJECTED', 'ENTITLEMENT_OR_FORBIDDEN', 'RATE_LIMITED'].includes(this.lastErrorClass);
    const realFailure = ['NETWORK_ERROR', 'PROVIDER_ERROR'].includes(this.lastErrorClass);
    const connected = this.streamConnected || Boolean(configured && this.lastSuccessAt && now >= this.quotaBlockedUntil && !this.requestGate.blocked && !realFailure);
    const status = !configured ? 'PAUSED'
      : retryInFlight ? 'RETRYING'
        : authPaused ? 'PAUSED'
          : connected ? 'ONLINE'
            : realFailure ? 'OFFLINE' : 'CONNECTING';
    const quoteCount = matches.reduce((total, match) => total + mapApiSportWinnerQuotes(match, {
      bookmakers: this.bookmakers,
      observedAt: match.receivedTimestamp ?? now,
      eventOrientationResolver
    }).length, 0);
    return {
      source: this.streamConnected ? 'api-sport-websocket' : 'api-sport-rest',
      configured,
      credentialPresent: Boolean(this.apiKey),
      status,
      statusReason: !configured ? 'NOT_CONFIGURED' : this.lastErrorClass,
      connected,
      transportConnected: this.streamConnected,
      transportStatus: this.streamConnected ? 'ONLINE' : retryInFlight ? 'CONNECTING' : connected ? 'SNAPSHOT' : 'OFFLINE',
      dataStatus: quoteCount > 0 ? 'FRESH_OR_CACHED' : matches.length ? 'EMPTY' : 'NO_EVENTS',
      realtime: this.streamConnected && this.streamReady,
      streamSubscribed: this.streamSubscribed,
      streamReady: this.streamReady,
      streamNeedsResync: this.streamNeedsResync,
      bookmaker: this.name,
      bookmakers: this.bookmakers.map((slug) => BOOKMAKER_NAMES.get(slug) ?? slug),
      availability,
      quotaBlocked: now < this.quotaBlockedUntil,
      quotaBlockedUntil: this.quotaBlockedUntil || null,
      nextRetryAt: retryAt,
      retryAt,
      retryPaused: now < this.quotaBlockedUntil || this.requestGate.blocked || authPaused,
      retryInFlight,
      lastError: this.streamError ?? this.lastError,
      lastErrorClass: this.streamError ? 'NETWORK_ERROR' : this.lastErrorClass,
      fixtureCount: matches.length,
      eventCount: matches.length,
      quoteCount,
      quotesFetched: quoteCount,
      bookmakerCoverage,
      lastSuccessAt: this.lastSuccessAt || null,
      realtimeMatchCount: this.streamMatches.size,
      lastStreamMessageAt: this.lastStreamMessageAt || null,
      lastWsUpdateAt: this.lastWsUpdateAt || null,
      lastRestSnapshotAt: this.lastRestSnapshotAt || null,
      restRequestsSession: this.restRequestsSession,
      restRequestsToday: this.restRequestsToday,
      restRequestDiagnostics: this.getRestRequestDiagnostics(),
      wsFrames: this.wsFrames,
      wsAcks: this.wsAcks,
      wsOddsDeltas: this.wsOddsDeltas,
      recentWsOddsDeltaTiming: this.recentWsOddsDeltaTiming.map((timing) => ({ ...timing, quoteSourceTimestamps: [...timing.quoteSourceTimestamps] })),
      freshnessDiagnostics: {
        ...this.freshnessDiagnostics,
        sourceAgeDistribution: { ...this.freshnessDiagnostics.sourceAgeDistribution }
      },
      recentWinnerQuoteObservations: this.recentWinnerQuoteObservations.map((observation) => ({ ...observation })),
      rawMarketDiagnostics: this.rawMarketDiagnostics?.status() ?? { enabled: false, captured: [], pending: [], failed: 0, lastError: null }
    };
  }
}

function hasOddsDelta(message) {
  const changes = message?.changes ?? {};
  return Object.values(changes).some((value) => value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'oddsBk'));
}
