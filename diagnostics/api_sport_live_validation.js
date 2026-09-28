import { mapApiSportEvent, mapApiSportWinnerQuotes } from '../connectors/bookmakers/api_sport.js';
import { redactProviderSecrets } from './provider_access.js';

const API_ORIGIN = 'https://api.api-sport.ru';
const SUPPORTED_BOOKMAKERS = Object.freeze(['betboom', 'melbet', 'pari', 'marathon']);
const asArray = (value) => Array.isArray(value) ? value : Object.values(value ?? {});
const localized = (value) => typeof value === 'string' ? value : value?.en ?? value?.ru ?? '';

function boundedMetadataKeys(value) {
  if (!value || typeof value !== 'object') return [];
  return Object.keys(value).filter((key) => !/factor|price|limit|stake|amount/i.test(key)).sort().slice(0, 20);
}

function outcomeKey(stake, market, index) {
  return String(stake?.key ?? stake?.stakeKey ?? stake?.code ?? asArray(market?.stakeKeys)[index] ?? localized(stake?.name) ?? 'unknown');
}

function structuralEvidence(matches, maxRecords = 50) {
  const records = [];
  for (const match of matches) {
    for (const [bookmaker, board] of Object.entries(match?.oddsBk ?? {})) {
      if (!SUPPORTED_BOOKMAKERS.includes(bookmaker.toLowerCase())) continue;
      for (const market of asArray(board?.markets)) {
        asArray(market?.stakes).forEach((stake, index) => {
          if (records.length >= maxRecords) return;
          records.push({
            eventId: String(match?.id ?? ''),
            homeTeam: { idPresent: match?.homeTeam?.id !== undefined, name: String(match?.homeTeam?.name ?? '') },
            awayTeam: { idPresent: match?.awayTeam?.id !== undefined, name: String(match?.awayTeam?.name ?? '') },
            bookmaker: bookmaker.toLowerCase(),
            market: String(market?.slug ?? market?.key ?? localized(market?.name) ?? ''),
            outcomeKey: outcomeKey(stake, market, index),
            outcomeMetadataKeys: boundedMetadataKeys(stake),
            explicitParticipantId: Boolean(stake?.teamId ?? stake?.participantId ?? stake?.team?.id ?? stake?.participant?.id),
            explicitParticipantName: Boolean(stake?.teamName ?? stake?.participantName ?? stake?.team?.name ?? stake?.participant?.name),
            timestampPresent: Boolean(stake?.dateUpdateMs ?? stake?.updatedAt ?? board?.updatedAt),
            isBettingActive: board?.isBettingActive ?? null
          });
        });
      }
    }
  }
  return records;
}

export function summarizeApiSportLivePayload(matches = [], observedAt = Date.now()) {
  const normalizedEvents = matches.map(mapApiSportEvent).filter(Boolean);
  const result = {
    eventsFetched: matches.length,
    cs2Count: normalizedEvents.filter((event) => event.discipline === 'cs2').length,
    dota2Count: normalizedEvents.filter((event) => event.discipline === 'dota2').length,
    liveCount: normalizedEvents.filter((event) => event.phase === 'live').length,
    prematchCount: normalizedEvents.filter((event) => event.phase === 'prematch').length,
    bookmakers: {},
    structuralEvidence: structuralEvidence(matches)
  };
  for (const bookmaker of SUPPORTED_BOOKMAKERS) {
    const providerMatches = matches.filter((match) => match?.oddsBk?.[bookmaker] || match?.hasBkOdds?.[bookmaker]);
    const quotes = matches.flatMap((match) => mapApiSportWinnerQuotes(match, { bookmakers: [bookmaker], observedAt }));
    const evidence = result.structuralEvidence.filter((record) => record.bookmaker === bookmaker);
    result.bookmakers[bookmaker] = {
      events: providerMatches.length,
      quotes: quotes.length,
      oddsBkObserved: providerMatches.some((match) => Boolean(match?.oddsBk?.[bookmaker])),
      marketSlugsObserved: [...new Set(evidence.map((record) => record.market).filter(Boolean))].sort(),
      outcomeKeysObserved: [...new Set(evidence.map((record) => record.outcomeKey).filter(Boolean))].sort(),
      explicitParticipantIdentityObserved: evidence.some((record) => record.explicitParticipantId || record.explicitParticipantName),
      timestampsObserved: evidence.some((record) => record.timestampPresent),
      activeBoards: evidence.filter((record) => record.isBettingActive === true).length
    };
  }
  return result;
}

