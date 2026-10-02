import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LiveEvidenceJournal } from '../evidence/live_journal.js';
import { readJournal } from '../evidence/reader.js';
import { buildReplayCoverage, buildSignalLatency } from '../evidence/reports.js';
import { validateReferentialIntegrity } from '../evidence/validator.js';

test('shutdown drains a saturated queue before writing SESSION_STOPPED', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-shutdown-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'shutdown', directory });
  journal.writer.maxQueue = 1;
  journal.recordEvent('SESSION_STARTED', { paperOnly: true });
  await journal.close('test');
  const { events } = await readJournal(join(directory, 'shutdown.jsonl'));
  assert.equal(events.at(-1).eventType, 'SESSION_STOPPED');
  assert.equal(journal.writer.queue.length, 0);
  assert.equal(journal.writer.droppedEvents, 0);
});

test('persists one immutable READY snapshot and retains it after disappearance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-ready-'));
  let now = 100_000;
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'ready', directory, now: () => now });
  const candidate = {
    id: 'C-READY', providerEventId: 'EVT-1', homeTeam: 'A', awayTeam: 'B', phase: 'LIVE',
    polymarketEventId: 'PM-EVT', marketId: 'PM-MKT', bestAsk: 0.5,
    status: 'UNVERIFIED_MAPPING', calculationState: 'EXECUTABLE', rawArbRoiPct: 5,
    sourceTimestamps: { bookmaker: now - 1000, polymarket: now - 900 },
    receivedTimestamps: { bookmaker: now - 900, polymarket: now - 800 }, bookmakerOutcomeKey: 'w1',
    bookmaker: { name: 'MelBet', slug: 'melbet', outcome: 'A', odds: 2, orientationVerified: false },
    polymarket: { tokenId: 'tok-1', outcome: 'B', bestAsk: 0.5, asks: [{ price: 0.5, size: 100 }], vwap: 0.5 },
    marketType: 'MATCH_WINNER', bookmakerQuoteEventId: 'q-1', polymarketBookEventId: 'p-1',
    vwap: 0.5, availableLiquidityUsdc: 100, guaranteedProfitRub: 100, workingCapitalRub: 2000
  };
  journal.observeOpportunities([candidate], { now });
  journal.observeOpportunities([], { now: now + 1_000 });
  const ready = journal.latestReadySnapshot();
  assert.ok(ready);
  assert.equal(ready.eventType, undefined);
  assert.equal(ready.candidateId, 'C-READY');
  assert.equal(ready.remainingBlockers[0], 'UNVERIFIED_MAPPING');
  assert.equal(ready.snapshot.bookmaker.outcome, null);
  assert.equal(ready.snapshot.polymarketEventId, 'PM-EVT');
  ready.snapshot.bookmaker.odds = 99;
  assert.equal(journal.latestReadySnapshot().snapshot.bookmaker.odds, 2);
  await journal.close();
  const text = await readFile(join(directory, 'ready.jsonl'), 'utf8');
  assert.equal(text.trim().split('\n').map((line) => JSON.parse(line)).filter((event) => event.eventType === 'MANUAL_VERIFICATION_READY').length, 1);
});

