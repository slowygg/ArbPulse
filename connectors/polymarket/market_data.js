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
function sourceTimestamp(value, fallback) { const parsed = numeric(value); return parsed && parsed > 0 ? parsed : fallback; }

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
    id: `${market.id}:${tokenId}`, eventId: String(market.id), sport: String(sport), league: String(league), homeTeam: String(homeTeam), awayTeam: String(awayTeam), startsAt,
    market: String(marketType), outcome: String(outcomes[index]), tokenId: String(tokenId), conditionId: String(market.conditionId), slug: market.slug ?? null, source: 'polymarket-live'
  }));
}

/** Converts CLOB book response fields (`size`) to the neutral (`shares`) shape. */
export function mapClobOrderBook(book, receivedTimestamp = Date.now()) {
  const asks = (Array.isArray(book?.asks) ? book.asks : [])
    .map((level) => ({ price: numeric(level.price), shares: numeric(level.size ?? level.shares) }))
    .filter((level) => level.price !== null && level.price > 0 && level.price < 1 && level.shares !== null && level.shares > 0)
    .sort((a, b) => a.price - b.price);
  return { tokenId: String(book?.asset_id ?? book?.assetId ?? book?.token_id ?? book?.tokenId ?? ''), conditionId: book?.market ?? book?.condition_id ?? null, timestamp: sourceTimestamp(book?.timestamp, receivedTimestamp), receivedTimestamp, processedTimestamp: Date.now(), asks };
}

/** Applies public market-stream events to a token-indexed order-book cache. */
export function applyMarketStreamEvent(cache, event, receivedTimestamp = Date.now()) {
  if (event?.event_type === 'book') {
    const book = mapClobOrderBook(event, receivedTimestamp);
    if (book.tokenId) cache.set(book.tokenId, book);
    return;
  }
  if (event?.event_type !== 'price_change' || !Array.isArray(event.price_changes)) return;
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
  }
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
  constructor({ fetchJson = defaultFetchJson, marketLimit = 100, marketCacheMs = 30_000, bookConcurrency = 4, emptyBookRetryMs = 1_000, bookRefreshMs = 10_000, webSocketFactory = null } = {}) {
    this.fetchJson = fetchJson;
    this.marketLimit = marketLimit;
    this.marketCacheMs = marketCacheMs;
    this.bookConcurrency = bookConcurrency;
    this.emptyBookRetryMs = emptyBookRetryMs;
    this.bookRefreshMs = bookRefreshMs;
    this.webSocketFactory = webSocketFactory;
    this.markets = [];
    this.marketsLoadedAt = 0;
    this.bookCache = new Map();
    this.bookFetchedAt = new Map();
    this.streamSocket = null;
    this.streamTokenSignature = '';
    this.streamConnected = false;
    this.heartbeat = null;
    this.lastError = null;
    this.marketRequest = null;
    this.marketRetryAt = 0;
    this.lastStreamMessageAt = 0;
  }

  async getMarkets({ force = false } = {}) {
    if (this.marketRequest) return this.marketRequest;
    this.marketRequest = this.loadMarkets({ force });
    try { return await this.marketRequest; }
    finally { this.marketRequest = null; }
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
      this.marketRetryAt = Date.now() + 30_000;
      throw error;
    }
    const gammaMarkets = Array.isArray(payload) ? payload : (payload.data ?? payload.markets ?? []);
    this.markets = gammaMarkets.flatMap(mapGammaMarket).filter((market) => market.tokenId);
    this.marketsLoadedAt = now;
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
        return book;
      });
      const rejected = results.find((result) => result.status === 'rejected');
      this.lastError = rejected?.reason?.message ?? null;
      if (force && rejected) throw new Error('Fresh Polymarket book unavailable.');
    }
    if (!force) this.ensureMarketStream(markets);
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

  ensureMarketStream(markets) {
    if (!this.webSocketFactory) return;
    const tokenIds = markets.map((market) => market.tokenId).sort();
    const signature = tokenIds.join(',');
    if (this.streamSocket && this.streamTokenSignature === signature && this.streamSocket.readyState <= 1) return;
    const previous = this.streamSocket;
    this.streamSocket = null;
    this.streamConnected = false;
    if (previous?.readyState <= 1) previous.close();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.streamTokenSignature = signature;
    if (!markets.length) return;
    const socket = this.webSocketFactory('wss://ws-subscriptions-clob.polymarket.com/ws/market');
    this.streamSocket = socket;
    this.streamTokenSignature = signature;
    socket.addEventListener('open', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = true;
      this.lastStreamMessageAt = Date.now();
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
      if (message.data === 'PONG') return;
      try {
        const parsed = JSON.parse(String(message.data));
        for (const event of Array.isArray(parsed) ? parsed : [parsed]) applyMarketStreamEvent(this.bookCache, event, Date.now());
      } catch { /* ignore malformed public frames */ }
    });
    socket.addEventListener('close', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
    });
    socket.addEventListener('error', () => {
      if (this.streamSocket !== socket) return;
      this.streamConnected = false;
      this.lastError = 'Polymarket market WebSocket connection failed.';
    });
  }

  getStatus() {
    const orderBookCount = [...this.bookCache.values()].filter((book) => book.asks.length).length;
    const freshBookCount = [...this.bookCache.values()].filter((book) => book.asks.length && Date.now() - book.receivedTimestamp <= this.bookRefreshMs).length;
    return { source: 'live', connected: this.streamConnected || freshBookCount > 0 || (this.marketsLoadedAt > 0 && Date.now() - this.marketsLoadedAt <= this.marketCacheMs), realtime: this.streamConnected, lastError: this.lastError, marketCount: this.markets.length, orderBookCount, freshBookCount };
  }
}

/** Keeps local development usable when live data is unavailable; its source stays explicit. */
export class MockPolymarketMarketDataConnector {
  constructor() { this.tick = 0; }
  async getMarkets() { return mockMarkets.map((market) => ({ ...market, source: 'polymarket-mock' })); }
  async getOrderBooks() {
    this.tick += 1;
    const now = Date.now();
    return mockMarkets.map((market, index) => {
      const drift = Math.sin(this.tick / 1.7 + index * 2) * 0.006;
      const bestAsk = Number((market.baseAsk + drift).toFixed(4));
      return { ...market, source: 'polymarket-mock', timestamp: now - 30 - index * 11, receivedTimestamp: now - 6, processedTimestamp: now, asks: [{ price: bestAsk, shares: 72 + index * 8 }, { price: Number((bestAsk + 0.0025).toFixed(4)), shares: 95 + index * 15 }, { price: Number((bestAsk + 0.006).toFixed(4)), shares: 180 + index * 20 }] };
    });
  }
  getStatus() { return { source: 'mock', connected: true, lastError: null, marketCount: mockMarkets.length }; }
}
