import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CalibrationStore } from '../calibration/store.js';

function fixture() { return { id: 'opp-1', eventId: 'evt-1', marketType: 'winner', discipline: 'CS2', phase: 'LIVE', homeTeam: 'A', awayTeam: 'B', status: 'UNVERIFIED_MAPPING', bookmaker: { name: 'PARI', outcome: 'A', odds: 2.5 }, polymarket: { outcome: 'B', tokenId: 'tok-1' }, bestAsk: 0.365, rawArbRoiPct: 30.7, observedTimestamps: { bookmaker: 1000, polymarket: 1000 } }; }
test('calibration snapshots and verifies against local fresh book', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-cal-')); const store = new CalibrationStore({ file: join(dir, 'signals.json'), now: () => 2000 });
  const signal = store.recordSignal(fixture(), { signalCreatedAt: 2000, telegramAttemptAt: 2000 }); store.markTelegramSent(signal.signalId, 2100);
  const result = store.verify(signal.signalId, { observedAt: 3000, actualBookmakerOdds: 2.4, polymarketBook: { bestAsk: 0.365, timestamp: 2500, receivedTimestamp: 2500 }, note: 'manual' });
  assert.equal(result.status, 'VERIFIED_OBSERVATION'); assert.equal(result.survived, true); assert.equal(result.manualDelayMs, 900); assert.equal(store.report().verificationAttempted, 1);
  rmSync(dir, { recursive: true, force: true });
});
test('calibration fails closed without a fresh local polymarket book', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-cal-')); const store = new CalibrationStore({ file: join(dir, 'signals.json'), now: () => 20_000 });
  const signal = store.recordSignal(fixture(), { signalCreatedAt: 1000, telegramAttemptAt: 1000 });
  assert.equal(store.verify(signal.signalId, { observedAt: 20_000, actualBookmakerOdds: 2.5, polymarketBook: null }).status, 'POLYMARKET_VERIFICATION_UNAVAILABLE');
  rmSync(dir, { recursive: true, force: true });
});

test('calibration never coerces empty timestamp values into epoch/0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbpulse-cal-')); const store = new CalibrationStore({ file: join(dir, 'signals.json'), now: () => 5_000 });
  const item = { ...fixture(), bookmakerQuoteEventId: null, bookmakerQuoteLinkage: null, polymarketBookEventId: undefined, polymarketBookLinkage: '', bookmakerProviderTimestamp: null, bookmakerReceivedAt: '', polymarketBookTimestamp: '', polymarketReceivedAt: null };
  const signal = store.recordSignal(item, { signalCreatedAt: 5_000, telegramAttemptAt: 5_000 });
  assert.equal(signal.bookmakerQuoteLinkage, 'MISSING');
  assert.equal(signal.polymarketBookLinkage, 'MISSING');
  assert.equal(signal.bookmakerQuoteEventId, null);
  assert.equal(signal.polymarketBookEventId, null);
  // Empty-string / null timestamps must NOT silently become 0 (Jan-1970 epoch).
  assert.equal(signal.bookmakerProviderTimestamp, null);
  assert.equal(signal.bookmakerReceivedAt, null);
  assert.equal(signal.polymarketBookTimestamp, null);
  assert.equal(signal.polymarketReceivedAt, null);
  assert.equal(signal.orientationEvidence, 'NONE');
  rmSync(dir, { recursive: true, force: true });
});