test('critical shadow snapshot persists exact references and is validated inside nested payload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-shadow-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'shadow', directory, now: () => 100000 });
  const q = { providerEventId: 'EVT', bookmakerSlug: 'pari', bookmakerName: 'PARI', providerOutcomeKey: 'w1', sourceTimestamp: 99000, receivedTimestamp: 99100, odds: 2 };
  journal.observeQuoteVersions([q]);
  const event = journal.observeShadowEvent('SHADOW_EXECUTION', { shadowId: 'S', snapshot: {
    providerEventId: 'EVT', candidateId: 'C', bookmakerQuoteEventId: q.quoteEventId, bookmakerOutcomeKey: 'w1',
    bookmaker: { name: 'PARI', slug: 'pari', odds: 2, orientationVerified: true, outcome: 'A' }, polymarket: { tokenId: 'T', outcome: 'B', asks: [{ price: 0.4, shares: 100 }] },
    sourceTimestamps: { bookmaker: 99000, polymarket: 99200 }, receivedTimestamps: { bookmaker: 99100, polymarket: 99300 }, bestAsk: 0.4, decisionAt: 100000
  } });
  assert.equal(event.payload.snapshot.bookmakerQuoteEventId, q.quoteEventId);
  assert.ok(event.payload.snapshot.polymarketBookEventId);
  await journal.close();
  const { events } = await readJournal(join(directory, 'shadow.jsonl'));
  assert.deepEqual(validateReferentialIntegrity(events), []);
  const altered = structuredClone(events); altered.find((e) => e.eventType === 'SHADOW_EXECUTION').payload.snapshot.providerEventId = 'OTHER';
  assert.ok(validateReferentialIntegrity(altered).some((e) => e.reasons.includes('bookmaker quote eventId mismatch')));
});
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
  const quotes = [{ providerEventId: 'EVT1', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.65, sourceTimestamp: 9_900, receivedTimestamp: 10_000 }];
  journal.observeQuoteVersions(quotes, { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  // The runtime records the immutable quote evidence id on the quote itself.
  const pinnedQuoteEventId = quotes[0].quoteEventId;
  assert.ok(pinnedQuoteEventId);
  // The candidate carries a stale/different price but the exact recorded version.
  const staleItem = { ...item, bookmakerQuoteEventId: pinnedQuoteEventId, bookmaker: { ...item.bookmaker, odds: 2.1 } };
  const reference = journal.captureSignalReference(staleItem, 10_000);
  assert.equal(reference.providerEventId, 'EVT1');
  assert.equal(reference.bookmakerOutcomeKey, 'w2');
  assert.equal(reference.bookmakerQuoteEventId, pinnedQuoteEventId);
  assert.equal(reference.bookmakerQuoteLinkage, 'EXACT');
  await journal.close();
  const loaded = await readJournal(join(directory, 'linked.jsonl'));
  // No synthetic duplicate was created for the stale candidate price.
  assert.equal(loaded.events.filter((event) => event.eventType === 'BOOKMAKER_QUOTE_VERSION').length, 1);
  const quote = loaded.events.find((entry) => entry.eventId === reference.bookmakerQuoteEventId);
  assert.equal(quote.payload.eventId, 'EVT1');
  assert.equal(quote.payload.bookmaker, 'PARI');
  assert.equal(quote.payload.outcomeKey, 'w2');
  assert.equal(quote.payload.odds, 2.65);
  assert.equal(quote.payload.providerSourceTimestamp, 9_900);
  assert.equal(quote.payload.localObservedTimestamp, 10_000);
});

test('ambiguous quote versions without an explicit quote event id never resolve to EXACT', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'ambiguous', directory, now: () => 10_000 });
  const item = candidate({ providerEventId: 'EVT2', bookmakerOutcomeKey: 'w2' });
  // Two recorded versions of the same event/outcome carry the same price and
  // provider timestamp but were received at different local times, so a
  // candidate without local receipt evidence cannot pick one of them.
  journal.observeQuoteVersions([{ providerEventId: 'EVT2', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.4, sourceTimestamp: 9_900, receivedTimestamp: 9_950 }], { frameReceivedAt: 9_950, quoteCacheUpdatedAt: 9_950 });
  journal.observeQuoteVersions([{ providerEventId: 'EVT2', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.4, sourceTimestamp: 9_900, receivedTimestamp: 10_000 }], { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  const noExplicitId = { ...item, bookmakerQuoteEventId: null, bookmaker: { ...item.bookmaker, odds: 2.4 }, sourceTimestamps: { bookmaker: 9_900, polymarket: 9_996 }, receivedTimestamps: { bookmaker: null, polymarket: null } };
  const reference = journal.captureSignalReference(noExplicitId, 10_000);
  assert.equal(reference.bookmakerQuoteLinkage, 'AMBIGUOUS');
  assert.notEqual(reference.bookmakerQuoteLinkage, 'EXACT');
  assert.equal(reference.bookmakerQuoteEventId, null);
  // An explicit id that was never recorded must fail closed.
  const forged = { ...item, bookmakerQuoteEventId: 'not-a-real-event' };
  const forgedReference = journal.captureSignalReference(forged, 10_000);
  assert.equal(forgedReference.bookmakerQuoteEventId, null);
  assert.notEqual(forgedReference.bookmakerQuoteLinkage, 'EXACT');
  await journal.close();
});

test('an explicit quote event id from a different event identity is rejected', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'mismatch', directory, now: () => 10_000 });
  const quotes = [{ providerEventId: 'EVT3', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.5, sourceTimestamp: 9_900, receivedTimestamp: 10_000 }];
  journal.observeQuoteVersions(quotes, { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  const otherEvent = candidate({ providerEventId: 'EVT-OTHER', bookmakerOutcomeKey: 'w2', bookmakerQuoteEventId: quotes[0].quoteEventId });
  const reference = journal.captureSignalReference(otherEvent, 10_000);
  assert.equal(reference.bookmakerQuoteEventId, null);
  assert.equal(reference.bookmakerQuoteLinkage, 'IDENTITY_MISMATCH');
  await journal.close();
});

