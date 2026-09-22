import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

loadDotEnv();

const [{ settings, publicSettings }, { openDatabase }, { Repository }, { MockBetBoomConnector }, { PolymarketPublicMarketDataConnector, MockPolymarketMarketDataConnector }, { OpportunityDetector }, { ExecutionEngine }] = await Promise.all([
  import('../config/settings.js'),
  import('../storage/database.js'),
  import('../storage/repositories.js'),
  import('../connectors/bookmakers/mock_betboom.js'),
  import('../connectors/polymarket/market_data.js'),
  import('../opportunities/detector.js'),
  import('../execution/engine.js')
]);

const database = openDatabase();
const repository = new Repository(database);
const bookmakerConnector = new MockBetBoomConnector();
const polymarketConnector = settings.polymarketMode === 'live'
  ? new PolymarketPublicMarketDataConnector({ marketLimit: settings.polymarketMarketLimit, webSocketFactory: (url) => new WebSocket(url) })
  : new MockPolymarketMarketDataConnector();
const detector = new OpportunityDetector({ bookmakerConnector, polymarketConnector, repository, getSettings: () => settings });
const executionEngine = new ExecutionEngine({ detector, repository, getSettings: () => settings });
const wsClients = new Set();
const publicDirectory = resolve('web');
let refreshInFlight = false;

async function refreshAndBroadcast() {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    const opportunities = await detector.refresh();
    executionEngine.advancePaperExecutions();
    broadcast({ type: 'opportunities', data: { opportunities, stats: getStats(opportunities), generatedAt: Date.now() } });
    broadcast({ type: 'executions', data: repository.listExecutions() });
  } catch (error) {
    console.error('Live refresh failed:', error);
    broadcast({ type: 'error', data: { message: 'Live refresh failed.' } });
  } finally {
    refreshInFlight = false;
  }
}

function getStats(opportunities = detector.list()) {
  const active = opportunities.filter((item) => item.lifecycleStatus !== 'DISAPPEARED');
  const executable = active.filter((item) => item.status === 'EXECUTABLE');
  const lifecycle = Object.fromEntries(['NEW', 'ACTIVE', 'UPDATED'].map((status) => [status.toLowerCase(), active.filter((item) => item.lifecycleStatus === status).length]));
  return {
    opportunities: active.length,
    executable: executable.length,
    lifecycle,
    peakExecutableEdge: active.reduce((peak, item) => Math.max(peak, item.peakEdge ?? 0), 0),
    averageLifetimeMs: active.length
      ? active.reduce((total, item) => total + (item.lifetimeMs ?? 0), 0) / active.length
      : 0,
    connected: { bookmaker: true, polymarket: polymarketConnector.getStatus?.().connected ?? false },
    sources: { bookmaker: 'mock', polymarket: polymarketConnector.getStatus?.().source ?? 'unknown' },
    paperPnlRub: repository.listExecutions()
      .filter((item) => item.status === 'FILLED')
      .reduce((total, item) => total + (item.realizedPnlRub ?? 0), 0)
  };
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(request, response, url);
      return;
    }
    serveStatic(response, url.pathname);
  } catch (error) {
    console.error('Request failed:', error);
    json(response, 500, { error: 'INTERNAL_ERROR', message: 'Unexpected server error.' });
  }
});

server.on('upgrade', (request, socket) => {
  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
  if (url.pathname !== '/ws/opportunities' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const key = request.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', ''
  ].join('\r\n'));
  wsClients.add(socket);
  socket.on('close', () => wsClients.delete(socket));
  socket.on('error', () => wsClients.delete(socket));
  socket.on('data', () => {});
  sendWebSocket(socket, { type: 'opportunities', data: { opportunities: detector.list(), stats: getStats(), generatedAt: Date.now() } });
});

