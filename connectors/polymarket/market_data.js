import { matchEvents } from '../../matching/event_matcher.js';

const GAMMA_API = 'https://gamma-api.polymarket.com';
const CLOB_API = 'https://clob.polymarket.com';

const mockMarkets = [
  { id: 'pm-spirit-navi', sport: 'esports', league: 'cs2', homeTeam: 'Spirit', awayTeam: 'Natus Vincere', startsAt: '2026-09-22T18:00:00.000Z', market: 'match winner', outcome: 'Natus Vincere', tokenId: 'mock-token-navi', baseAsk: 0.342 },
  { id: 'pm-g2-vitality', sport: 'esports', league: 'cs2', homeTeam: 'G2 Esports', awayTeam: 'Team Vitality', startsAt: '2026-09-22T19:00:00.000Z', market: 'moneyline', outcome: 'Team Vitality', tokenId: 'mock-token-vitality', baseAsk: 0.305 },
  { id: 'pm-spirit-falcons', sport: 'esports', league: 'dota 2', homeTeam: 'Spirit', awayTeam: 'Team Falcons', startsAt: '2026-09-22T20:00:00.000Z', market: 'winner', outcome: 'Team Falcons', tokenId: 'mock-token-falcons', baseAsk: 0.374 }
];

function parseList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; }
  catch { return value.split(',').map((item) => item.trim()).filter(Boolean); }
}

function numeric(value) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
function sourceTimestamp(value, fallback = null) { const parsed = numeric(value); return parsed && parsed > 0 ? parsed : fallback; }

/** Converts a Gamma API market into one neutral record per tradable outcome token. */
export function mapGammaMarket(market) {
  const outcomes = parseList(market.outcomes);
  const tokenIds = parseList(market.clobTokenIds ?? market.clob_token_ids);
  if (!market?.id || !market?.conditionId || outcomes.length !== tokenIds.length || outcomes.length !== 2
    || market.closed === true || market.active === false || market.acceptingOrders === false) return [];
  const sports = market.sports ?? {};
  const event = market.event ?? market.events?.[0] ?? {};
  const homeTeam = sports.homeTeam ?? sports.home_team ?? event.homeTeam ?? event.home_team ?? market.homeTeam ?? outcomes[0] ?? '';
  const awayTeam = sports.awayTeam ?? sports.away_team ?? event.awayTeam ?? event.away_team ?? market.awayTeam ?? outcomes[1] ?? '';
  const sport = sports.sport ?? event.sport ?? market.sport ?? 'unknown';
  const league = sports.league ?? sports.leagueAbbreviation ?? event.league ?? market.league ?? event.title?.split(':')[0] ?? 'unknown';
  const startsAt = market.gameStartTime ?? market.game_start_time ?? event.gameStartTime ?? market.startDate ?? market.endDate ?? new Date().toISOString();
  const marketType = market.sportsMarketType ?? market.sports_market_type ?? market.marketType ?? 'winner';
  return tokenIds.map((tokenId, index) => ({
    id: `${market.id}:${tokenId}`, eventId: String(event.id ?? market.id), marketId: String(market.id),
    eventIdentitySource: event.id ? 'GAMMA_EVENT_ID' : 'LEGACY_MARKET_ID',
    sport: String(sport), league: String(league), homeTeam: String(homeTeam), awayTeam: String(awayTeam), startsAt,
    market: String(marketType), outcome: String(outcomes[index]), tokenId: String(tokenId), conditionId: String(market.conditionId), slug: market.slug ?? null, source: 'polymarket-live'
  }));
}