test('resolveQuoteLinkage fails closed when recorded quote has no received time but candidate does', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'rcv-null', directory, now: () => 10_000 });
  const item = candidate({ providerEventId: 'EVT-R', bookmakerOutcomeKey: 'w2' });
  // Recorded version with a real odds/timestamp but a NULL receivedTimestamp.
  journal.observeQuoteVersions([{ providerEventId: 'EVT-R', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.7, sourceTimestamp: 9_900, receivedTimestamp: null }], { frameReceivedAt: null, quoteCacheUpdatedAt: 10_000 });
  // Candidate carries a concrete observedAt (received 10_000) -> cannot link to a version with no receipt.
  const withObservedAt = { ...item, bookmakerQuoteEventId: null, bookmaker: { ...item.bookmaker, odds: 2.7 }, sourceTimestamps: { bookmaker: 9_900, polymarket: 9_996 }, receivedTimestamps: { bookmaker: 10_000, polymarket: 10_000 } };
  const reference = journal.captureSignalReference(withObservedAt, 10_000);
  assert.equal(reference.bookmakerQuoteLinkage, 'MISSING');
  assert.equal(reference.bookmakerQuoteEventId, null);
  await journal.close();
});

test('resolvePolymarketLinkage disambiguates by observedAt and fails closed when receipt evidence is ambiguous', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'pm-link', directory, now: () => 10_000 });
  const item = candidate({ providerEventId: 'EVT-P', bookmakerOutcomeKey: 'w2' });
  // Two polymarket book versions: same token/sourceTimestamp/bestAsk, different receipt times.
  journal.observeQuoteVersions([{ providerEventId: 'EVT-P', bookmakerName: 'PARI', bookmakerSlug: 'pari', outcome: 'Alpha', outcomeId: 'w2', odds: 2.7, sourceTimestamp: 9_900, receivedTimestamp: 10_000 }], { frameReceivedAt: 10_000, quoteCacheUpdatedAt: 10_000 });
  // Force two polymarket books via two distinct candidates carrying observedAt.
  const snapA = { ...item, bookmakerQuoteEventId: null, polymarket: { tokenId: 'tok-p', outcome: 'Bravo', asks: [{ price: 0.44, size: 20 }] }, sourceTimestamps: { bookmaker: 9_900, polymarket: 9_900 }, receivedTimestamps: { bookmaker: 10_000, polymarket: 9_950 } };
  const snapB = { ...item, bookmakerQuoteEventId: null, polymarket: { tokenId: 'tok-p', outcome: 'Bravo', asks: [{ price: 0.44, size: 20 }] }, sourceTimestamps: { bookmaker: 9_900, polymarket: 9_900 }, receivedTimestamps: { bookmaker: 10_000, polymarket: 10_000 } };
  const signalA = journal.captureSignalReference(snapA, 10_000);
  const signalB = journal.captureSignalReference(snapB, 10_000);
  assert.notEqual(signalA.polymarketBookEventId, signalB.polymarketBookEventId);
  // A new candidate with the earlier receipt time should resolve EXACT to A, not AMBIGUOUS, not B.
  const refA = journal.captureSignalReference({ ...snapA, bookmakerQuoteEventId: null }, 10_000);
  assert.equal(refA.polymarketBookLinkage, 'EXACT');
  assert.ok(refA.polymarketBookEventId);
  assert.equal(refA.polymarketBookEventId, signalA.polymarketBookEventId);
  // No observed receipt time cannot choose between the two otherwise-identical
  // book versions, so the conservative fallback remains ambiguous.
  const refAmbiguous = journal.captureSignalReference({ ...snapA, receivedTimestamps: { bookmaker: 10_000, polymarket: null } }, 10_000);
  assert.equal(refAmbiguous.polymarketBookLinkage, 'AMBIGUOUS');
  assert.equal(refAmbiguous.polymarketBookEventId, null);
  await journal.close();
});

test('explicit polymarket book ids link exactly and fail closed on unknown or wrong token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'evidence-live-'));
  const journal = new LiveEvidenceJournal({ enabled: true, sessionId: 'pm-explicit', directory, now: () => 10_000 });
  const item = candidate({ providerEventId: 'EVT-PX', bookmakerOutcomeKey: 'w2', sourceTimestamps: { bookmaker: 9_900, polymarket: 9_900 }, receivedTimestamps: { bookmaker: 10_000, polymarket: 10_000 } });
  const recorded = journal.captureSignalReference(item, 10_000);
  const exact = journal.captureSignalReference({ ...item, polymarketBookEventId: recorded.polymarketBookEventId }, 10_000);
  assert.equal(exact.polymarketBookLinkage, 'EXACT');
  assert.equal(exact.polymarketBookEventId, recorded.polymarketBookEventId);
  const missing = journal.captureSignalReference({ ...item, polymarketBookEventId: 'not-a-real-pm-event' }, 10_000);
  assert.equal(missing.polymarketBookLinkage, 'MISSING');
  const mismatch = journal.captureSignalReference({ ...item, polymarketBookEventId: recorded.polymarketBookEventId, polymarket: { ...item.polymarket, tokenId: 'different-token' } }, 10_000);
  assert.equal(mismatch.polymarketBookLinkage, 'IDENTITY_MISMATCH');
  await journal.close();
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
