import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LiveEvidenceJournal } from '../evidence/live_journal.js';
import { readJournal } from '../evidence/reader.js';
import { buildReplayCoverage, buildSignalLatency } from '../evidence/reports.js';
import { normalizeTimeline } from '../scripts/replay-engine.js';
import { TelegramNotifier } from '../notifications/telegram.js';

const candidate = (overrides = {}) => ({
  id: 'candidate-1', eventId: 'event-1', marketId: 'market-1', sport: 'esports', discipline: 'cs2', phase: 'LIVE',
  homeTeam: 'Alpha', awayTeam: 'Bravo', marketType: 'Match Winner', status: 'UNVERIFIED_MAPPING', reason: 'orientation',
  bookmaker: { name: 'PARI', slug: 'pari', outcome: 'Alpha', odds: 2.1, orientationVerified: false, orientationEvidence: 'P1P2_UNVERIFIED' },
  polymarket: { tokenId: 'token-1', outcome: 'Bravo', asks: [{ price: 0.44, size: 20 }, { price: 0.45, size: 10 }] },
  sourceTimestamps: { bookmaker: 9_995, polymarket: 9_996 }, observedTimestamps: { bookmaker: 9_995, polymarket: 9_996 }, rawArbRoiPct: 8,
  ...overrides
});

test('live journal records paper lifecycle from in-memory values without altering candidate data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  let now = 10_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'live-a', directory, now: () => now, depthLevels: 1 });
  journal.start({ safety: { paperMode: true, liveTradingEnabled: false, autoExecution: false } });
  const item = candidate();
  journal.observeQuoteVersions([{ providerEventId: 'event-1', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'home', market: 'Match Winner', odds: 2.1, sourceTimestamp: 9_995, receivedTimestamp: 10_000, orientationVerified: false }], { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  journal.observeOpportunities([item], { health: { provider: 'ONLINE' }, now });
  journal.observeOpportunities([item], { health: { provider: 'ONLINE' }, now });
  now += 1_000;
  journal.observeOpportunities([], { health: { provider: 'ONLINE' }, now });
  await journal.close();
  const loaded = await readJournal(join(directory, 'live-a.jsonl'));
  assert.equal(loaded.diagnostics.malformedLines.length, 0);
  assert.ok(loaded.events.some((event) => event.eventType === 'SESSION_STARTED'));
  assert.ok(loaded.events.some((event) => event.eventType === 'BOOKMAKER_QUOTE_VERSION'));
  assert.ok(loaded.events.some((event) => event.eventType === 'FRESH_BOTH_ENTERED'));
  assert.ok(loaded.events.some((event) => event.eventType === 'RAW_ARB_ENTERED'));
  assert.ok(loaded.events.some((event) => event.eventType === 'CANDIDATE_BLOCKED'));
  assert.ok(loaded.events.some((event) => event.eventType === 'CANDIDATE_DISAPPEARED'));
  assert.equal(loaded.events.filter((event) => event.eventType === 'CANDIDATE_CREATED').length, 1);
  assert.equal(loaded.events.find((event) => event.eventType === 'POLYMARKET_BOOK_VERSION').payload.asks.length, 1);
  assert.equal(item.polymarket.asks.length, 2);
});

test('journal preserves phase, blocks secret-like values, and stays fail-isolated', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'live-b', directory, now: () => 20_000 });
  journal.observeManual('MANUAL_VERIFY_RESULT', { signalId: 's-1', phase: 'PREMATCH', apiKey: 'must-not-persist' });
  journal.observeTelegram('sent', { signalId: 's-1', timing: { telegramSendStartedAt: 20_000, telegramSendFinishedAt: 20_100 } });
  await journal.close();
  const loaded = await readJournal(join(directory, 'live-b.jsonl'));
  const manual = loaded.events.find((event) => event.eventType === 'MANUAL_VERIFY_RESULT');
  assert.equal(manual.payload.phase, 'PREMATCH');
  assert.equal('apiKey' in manual.payload, false);
  assert.equal(journal.getStatus().failures, 0);
});

