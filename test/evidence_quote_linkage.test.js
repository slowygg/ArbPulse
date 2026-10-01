import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVerificationReport } from '../reports/verification_report.js';
import { validateReferentialIntegrity } from '../evidence/validator.js';

const event = (eventId, seq, eventType, recordedAt, payload) => ({ schemaVersion: 2, eventId, seq, sessionId: 'linkage', eventType, recordedAt, source: 'fixture', payload });
const quote = (eventId, seq, providerEventId, odds, observedAt) => event(eventId, seq, 'BOOKMAKER_QUOTE_VERSION', observedAt, {
  eventId: providerEventId, bookmaker: 'PARI', bookmakerSlug: 'pari', outcomeKey: 'w2', selection: 'Team B', odds,
  providerSourceTimestamp: observedAt - 100, sourceTimestamp: observedAt - 100, localObservedTimestamp: observedAt, receivedTimestamp: observedAt
});

test('V2 immutable quote linkage reconstructs one signal timeline without mixing an identical concurrent event', () => {
  const events = [
    quote('quote-evt1-0', 1, 'EVT1', 2.65, 1_000),
    event('candidate-evt1', 2, 'CANDIDATE_CREATED', 1_100, { candidateId: 'C1', eventId: 'EVT1', bookmaker: { name: 'PARI', outcomeKey: 'w2', odds: 2.65 } }),
    event('raw-evt1', 3, 'RAW_ARB_ENTERED', 1_100, { candidateId: 'C1', eventId: 'EVT1', bookmaker: { name: 'PARI', outcomeKey: 'w2', odds: 2.65 } }),
    event('telegram-attempt-1', 4, 'TELEGRAM_ALERT_ATTEMPT', 1_100, { signalId: 'SIG1', candidateId: 'C1', eventId: 'EVT1', bookmaker: 'PARI', outcomeKey: 'w2', signalBookmakerOdds: 2.65, bookmakerQuoteEventId: 'quote-evt1-0', providerSourceTimestamp: 900, localObservedTimestamp: 1_000, phase: 'LIVE' }),
    event('telegram-sent-1', 5, 'TELEGRAM_ALERT_SENT', 1_150, { signalId: 'SIG1', candidateId: 'C1', eventId: 'EVT1', bookmaker: 'PARI', outcomeKey: 'w2', bookmakerQuoteEventId: 'quote-evt1-0', telegramAlertAttemptEventId: 'telegram-attempt-1' }),
    quote('quote-evt2-collision', 6, 'EVT2', 2.4, 3_000),
    quote('quote-evt1-1', 7, 'EVT1', 2.4, 3_000),
    quote('quote-evt2-collision-2', 8, 'EVT2', 1.85, 6_000),
    quote('quote-evt1-2', 9, 'EVT1', 1.85, 6_000),
    event('manual-request-1', 10, 'MANUAL_VERIFY_REQUESTED', 6_100, { signalId: 'SIG1', candidateId: 'C1', eventId: 'EVT1', bookmaker: 'PARI', outcomeKey: 'w2', bookmakerQuoteEventId: 'quote-evt1-0', telegramAlertAttemptEventId: 'telegram-attempt-1' }),
    event('manual-result-1', 11, 'MANUAL_VERIFY_RESULT', 6_200, { signalId: 'SIG1', candidateId: 'C1', eventId: 'EVT1', bookmaker: 'PARI', outcomeKey: 'w2', bookmakerQuoteEventId: 'quote-evt1-0', telegramAlertAttemptEventId: 'telegram-attempt-1', manualObservedAt: 6_200, actualBookmakerOdds: 1.85, result: { status: 'VERIFIED_OBSERVATION', actualBookmakerOdds: 1.85 } })
  ];
  assert.deepEqual(validateReferentialIntegrity(events), []);
  const report = buildVerificationReport({ evidenceEvents: events });
  const record = report.postSignalQuoteEvolution.records[0];
  assert.equal(record.signalId, 'SIG1');
  assert.equal(record.eventId, 'EVT1');
  assert.equal(record.outcomeKey, 'w2');
  assert.deepEqual(record.timeline.map((item) => item.odds), [2.4, 1.85]);
  assert.equal(record.providerReachedManualExactly, true);
  assert.equal(record.classification, 'PROVIDER_CAUGHT_UP_BEFORE_MANUAL_CHECK');
});

test('V2 validator rejects a manual result bound to a different quote or signal', () => {
  const events = [
    quote('quote-1', 1, 'EVT1', 2.65, 1_000),
    event('attempt-1', 2, 'TELEGRAM_ALERT_ATTEMPT', 1_100, { signalId: 'SIG1', eventId: 'EVT1', bookmaker: 'PARI', outcomeKey: 'w2', bookmakerQuoteEventId: 'quote-1' }),
    event('manual-bad', 3, 'MANUAL_VERIFY_RESULT', 2_000, { signalId: 'SIG2', eventId: 'EVT2', bookmaker: 'PARI', outcomeKey: 'w2', bookmakerQuoteEventId: 'quote-1', telegramAlertAttemptEventId: 'attempt-1' })
  ];
  const reasons = validateReferentialIntegrity(events).flatMap((item) => item.reasons);
  assert.ok(reasons.includes('bookmaker quote eventId mismatch'));
  assert.ok(reasons.includes('signalId mismatch with Telegram attempt'));
});

test('V2 validator preserves an exact Polymarket book reference and rejects a token collision', () => {
  const events = [
    event('pm-1', 1, 'POLYMARKET_BOOK_VERSION', 1_000, { tokenId: 'TOKEN-A', bestAsk: 0.4, sourceTimestamp: 900, observedAt: 1_000 }),
    event('attempt-1', 2, 'TELEGRAM_ALERT_ATTEMPT', 1_100, { signalId: 'SIG1', polymarketBookEventId: 'pm-1', polymarketTokenId: 'TOKEN-A' }),
    event('bad-attempt', 3, 'TELEGRAM_ALERT_ATTEMPT', 1_200, { signalId: 'SIG2', polymarketBookEventId: 'pm-1', polymarketTokenId: 'TOKEN-B' })
  ];
  const reasons = validateReferentialIntegrity(events).find((item) => item.eventId === 'bad-attempt')?.reasons ?? [];
  assert.ok(reasons.includes('polymarket book tokenId mismatch'));
  assert.equal(validateReferentialIntegrity(events).some((item) => item.eventId === 'attempt-1'), false);
});