async function handleApi(request, response, url) {
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/api/health') {
    json(response, 200, { status: 'ok', mode: settings.paperMode ? 'paper' : 'read-only', services: { bookmaker: 'connected', polymarket: polymarketConnector.getStatus?.() ?? { source: 'unknown', connected: false } }, now: Date.now() });
    return;
  }
  if (request.method === 'GET' && pathname === '/api/settings') return json(response, 200, publicSettings(settings));
  if (request.method === 'PUT' && pathname === '/api/settings') {
    const payload = await readJson(request);
    updateSettings(payload);
    await refreshAndBroadcast();
    return json(response, 200, publicSettings(settings));
  }
  if (request.method === 'GET' && pathname === '/api/events') {
    const [bookmaker, polymarket] = await Promise.all([bookmakerConnector.getEvents(), polymarketConnector.getMarkets()]);
    return json(response, 200, { bookmaker, polymarket });
  }
  if (request.method === 'GET' && pathname === '/api/markets') return json(response, 200, await polymarketConnector.getMarkets());
  if (request.method === 'GET' && pathname === '/api/quotes') {
    return json(response, 200, detector.list().map((item) => ({ id: item.id, bookmaker: item.bookmaker, polymarket: item.polymarket, quoteAgeMs: item.quoteAgeMs })));
  }
  if (request.method === 'GET' && pathname === '/api/opportunities') {
    const opportunities = detector.list({ includeDisappeared: url.searchParams.get('includeDisappeared') === 'true' });
    return json(response, 200, { opportunities, stats: getStats(opportunities) });
  }
  const opportunityMatch = pathname.match(/^\/api\/opportunities\/([^/]+)$/);
  if (request.method === 'GET' && opportunityMatch) {
    const opportunity = detector.get(decodeURIComponent(opportunityMatch[1]));
    return opportunity ? json(response, 200, opportunity) : json(response, 404, { error: 'NOT_FOUND' });
  }
  if (request.method === 'POST' && pathname === '/api/execution/prepare') {
    const payload = await readJson(request);
    const result = await executionEngine.prepare(payload.opportunityId);
    return result.error ? json(response, 409, result) : json(response, 201, result);
  }
  const confirmationMatch = pathname.match(/^\/api\/execution\/([^/]+)\/confirm$/);
  if (request.method === 'POST' && confirmationMatch) {
    const result = await executionEngine.confirm(decodeURIComponent(confirmationMatch[1]));
    return result.error ? json(response, 409, result) : json(response, 200, result);
  }
  const executionMatch = pathname.match(/^\/api\/execution\/([^/]+)$/);
  if (request.method === 'GET' && executionMatch) {
    const execution = repository.getExecution(decodeURIComponent(executionMatch[1]));
    return execution ? json(response, 200, execution) : json(response, 404, { error: 'NOT_FOUND' });
  }
  if (request.method === 'GET' && pathname === '/api/history') return json(response, 200, repository.listExecutions());
  json(response, 404, { error: 'NOT_FOUND' });
}

function updateSettings(payload) {
  const numericKeys = ['bankRub', 'minExecutableEdge', 'minPotentialProfitRub', 'minExecutableStakeRub', 'maxQuoteAgeMs', 'maxBankPerOpportunityRub', 'maxSingleOrderRub', 'usdcRubRate'];
  for (const key of numericKeys) {
    if (!(key in payload)) continue;
    const value = Number(payload[key]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid setting: ${key}`);
    settings[key] = value;
  }
}

function readJson(request) {
  return new Promise((resolvePromise, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100_000) reject(new Error('Request body too large.'));
    });
    request.on('end', () => {
      if (!body) return resolvePromise({});
      try { resolvePromise(JSON.parse(body)); } catch { reject(new Error('Invalid JSON.')); }
    });
    request.on('error', reject);
  });
}

function json(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(payload));
}

function serveStatic(response, rawPath) {
  const requestPath = rawPath === '/' ? '/index.html' : decodeURIComponent(rawPath);
  const file = resolve(publicDirectory, `.${requestPath}`);
  if (!file.startsWith(`${publicDirectory}${sep}`) || !existsSync(file)) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
  createReadStream(file).pipe(response);
}

function broadcast(payload) {
  for (const socket of wsClients) sendWebSocket(socket, payload);
}

function sendWebSocket(socket, payload) {
  if (socket.destroyed) return;
  const message = Buffer.from(JSON.stringify(payload));
  let frame;
  if (message.length < 126) frame = Buffer.concat([Buffer.from([0x81, message.length]), message]);
  else if (message.length <= 65_535) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(message.length);
    frame = Buffer.concat([Buffer.from([0x81, 126]), length, message]);
  } else return;
  socket.write(frame);
}

function loadDotEnv() {
  const file = resolve('.env');
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}

await refreshAndBroadcast();
setInterval(refreshAndBroadcast, 1_000).unref();
server.listen(settings.port, () => console.log(`ArbPulse running on http://localhost:${settings.port} (${settings.paperMode ? 'PAPER MODE' : 'READ ONLY'})`));
