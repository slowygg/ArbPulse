import { mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';

const API_SPORT_ORIGIN = 'https://api.api-sport.ru';
const API_SPORT_PATH = '/v2/esports/matches';
const CREDENTIAL_QUERY_NAMES = 'api[_-]?key|access[_-]?token|token|secret|key';
const CREDENTIAL_FIELD_NAMES = `authorization|x-secret|${CREDENTIAL_QUERY_NAMES}`;

export const ODDSCORP_PROBE_CONTRACT = Object.freeze({
  bookmakersPath: '/bookmakers',
  eventsPath: '/events',
  checks: Object.freeze(['bookmakers', 'events', 'markets', 'websocket']),
  bookmakerIdSource: '/bookmakers'
});

const emptyDetails = () => ({
  fixtureCount: 0,
  oddsAvailableCount: 0,
  bookmakerIdsObserved: [],
  marketIdsObserved: [],
  liveEventCount: 0,
  prematchEventCount: 0,
  quoteTimestamps: []
});

const baseResult = ({ credentialPresent, checkedAt }) => ({
  provider: 'API-Sport',
  checkedAt: new Date(checkedAt).toISOString(),
  configured: credentialPresent,
  credentialPresent,
  authenticated: false,
  authStatus: credentialPresent ? 'UNKNOWN' : 'NOT_CONFIGURED',
  status: credentialPresent ? 'UNKNOWN' : 'NOT_CONFIGURED',
  httpStatus: null,
  connected: false,
  transport: 'REST',
  eventsFetched: 0,
  quotesFetched: 0,
  actionableQuoteCount: 0,
  referenceQuoteCount: 0,
  mappingOnlyQuoteCount: 0,
  lastError: credentialPresent ? null : 'API-Sport credential is not configured.',
  errorCode: credentialPresent ? null : 'MISSING_CREDENTIAL',
  responseLatencyMs: 0,
  details: emptyDetails()
});

const escaped = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Redacts known secret values and credential-bearing URL/header fragments from diagnostic text. */
export function redactProviderSecrets(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of secrets.filter(Boolean)) text = text.replace(new RegExp(escaped(secret), 'g'), '[redacted]');
  text = text.replace(new RegExp(`([?&](?:${CREDENTIAL_QUERY_NAMES})=)[^&#\\s]*`, 'gi'), '$1[redacted]');
  text = text.replace(new RegExp(`\\b(${CREDENTIAL_FIELD_NAMES})\\s*[:=]\\s*(?:Bearer\\s+)?[^\\s,;]+`, 'gi'), '$1=[redacted]');
  return text;
}

function classifyHttpStatus(status) {
  if (status === 200) return 'AUTH_OK';
  if (status === 401) return 'AUTH_REJECTED';
  if (status === 403) return 'ENTITLEMENT_OR_FORBIDDEN';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'PROVIDER_ERROR';
  return 'HTTP_ERROR';
}

function arrayPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.matches)) return payload.matches;
  if (Array.isArray(payload?.data)) return payload.data;
  return null;
}

const asArray = (value) => Array.isArray(value) ? value : Object.values(value ?? {});

function responseMessage(payload, status, secrets) {
  const message = payload?.message ?? payload?.error?.message ?? payload?.error ?? `API-Sport returned HTTP ${status}.`;
  return redactProviderSecrets(message, secrets).slice(0, 500);
}

function summarizeApiSport(matches, bookmakers, observedAt) {
  const bookmakerIds = new Set();
  const marketIds = new Set();
  let oddsAvailableCount = 0;
  for (const match of matches) {
    const observedForMatch = new Set([
      ...Object.keys(match?.oddsBk ?? {}),
      ...Object.entries(match?.hasBkOdds ?? {}).filter(([, available]) => available).map(([id]) => id)
    ]);
    if (observedForMatch.size) oddsAvailableCount += 1;
    for (const bookmakerId of observedForMatch) bookmakerIds.add(bookmakerId);
    for (const board of Object.values(match?.oddsBk ?? {})) {
      for (const market of asArray(board?.markets)) {
        const marketId = market?.id ?? market?.marketId ?? market?.key ?? null;
        if (marketId !== null && marketId !== undefined) marketIds.add(String(marketId));
      }
    }
  }
  const quoteBookmakers = [...new Set([...bookmakers, ...bookmakerIds])];
  const quotes = matches.flatMap((match) => mapApiSportWinnerQuotes(match, {
    bookmakers: quoteBookmakers,
    observedAt
  }));
  return {
    eventsFetched: matches.length,
    quotesFetched: quotes.length,
    actionableQuoteCount: quotes.filter((quote) => quote.referenceOnly !== true && quote.mappingOnly !== true).length,
    referenceQuoteCount: quotes.filter((quote) => quote.referenceOnly === true).length,
    mappingOnlyQuoteCount: quotes.filter((quote) => quote.mappingOnly === true).length,
    details: {
      fixtureCount: matches.length,
      oddsAvailableCount,
      bookmakerIdsObserved: [...bookmakerIds].sort(),
      marketIdsObserved: [...marketIds].sort(),
      liveEventCount: matches.filter((match) => ['inprogress', 'live'].includes(String(match?.status).toLowerCase())).length,
      prematchEventCount: matches.filter((match) => ['notstarted', 'pending', 'scheduled', 'upcoming'].includes(String(match?.status).toLowerCase())).length,
      quoteTimestamps: [...new Set(quotes.map((quote) => quote.sourceTimestamp).filter(Number.isFinite))].sort((a, b) => a - b)
    }
  };
}