/**
 * Bounded, read-only REST validation for use only after an API-Sport subscription
 * is intentionally supplied. It never starts ArbPulse, changes settings, opens a
 * trading connection, or performs more than `maxRequests` requests (hard-capped at 2).
 */
export async function runApiSportLiveValidation({
  apiKey = '', fetchImpl = fetch, now = Date.now, maxRequests = 2, timeoutMs = 8_000
} = {}) {
  const credentialPresent = Boolean(String(apiKey).trim());
  const requestLimit = Math.min(2, Math.max(1, Number(maxRequests) || 1));
  const output = {
    provider: 'API-Sport', readOnly: true, credentialPresent, authStatus: credentialPresent ? 'UNKNOWN' : 'NOT_CONFIGURED',
    networkRequests: 0, requestLimit, httpStatuses: [], eventsFetched: 0, cs2Count: 0, dota2Count: 0,
    liveCount: 0, prematchCount: 0, bookmakers: Object.fromEntries(SUPPORTED_BOOKMAKERS.map((bookmaker) => [bookmaker, {
      events: 0, quotes: 0, oddsBkObserved: false, marketSlugsObserved: [], outcomeKeysObserved: [],
      explicitParticipantIdentityObserved: false, timestampsObserved: false, activeBoards: 0
    }])), structuralEvidence: [], errorCode: credentialPresent ? null : 'MISSING_CREDENTIAL', lastError: null
  };
  if (!credentialPresent) return output;

  const matches = [];
  for (let offset = 0; offset < requestLimit; offset += 1) {
    const date = new Date(now() + offset * 86_400_000).toISOString().slice(0, 10);
    const url = new URL('/v2/esports/matches', API_ORIGIN);
    url.searchParams.set('date', date);
    url.searchParams.set('with_bk_odds', 'true');
    url.searchParams.set('bookmaker_ids', SUPPORTED_BOOKMAKERS.join(','));
    url.searchParams.set('limit', '500');
    try {
      output.networkRequests += 1;
      const response = await fetchImpl(url.toString(), {
        method: 'GET', headers: { Accept: 'application/json', Authorization: apiKey }, signal: AbortSignal.timeout(timeoutMs)
      });
      output.httpStatuses.push(Number(response.status));
      if (!response.ok) {
        output.authStatus = response.status === 401 ? 'AUTH_REJECTED' : response.status === 403 ? 'ENTITLEMENT_OR_FORBIDDEN'
          : response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
        output.errorCode = output.authStatus;
        break;
      }
      output.authStatus = 'AUTH_OK';
      const payload = await response.json();
      const batch = Array.isArray(payload) ? payload : payload?.matches ?? payload?.data;
      if (!Array.isArray(batch)) throw new Error('API-Sport response does not contain a match list.');
      matches.push(...batch);
    } catch (error) {
      output.authStatus = error?.name === 'TimeoutError' ? 'TIMEOUT' : 'PROVIDER_ERROR';
      output.errorCode = output.authStatus;
      output.lastError = redactProviderSecrets(error?.message ?? error, [apiKey]).slice(0, 300);
      break;
    }
  }
  Object.assign(output, summarizeApiSportLivePayload(matches, now()));
  return output;
}

export { SUPPORTED_BOOKMAKERS };