/** Converts CLOB book response fields (`size`) to the neutral (`shares`) shape. */
export function mapClobOrderBook(book, receivedTimestamp = Date.now()) {
  const asks = (Array.isArray(book?.asks) ? book.asks : [])
    .map((level) => ({ price: numeric(level.price), shares: numeric(level.size ?? level.shares) }))
    .filter((level) => level.price !== null && level.price > 0 && level.price < 1 && level.shares !== null && level.shares > 0)
    .sort((a, b) => a.price - b.price);
  return { tokenId: String(book?.asset_id ?? book?.assetId ?? book?.token_id ?? book?.tokenId ?? ''), conditionId: book?.market ?? book?.condition_id ?? null, timestamp: sourceTimestamp(book?.timestamp), receivedTimestamp, processedTimestamp: Date.now(), asks };
}

/** Applies public market-stream events to a token-indexed order-book cache. */
export function applyMarketStreamEvent(cache, event, receivedTimestamp = Date.now()) {
  const changed = [];
  if (event?.event_type === 'book') {
    const book = mapClobOrderBook(event, receivedTimestamp);
    if (book.tokenId) {
      cache.set(book.tokenId, book);
      changed.push({ tokenId: book.tokenId, sourceTimestamp: book.timestamp, receivedAt: receivedTimestamp });
    }
    return changed;
  }
  if (event?.event_type !== 'price_change' || !Array.isArray(event.price_changes)) return changed;
  for (const change of event.price_changes) {
    const tokenId = String(change.asset_id ?? '');
    if (!tokenId) continue;
    const existing = cache.get(tokenId);
    // A delta is not a complete book. Wait for a REST or stream snapshot first.
    if (!existing) continue;
    const side = String(change.side).toUpperCase();
    if (!['BUY', 'SELL'].includes(side)) continue;
    const levels = new Map(existing.asks.map((level) => [level.price, level.shares]));
    const price = numeric(change.price);
    const shares = numeric(change.size);
    if (price === null || price <= 0 || price >= 1 || shares === null || shares < 0) continue;
    if (side === 'SELL') {
      if (shares === 0) levels.delete(price); else levels.set(price, shares);
    }
    cache.set(tokenId, {
      ...existing,
      timestamp: sourceTimestamp(event.timestamp, existing.timestamp),
      receivedTimestamp,
      processedTimestamp: Date.now(),
      asks: [...levels].map(([levelPrice, levelShares]) => ({ price: levelPrice, shares: levelShares })).sort((a, b) => a.price - b.price)
    });
    changed.push({ tokenId, sourceTimestamp: sourceTimestamp(event.timestamp, existing.timestamp), receivedAt: receivedTimestamp });
  }
  return changed;
}

async function defaultFetchJson(url) {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`Polymarket returned HTTP ${response.status} for ${url}`);
  return response.json();
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = { status: 'fulfilled', value: await mapper(items[index]) }; }
      catch (reason) { results[index] = { status: 'rejected', reason }; }
    }
  });
  await Promise.all(workers);
  return results;
}

/** Public Gamma/CLOB adapter. It never uses a wallet, API key, cookie, or trading endpoint. */
export class PolymarketPublicMarketDataConnector {
  constructor({ fetchJson = defaultFetchJson, marketLimit = 100, marketCacheMs = 30_000, bookConcurrency = 4, emptyBookRetryMs = 1_000, bookRefreshMs = 10_000, streamReplacementTimeoutMs = 10_000, reconnectBaseMs = 500, webSocketFactory = null, onOrderBookUpdate = null } = {}) {
    this.fetchJson = fetchJson;
    this.marketLimit = marketLimit;
    this.marketCacheMs = marketCacheMs;
    this.bookConcurrency = bookConcurrency;
    this.emptyBookRetryMs = emptyBookRetryMs;
    this.bookRefreshMs = bookRefreshMs;
    this.webSocketFactory = webSocketFactory;
    this.markets = [];
    this.marketsLoadedAt = 0;
    this.marketsSourceDown = false;
    this.bookCache = new Map();
    this.bookFetchedAt = new Map();
    this.streamSocket = null;
    this.streamTokenSignature = '';
    this.streamConnected = false;
    this.streamReplacementTimeoutMs = streamReplacementTimeoutMs;
    this.streamTransitioning = false;
    this.streamTransitionDeadline = 0;
    this.heartbeat = null;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectAttempts = 0;
    this.streamMarkets = [];
    this.stopped = false;
    this.lastError = null;
    this.marketRequest = null;
    this.marketRetryAt = 0;
    this.lastStreamMessageAt = 0;
    this.lastSuccessAt = 0;
    this.onOrderBookUpdate = typeof onOrderBookUpdate === 'function' ? onOrderBookUpdate : null;
  }

