import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { readJournal } from './reader.js';

const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const percentile = (values, ratio) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
};
const summary = (values) => { const valid = values.filter(Number.isFinite); return { samples: valid.length, medianMs: percentile(valid, 0.5), p90Ms: percentile(valid, 0.9), maxMs: valid.length ? Math.max(...valid) : null }; };

export function journalPath(session, root = resolve('data/evidence')) {
  return resolve(root, `${session}.jsonl`);
}

export async function loadEvidenceSession(session, root) {
  const file = journalPath(session, root);
  if (!existsSync(file)) throw new Error(`Evidence session not found: ${session}`);
  return { file, ...(await readJournal(file)) };
}

export function buildSignalLatency(events = []) {
  const attempts = new Map();
  const deliveries = new Map();
  const manual = new Map();
  for (const event of events) {
    const signalId = event.payload?.signalId;
    if (!signalId) continue;
    if (event.eventType === 'TELEGRAM_ALERT_ATTEMPT') attempts.set(signalId, event);
    if (event.eventType === 'TELEGRAM_ALERT_SENT') deliveries.set(signalId, event);
    if (event.eventType === 'MANUAL_VERIFY_RESULT') manual.set(signalId, event);
  }
  const rows = [...attempts].map(([signalId, attempt]) => {
    const delivery = deliveries.get(signalId);
    const verification = manual.get(signalId);
    const timing = delivery?.payload?.timing ?? null;
    const detectedAt = finite(attempt.payload?.candidateDetectedAt ?? attempt.payload?.detectedAt);
    const sentAt = finite(delivery?.recordedAt);
    const verifiedAt = finite(verification?.payload?.manualObservedAt ?? verification?.recordedAt);
    return {
      signalId, phase: attempt.payload?.phase ?? 'UNKNOWN', bookmaker: attempt.payload?.bookmaker ?? null,
      candidateDetectedToSentMs: detectedAt !== null && sentAt !== null ? Math.max(0, sentAt - detectedAt) : null,
      cardRenderMs: timing && finite(timing.cardRenderedAt) !== null && finite(timing.cardRenderStartedAt) !== null ? Math.max(0, timing.cardRenderedAt - timing.cardRenderStartedAt) : null,
      telegramSendMs: timing && finite(timing.telegramSendFinishedAt) !== null && finite(timing.telegramSendStartedAt) !== null ? Math.max(0, timing.telegramSendFinishedAt - timing.telegramSendStartedAt) : null,
      manualOpenDelayMs: verifiedAt !== null && sentAt !== null ? Math.max(0, verifiedAt - sentAt) : null,
      delivered: Boolean(delivery), manuallyVerified: Boolean(verification)
    };
  });
  return {
    signals: rows.length, delivered: rows.filter((row) => row.delivered).length, manuallyVerified: rows.filter((row) => row.manuallyVerified).length,
    candidateDetectedToSent: summary(rows.map((row) => row.candidateDetectedToSentMs)), cardRender: summary(rows.map((row) => row.cardRenderMs)),
    telegramSend: summary(rows.map((row) => row.telegramSendMs)), manualOpenDelay: summary(rows.map((row) => row.manualOpenDelayMs)), rows
  };
}

export function buildReplayCoverage(events = [], diagnostics = {}) {
  const count = (type) => events.filter((event) => event.eventType === type).length;
  const quotes = events.filter((event) => event.eventType === 'BOOKMAKER_QUOTE_VERSION');
  const books = events.filter((event) => event.eventType === 'POLYMARKET_BOOK_VERSION');
  const candidates = events.filter((event) => event.eventType === 'CANDIDATE_CREATED');
  const unmatched = books.filter((event) => event.payload?.depthAvailability !== 'AVAILABLE').length;
  return {
    events: events.length, validRows: events.length, partialFinalLine: diagnostics.partialFinalLine === true,
    malformedMiddleRows: diagnostics.malformedLines?.length ?? 0, invalidRows: diagnostics.reasons?.length ?? 0,
    quoteVersions: quotes.length, quoteVersionsWithSourceTimestamp: quotes.filter((event) => finite(event.payload?.sourceTimestamp) !== null).length,
    polymarketBookVersions: books.length, polymarketBooksWithDepth: books.length - unmatched, polymarketBooksDepthUnavailable: unmatched,
    eventMatches: count('EVENT_MATCH_CREATED') + count('EVENT_MATCH_UPDATED'), marketMatches: count('MARKET_MATCH_CREATED') + count('MARKET_MATCH_UPDATED'),
    freshBothTransitions: count('FRESH_BOTH_ENTERED') + count('FRESH_BOTH_EXITED'), rawArbTransitions: count('RAW_ARB_ENTERED') + count('RAW_ARB_UPDATED') + count('RAW_ARB_EXITED'),
    candidates: candidates.length, telegramAttempts: count('TELEGRAM_ALERT_ATTEMPT'), telegramSent: count('TELEGRAM_ALERT_SENT'), telegramFailed: count('TELEGRAM_ALERT_FAILED'),
    manualVerificationRequests: count('MANUAL_VERIFY_REQUESTED'), manualVerificationResults: count('MANUAL_VERIFY_RESULT'), orientationChanges: count('ORIENTATION_EVIDENCE_CHANGED')
  };
}