/** Performs one read-only API-Sport discovery request without attaching the provider to production. */
export async function probeApiSportAccess({
  apiKey = '',
  bookmakers = ['betboom', 'melbet', 'pari', 'marathon'],
  fetchImpl = fetch,
  timeoutMs = 8_000,
  now = Date.now
} = {}) {
  const credentialPresent = Boolean(String(apiKey).trim());
  const startedAt = now();
  const result = baseResult({ credentialPresent, checkedAt: startedAt });
  if (!credentialPresent) return result;
  const complete = () => {
    result.responseLatencyMs = Math.max(0, now() - startedAt);
    return result;
  };

  const normalizedBookmakers = [...new Set(bookmakers.map((value) => String(value).trim().toLowerCase()).filter(Boolean))];
  const url = new URL(API_SPORT_PATH, API_SPORT_ORIGIN);
  url.searchParams.set('date', new Date(startedAt).toISOString().slice(0, 10));
  url.searchParams.set('with_bk_odds', 'true');
  if (normalizedBookmakers.length) url.searchParams.set('bookmaker_ids', normalizedBookmakers.join(','));
  url.searchParams.set('limit', '500');

  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: apiKey },
      signal: AbortSignal.timeout(timeoutMs)
    });
    result.httpStatus = Number(response.status);
    result.authStatus = classifyHttpStatus(result.httpStatus);
    result.authenticated = result.authStatus === 'AUTH_OK';
    result.status = result.authStatus;

    let payload;
    try {
      payload = await response.json();
    } catch {
      if (response.ok) {
        result.status = 'MALFORMED_RESPONSE';
        result.connected = false;
        result.errorCode = 'MALFORMED_JSON';
        result.lastError = 'API-Sport returned malformed JSON.';
        return complete();
      }
      payload = {};
    }

    if (!response.ok) {
      result.errorCode = result.authStatus;
      result.lastError = responseMessage(payload, result.httpStatus, [apiKey]);
      return complete();
    }

    const matches = arrayPayload(payload);
    if (!matches) {
      result.status = 'MALFORMED_RESPONSE';
      result.connected = false;
      result.errorCode = 'MALFORMED_SCHEMA';
      result.lastError = 'API-Sport response does not contain a match list.';
      return complete();
    }
    Object.assign(result, summarizeApiSport(matches, normalizedBookmakers, startedAt));
    result.connected = true;
    return complete();
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    result.authStatus = timeout ? 'TIMEOUT' : 'NETWORK_ERROR';
    result.status = result.authStatus;
    result.errorCode = result.authStatus;
    result.lastError = redactProviderSecrets(error?.message ?? error ?? 'Provider request failed.', [apiKey]).slice(0, 500);
    return complete();
  }
}

/** Parses discovery only; no ODDSCORP endpoint is contacted or attached to production. */
export function parseBookmakerDiscoveryResponse(payload) {
  const rows = Array.isArray(payload) ? payload : payload?.bookmakers ?? payload?.data;
  if (!Array.isArray(rows)) return [];
  const discovered = new Map();
  for (const row of rows) {
    const id = row?.id ?? row?.bookmakerId ?? row?.bookmaker_id ?? row?.key;
    if (id === undefined || id === null || String(id).trim() === '') continue;
    const normalizedId = String(id);
    if (!discovered.has(normalizedId)) discovered.set(normalizedId, {
      id: normalizedId,
      name: String(row?.name ?? row?.title ?? row?.label ?? normalizedId)
    });
  }
  return [...discovered.values()];
}