  async getMarkets({ force = false } = {}) {
    if (this.marketRequest) return this.marketRequest;
    this.marketRequest = this.loadMarkets({ force });
    try { return await this.marketRequest; }
    finally { this.marketRequest = null; }
  }

  /** Returns the last discovered market index only; never performs network I/O. */
  getCachedMarkets() {
    return this.markets.map((market) => ({ ...market }));
  }

  async loadMarkets({ force = false } = {}) {
    const now = Date.now();
    if (now < this.marketRetryAt || (!force && this.marketsLoadedAt && now - this.marketsLoadedAt < this.marketCacheMs)) return this.markets.map((market) => ({ ...market }));
    const url = new URL('/markets', GAMMA_API);
    url.searchParams.set('tag_id', '64');
    url.searchParams.set('closed', 'false');
    url.searchParams.set('limit', String(this.marketLimit));
    url.searchParams.set('sports_market_types', 'moneyline');
    url.searchParams.set('order', 'gameStartTime');
    url.searchParams.set('ascending', 'true');
    url.searchParams.set('end_date_min', new Date(now).toISOString());
    let payload;
    try { payload = await this.fetchJson(url.toString()); }
    catch (error) {
      this.lastError = error.message;
      this.marketsSourceDown = true;
      this.marketRetryAt = Date.now() + 30_000;
      throw error;
    }
    const gammaMarkets = Array.isArray(payload) ? payload : (payload.data ?? payload.markets ?? []);
    this.markets = gammaMarkets.flatMap(mapGammaMarket).filter((market) => market.tokenId);
    this.marketsLoadedAt = now;
    this.lastSuccessAt = now;
    this.marketsSourceDown = false;
    this.lastError = null;
    return this.markets.map((market) => ({ ...market }));
  }

  async getOrderBooks({ events, tokenIds, force = false } = {}) {
    if (events?.length === 0 || tokenIds?.length === 0) {
      if (!force) this.ensureMarketStream([]);
      return [];
    }
    const discoveredMarkets = await this.getMarkets();
    const matchedMarkets = events
      ? discoveredMarkets.filter((market) => events.some((event) => matchEvents(event, market)))
      : discoveredMarkets;
    const markets = tokenIds ? matchedMarkets.filter((market) => tokenIds.includes(market.tokenId)) : matchedMarkets;
    if (force && tokenIds?.some((tokenId) => !markets.some((market) => market.tokenId === tokenId))) throw new Error('Requested Polymarket token is no longer available.');
    // REST depth bootstrap must not delay the stream handshake/recovery.
    if (!force) this.ensureMarketStream(markets);
    const now = Date.now();
    const refreshTargets = markets.filter((market) => {
      const cached = this.bookCache.get(market.tokenId);
      const lastFetch = this.bookFetchedAt.get(market.tokenId) ?? 0;
      const retryMs = cached?.asks.length ? this.bookRefreshMs : this.emptyBookRetryMs;
      return force || (now - lastFetch >= retryMs && (!cached?.asks.length || now - cached.receivedTimestamp >= this.bookRefreshMs));
    });
    if (refreshTargets.length) {
      const results = await mapWithConcurrency(refreshTargets, this.bookConcurrency, async (market) => {
        this.bookFetchedAt.set(market.tokenId, now);
        const url = new URL('/book', CLOB_API);
        url.searchParams.set('token_id', market.tokenId);
        const book = mapClobOrderBook(await this.fetchJson(url.toString()), Date.now());
        if (book.tokenId !== market.tokenId) throw new Error('CLOB book token does not match the requested token.');
        this.bookCache.set(market.tokenId, book);
        this.lastSuccessAt = Date.now();
        return book;
      });
      const rejected = results.find((result) => result.status === 'rejected');
      this.lastError = rejected?.reason?.message ?? null;
      if (force && rejected) throw new Error('Fresh Polymarket book unavailable.');
    }
    return markets.flatMap((market) => {
      const book = this.bookCache.get(market.tokenId);
      return book?.asks.length ? [{
        ...market,
        ...book,
        id: market.id,
        tokenId: market.tokenId,
        sourceTimestamp: book.timestamp,
        timestamp: book.receivedTimestamp,
        receivedTimestamp: book.receivedTimestamp
      }] : [];
    });
  }

