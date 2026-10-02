const SECRET_KEY = /(?:authorization|api.?key|secret|passphrase|private.?key|token|cookie)/i;

export function sanitizeHealthText(value) {
  return String(value ?? '')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/[?&](token|key|api_key|apikey|auth_key)=[^&\s]+/gi, '$1=[redacted]')
    .replace(/\b(authorization)\s*[:=]\s*(?:bearer\s+)?\S+/gi, '$1=[redacted]')
    .replace(/\b(x-api-key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b0x[a-f0-9]{64}\b/gi, '[redacted-secret]')
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, '[redacted-token]')
    .slice(0, 500);
}

function safeValue(value, key = '') {
  if (SECRET_KEY.test(key) && !/(?:credentialPresent|credentialsConfigured)/i.test(key)) return undefined;
  if (typeof value === 'string') return sanitizeHealthText(value);
  if (Array.isArray(value)) return value.map((item) => safeValue(item)).filter((item) => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .map(([childKey, childValue]) => [childKey, safeValue(childValue, childKey)])
    .filter(([, childValue]) => childValue !== undefined));
}

export function serializeBookmakerHealth(status = {}) {
  const allowed = [
    'source', 'configured', 'credentialPresent', 'status', 'statusReason', 'connected', 'transportConnected',
    'transportStatus', 'dataStatus', 'realtime', 'streamSubscribed', 'streamReady', 'streamNeedsResync',
    'bookmaker', 'bookmakers', 'availability', 'bookmakerCoverage', 'quotaBlocked', 'quotaBlockedUntil',
    'nextRetryAt', 'retryAt', 'retryPaused', 'retryInFlight', 'lastError', 'lastErrorClass', 'fixtureCount',
    'eventCount', 'quoteCount', 'quotesFetched', 'lastSuccessAt', 'realtimeMatchCount', 'lastStreamMessageAt',
    'restRequestsSession', 'restRequestsToday', 'restRequestDiagnostics', 'wsFrames', 'wsAcks', 'wsOddsDeltas', 'recentWsOddsDeltaTiming', 'freshnessDiagnostics', 'recentWinnerQuoteObservations', 'rawMarketDiagnostics', 'lastRestSnapshotAt', 'lastWsUpdateAt'
  ];
  return Object.fromEntries(allowed.filter((key) => status[key] !== undefined).map((key) => [key, safeValue(status[key], key)]));
}

export function serializePolymarketHealth(status = {}) {
  const allowed = [
    'source', 'status', 'connected', 'transportConnected', 'transportStatus', 'dataStatus', 'realtime',
    'lastError', 'marketCount', 'orderBookCount', 'freshBookCount', 'staleBookCount', 'lastOrderBookUpdateAt', 'lastOrderBookSourceAt', 'bookRefreshMs', 'marketsSourceDown', 'lastSuccessAt', 'marketsLoadedAt',
    'marketReloadInFlight', 'marketRetryAt', 'streamTransitioning', 'streamTransitionDeadline', 'lastStreamMessageAt', 'reconnectScheduled', 'reconnectAttempts'
  ];
  return Object.fromEntries(allowed.filter((key) => status[key] !== undefined).map((key) => [key, safeValue(status[key], key)]));
}

export function buildHealthServices({ bookmaker, polymarket, trading, notifications, fx, evidenceJournal, storage } = {}) {
  return {
    bookmaker: serializeBookmakerHealth(bookmaker),
    polymarket: serializePolymarketHealth(polymarket),
    trading: safeValue(trading),
    notifications: safeValue(notifications),
    fx: safeValue(fx),
    evidenceJournal: safeValue(evidenceJournal),
    storage: safeValue(storage)
  };
}