test('journal exposes one immutable quote-event reference for a future signal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'linked', directory, now: () => 10_000 });
  const item = candidate({ providerEventId: 'EVT1', bookmakerOutcomeKey: 'w2' });
  journal.observeQuoteVersions([{ providerEventId: 'EVT1', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.65, sourceTimestamp: 9_900, receivedTimestamp: 10_000 }], { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  const reference = journal.captureSignalReference(item, 10_000);
  assert.equal(reference.providerEventId, 'EVT1');
  assert.equal(reference.bookmakerOutcomeKey, 'w2');
  assert.ok(reference.bookmakerQuoteEventId);
  await journal.close();
  const loaded = await readJournal(join(directory, 'linked.jsonl'));
  const quote = loaded.events.find((entry) => entry.eventId === reference.bookmakerQuoteEventId);
  assert.equal(quote.payload.eventId, 'EVT1');
  assert.equal(quote.payload.bookmaker, 'PARI');
  assert.equal(quote.payload.outcomeKey, 'w2');
  assert.equal(quote.payload.odds, 2.65);
  assert.equal(quote.payload.providerSourceTimestamp, 9_900);
  assert.equal(quote.payload.localObservedTimestamp, 10_000);
});

test('v2 coverage and latency are derived only from journal rows', () => {
  const events = [
    { schemaVersion: 2, seq: 1, eventType: 'TELEGRAM_ALERT_ATTEMPT', recordedAt: 1_000, payload: { signalId: 's', phase: 'LIVE' } },
    { schemaVersion: 2, seq: 2, eventType: 'TELEGRAM_ALERT_SENT', recordedAt: 1_200, payload: { signalId: 's', timing: { cardRenderStartedAt: 1_000, cardRenderedAt: 1_050, telegramSendStartedAt: 1_050, telegramSendFinishedAt: 1_200 } } },
    { schemaVersion: 2, seq: 3, eventType: 'MANUAL_VERIFY_RESULT', recordedAt: 2_000, payload: { signalId: 's', manualObservedAt: 1_900 } },
    { schemaVersion: 2, seq: 4, eventType: 'POLYMARKET_BOOK_VERSION', recordedAt: 1_100, payload: { depthAvailability: 'UNAVAILABLE' } }
  ];
  const latency = buildSignalLatency(events);
  assert.equal(latency.signals, 1); assert.equal(latency.telegramSend.medianMs, 150); assert.equal(latency.manualOpenDelay.medianMs, 700);
  const coverage = buildReplayCoverage(events, { partialFinalLine: false, malformedLines: [], reasons: [] });
  assert.equal(coverage.polymarketBooksDepthUnavailable, 1);
  const timeline = normalizeTimeline([{ ...events[0], payload: { candidateId: 'x', rawArbRoiPct: 4, freshBoth: true, orientationVerified: false } }, { ...events[1], eventType: 'CANDIDATE_CREATED', payload: { candidateId: 'x', rawArbRoiPct: 4, freshBoth: true, orientationVerified: false } }], 'live');
  assert.ok(timeline.some((event) => event.sourceType === 'Evidence Journal V2'));
});

test('Telegram delivery telemetry is observational and retains outbound delivery', async () => {
  const events = [];
  const notifier = new TelegramNotifier({
    token: 'token', chatId: '42', minAlertEdge: 0.01, cardRenderer: async () => Buffer.from('png'),
    onAlertEvent: async (event) => events.push(event),
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) })
  });
  const item = { id: 'candidate-telemetry', status: 'EXECUTABLE', executableEdge: 0.02, potentialProfitRub: 100, homeTeam: 'Alpha', awayTeam: 'Bravo', observedTimestamps: { bookmaker: Date.now(), polymarket: Date.now() }, bookmaker: { name: 'PARI', outcome: 'Alpha', odds: 2, url: '' }, polymarket: { outcome: 'Bravo' } };
  assert.deepEqual(await notifier.notifyOpportunities([item], Date.now()), ['candidate-telemetry']);
  assert.equal(events.filter((event) => event.event === 'delivery').length, 1);
  assert.equal(events.find((event) => event.event === 'delivery').timing.deliveryMode, 'photo');
});