  /** True while the market stream socket is open, or while a planned socket replacement is still within its grace window. */
  isTransportConnected() {
    if (this.streamConnected) return true;
    return this.streamTransitioning && Date.now() < this.streamTransitionDeadline;
  }

  ensureMarketStream(markets) {
    if (!this.webSocketFactory || this.stopped) return;
    this.streamMarkets = markets;
    const tokenIds = markets.map((market) => market.tokenId).sort();
    const signature = tokenIds.join(',');
    // A replacement socket that never opens inside the grace window must fall back to OFFLINE.
    const transitionStale = this.streamTransitioning && Date.now() >= this.streamTransitionDeadline;
    const socketUsable = Boolean(this.streamSocket) && this.streamTokenSignature === signature
      && this.streamSocket.readyState <= 1 && (this.streamSocket.readyState === 1 || !transitionStale);
    if (socketUsable) return;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = null;
    clearTimeout(this.connectTimer); this.connectTimer = null;
    const previous = this.streamSocket;
    // Only a rotation of an already healthy stream keeps the reported status stable;
    // reconnecting after a real outage must stay visible as OFFLINE until the socket opens.
    const keepStatusStable = this.isTransportConnected();
    this.streamSocket = null;
    this.streamConnected = false;
    this.streamTransitioning = false;
    this.streamTransitionDeadline = 0;
    if (previous?.readyState <= 1) previous.close();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.streamTokenSignature = signature;
    if (!markets.length) return;
    if (keepStatusStable) {
      this.streamTransitioning = true;
      this.streamTransitionDeadline = Date.now() + this.streamReplacementTimeoutMs;
    }
    let socket;
    try { socket = this.webSocketFactory('wss://ws-subscriptions-clob.polymarket.com/ws/market'); }
    catch (error) { this.lastError = error.message; this.scheduleReconnect(); return; }
    this.streamSocket = socket;
    this.connectTimer = setTimeout(() => {
      if (this.streamSocket !== socket || this.streamConnected) return;
      this.streamSocket = null; this.streamTransitioning = false;
      this.lastError = 'Polymarket stream handshake timed out.';
      socket.close(); this.scheduleReconnect();
    }, this.streamReplacementTimeoutMs);
    this.connectTimer.unref?.();
    socket.addEventListener('open', () => {
      if (this.streamSocket !== socket) return;
      clearTimeout(this.connectTimer); this.connectTimer = null;
      this.reconnectAttempts = 0;
      this.streamConnected = true;
      this.streamTransitioning = false;
      this.streamTransitionDeadline = 0;
      this.lastStreamMessageAt = Date.now();
      this.lastSuccessAt = this.lastStreamMessageAt;
      this.lastError = null;
      socket.send(JSON.stringify({ assets_ids: tokenIds, type: 'market', custom_feature_enabled: true }));
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastStreamMessageAt > 30_000) {
          this.streamConnected = false;
          socket.close();
        } else if (socket.readyState === 1) socket.send('PING');
      }, 10_000);
      this.heartbeat.unref?.();
    });
    socket.addEventListener('message', (message) => {
      if (this.streamSocket !== socket) return;
      this.lastStreamMessageAt = Date.now();
      this.lastSuccessAt = this.lastStreamMessageAt;
      if (message.data === 'PONG') return;
      try {
        const parsed = JSON.parse(String(message.data));
        const receivedAt = Date.now();
        const changes = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((event) => applyMarketStreamEvent(this.bookCache, event, receivedAt));
        if (changes.length) {
          try { this.onOrderBookUpdate?.({ source: 'polymarket', receivedAt, changes }); } catch { /* Hot-path observers are failure-isolated. */ }
        }
      } catch { /* ignore malformed public frames */ }
    });
    socket.addEventListener('close', () => {
      if (this.streamSocket !== socket) return;
      // Real close (not a planned swap: a swapped-out socket is detached before close) -> OFFLINE.
      this.streamConnected = false;
      this.streamTransitioning = false;
      this.streamTransitionDeadline = 0;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      clearTimeout(this.connectTimer); this.connectTimer = null;
      this.scheduleReconnect();
    });
    socket.addEventListener('error', () => {
      if (this.streamSocket !== socket) return;
      // A failed replacement socket also ends the grace window so status becomes OFFLINE.
      this.streamSocket = null;
      this.streamConnected = false;
      this.streamTransitioning = false;
      this.streamTransitionDeadline = 0;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.lastError = 'Polymarket market WebSocket connection failed.';
      clearTimeout(this.connectTimer); this.connectTimer = null;
      if (socket.readyState <= 1) socket.close();
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.stopped || !this.streamMarkets.length || this.reconnectTimer) return;
    const delay = Math.min(5000, this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts++, 4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureMarketStream(this.streamMarkets);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  stopRealtime() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer); clearTimeout(this.connectTimer); clearInterval(this.heartbeat);
    this.reconnectTimer = this.connectTimer = this.heartbeat = null;
    const socket = this.streamSocket; this.streamSocket = null;
    this.streamConnected = false; this.streamTransitioning = false;
    if (socket?.readyState <= 1) socket.close();
  }

  getStatus() {
    const orderBookCount = [...this.bookCache.values()].filter((book) => book.asks.length).length;
    const now = Date.now();
    const freshBookCount = [...this.bookCache.values()].filter((book) => book.asks.length
      && Number.isFinite(book.timestamp) && book.timestamp > 0 && book.timestamp <= now
      && now - book.timestamp <= this.bookRefreshMs).length;
    const staleBookCount = Math.max(0, orderBookCount - freshBookCount);
    const lastOrderBookUpdateAt = Math.max(0, ...[...this.bookCache.values()].map((book) => Number(book.receivedTimestamp) || 0));
    const lastOrderBookSourceAt = Math.max(0, ...[...this.bookCache.values()].map((book) => Number(book.timestamp) || 0));
    const transportConnected = this.isTransportConnected();
    // Fresh REST books only stand in for status while no market stream is expected.
    // Once a WebSocket transport is in play it alone decides ONLINE/OFFLINE, so a real
    // disconnect stays visible and a planned socket swap never flips to OFFLINE.
    const streamExpected = Boolean(this.webSocketFactory) && Boolean(this.streamTokenSignature);
    // Market data is healthy while fresh REST books exist or the last Gamma reload succeeded
    // recently / is in flight. The cache TTL alone must not read as an outage during a routine
    // reload; a failed reload does, so real source failures stay visible as OFFLINE.
    const marketSourceHealthy = this.marketsLoadedAt > 0 && (Boolean(this.marketRequest) || now - this.marketsLoadedAt <= this.marketCacheMs * 2);
    const dataFresh = (freshBookCount > 0 || marketSourceHealthy) && !this.marketsSourceDown;
    const connected = transportConnected || (dataFresh && !streamExpected);
    const dataStatus = this.marketsSourceDown ? 'SOURCE_DOWN'
      : freshBookCount > 0 ? 'FRESH'
        : orderBookCount > 0 ? 'STALE'
          : this.markets.length > 0 ? 'EMPTY' : marketSourceHealthy ? 'NO_MARKETS' : 'STALE';
    return {
      source: 'live',
      reconnectScheduled: Boolean(this.reconnectTimer),
      reconnectAttempts: this.reconnectAttempts,
      status: connected ? 'ONLINE' : 'OFFLINE',
      connected,
      transportConnected,
      transportStatus: transportConnected ? 'ONLINE' : this.streamTransitioning ? 'REPLACING' : 'OFFLINE',
      dataStatus,
      realtime: transportConnected,
      lastError: this.lastError,
      marketCount: this.markets.length,
      orderBookCount,
      freshBookCount,
      staleBookCount,
      lastOrderBookUpdateAt: lastOrderBookUpdateAt || null,
      lastOrderBookSourceAt: lastOrderBookSourceAt || null,
      bookRefreshMs: this.bookRefreshMs,
      marketsSourceDown: this.marketsSourceDown,
      lastSuccessAt: this.lastSuccessAt || null,
      marketsLoadedAt: this.marketsLoadedAt || null,
      marketReloadInFlight: Boolean(this.marketRequest),
      marketRetryAt: this.marketRetryAt || null,
      streamTransitioning: this.streamTransitioning,
      streamTransitionDeadline: this.streamTransitionDeadline || null,
      lastStreamMessageAt: this.lastStreamMessageAt || null
    };
  }

  /** Returns only the locally cached book; never performs network I/O. */
  getCachedOrderBook(tokenId) {
    const book = this.bookCache.get(String(tokenId));
    return book ? { ...book, asks: book.asks.map((level) => ({ ...level })) } : null;
  }

  /** Returns cached book versions only; this never performs network I/O. */
  getCachedOrderBooks({ tokenIds = [] } = {}) {
    const requested = new Set(tokenIds.map(String));
    return this.markets.filter((market) => requested.has(String(market.tokenId))).flatMap((market) => {
      const book = this.bookCache.get(String(market.tokenId));
      return book?.asks.length ? [{
        ...market,
        ...book,
        id: market.id,
        tokenId: market.tokenId,
        sourceTimestamp: book.timestamp,
        timestamp: book.receivedTimestamp,
        receivedTimestamp: book.receivedTimestamp
      }] : [];
    });
  }
}

