const STATUS_TONES = Object.freeze({
  ONLINE: 'online',
  PAUSED: 'degraded',
  RETRYING: 'degraded',
  CONNECTING: 'degraded',
  DEGRADED: 'degraded',
  OFFLINE: 'offline',
  NOT_CONFIGURED: 'degraded'
});

export function cleanProviderError(value) {
  return String(value ?? '')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/[?&](token|key|api_key|apikey|auth_key)=[^&\s]+/gi, '$1=[redacted]')
    .replace(/\b(authorization)\s*[:=]\s*(?:bearer\s+)?\S+/gi, '$1=[redacted]')
    .replace(/\b(x-api-key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .slice(0, 120);
}

export function sourceName(source = {}) {
  if (source.bookmaker) return source.bookmaker;
  return ({ 'api-sport-rest': 'API-Sport', 'api-sport-websocket': 'API-Sport' })[source.source]
    ?? source.bookmaker ?? source.source ?? 'API-Sport';
}

export function bookmakerProviderModel(source = {}, now = Date.now()) {
  const name = sourceName(source);
  const aggregate = !source.bookmaker && String(source.source ?? '').startsWith('api-sport');
  const reference = source.referenceOnly === true;
  const limited = source.mappingOnly === true;
  const explicitStatus = String(source.status ?? '').toUpperCase();
  const inferredStatus = source.connected === true ? 'ONLINE'
    : source.retryInFlight === true ? 'RETRYING'
      : Number(source.nextRetryAt) > now || source.configured === false ? 'PAUSED' : 'OFFLINE';
  const status = explicitStatus || inferredStatus;
  const tone = reference ? 'reference' : limited ? 'limited' : STATUS_TONES[status] ?? 'offline';
  const quotes = source.actionableQuoteCount ?? source.quoteCount ?? source.quotesFetched;
  const freshQuotes = source.freshQuoteCount ?? source.freshQuotes;
  const detail = status === 'ONLINE'
    ? `${aggregate ? 'aggregate provider · ' : ''}${source.realtime ? 'realtime' : 'snapshot'} · ${source.fixtureCount ?? source.eventsFetched ?? 0} events${Number.isFinite(Number(quotes)) ? ` · ${quotes} quotes` : ''}${Number.isFinite(Number(freshQuotes)) ? ` · ${freshQuotes} fresh` : ''}`
    : status === 'RETRYING' || status === 'CONNECTING'
      ? status.toLowerCase()
      : status === 'PAUSED' && Number(source.nextRetryAt) > now
        ? `retry ${new Date(source.nextRetryAt).toLocaleTimeString('ru-RU')}`
        : cleanProviderError(source.statusReason ?? source.lastError ?? 'not configured');
  const label = reference ? 'REFERENCE' : limited ? 'LIMITED' : status;
  return { name, tone, label, detail, raw: source };
}

export function polymarketProviderModel(source = {}) {
  const connected = source.connected === true;
  const status = String(source.status ?? (connected ? 'ONLINE' : 'OFFLINE')).toUpperCase();
  const dataStatus = source.dataStatus ?? (Number(source.freshBookCount) > 0 ? 'FRESH' : Number(source.marketCount) > 0 ? 'EMPTY' : 'NO_MARKETS');
  return {
    name: 'Polymarket',
    tone: connected ? 'online' : STATUS_TONES[status] ?? 'offline',
    label: connected ? (source.realtime ? 'REALTIME' : status) : status,
    detail: connected
      ? `${source.freshBookCount ?? 0} fresh books · ${dataStatus}`
      : cleanProviderError(source.lastError ?? 'market data unavailable'),
    raw: source
  };
}

export function meaningfulProviderTransition(previous, next) {
  if (!previous || previous === next) return null;
  return `${previous} → ${next}`;
}