/** Keeps local development usable when live data is unavailable; its source stays explicit. */
export class MockPolymarketMarketDataConnector {
  constructor() { this.tick = 0; }
  async getMarkets() { return mockMarkets.map((market) => ({ ...market, source: 'polymarket-mock' })); }
  getCachedMarkets() { return mockMarkets.map((market) => ({ ...market, source: 'polymarket-mock' })); }
  async getOrderBooks() {
    this.tick += 1;
    const now = Date.now();
    return mockMarkets.map((market, index) => {
      const drift = Math.sin(this.tick / 1.7 + index * 2) * 0.006;
      const bestAsk = Number((market.baseAsk + drift).toFixed(4));
      return { ...market, source: 'polymarket-mock', timestamp: now - 30 - index * 11, receivedTimestamp: now - 6, processedTimestamp: now, asks: [{ price: bestAsk, shares: 72 + index * 8 }, { price: Number((bestAsk + 0.0025).toFixed(4)), shares: 95 + index * 15 }, { price: Number((bestAsk + 0.006).toFixed(4)), shares: 180 + index * 20 }] };
    });
  }
  getCachedOrderBook() { return null; }
  getCachedOrderBooks() { return []; }
  getStatus() { return { source: 'mock', connected: true, lastError: null, marketCount: mockMarkets.length }; }
}
