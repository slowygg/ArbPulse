import { createWsOddsRefreshScheduler } from './ws_refresh_scheduler.js';

// One pending latest-cache decision, not one expensive calculation per WS frame.
// The earliest receipt is retained so burst waiting is included in latency.
export function createShadowRefreshScheduler({ refresh, delayMs = 25, maxIdentities = 1024, setTimer, clearTimer } = {}) {
  const metrics = { received: 0, decisions: 0, collapsed: 0, capacityRejected: 0, maxPendingDepth: 0 };
  const scheduler = createWsOddsRefreshScheduler({ delayMs, setTimer, clearTimer,
    merge(previous, delta) {
      const quotes = previous?.quotes ?? new Map(), tokens = previous?.tokens ?? new Set();
      for (const q of delta.quotes ?? []) {
        const key = q.id ?? `${q.bookmakerSlug}:${q.providerEventId}:${q.providerOutcomeKey}`;
        if (quotes.has(key) || quotes.size < maxIdentities) quotes.set(key, q); else metrics.capacityRejected++;
      }
      for (const id of delta.tokenIds ?? []) {
        if (tokens.has(String(id)) || tokens.size < maxIdentities) tokens.add(String(id)); else metrics.capacityRejected++;
      }
      metrics.received++; if (previous) metrics.collapsed++;
      metrics.maxPendingDepth = 1;
      return { quotes, tokens, bookmaker: previous?.bookmaker || delta.source === 'bookmaker',
        polymarket: previous?.polymarket || delta.source === 'polymarket',
        earliestReceivedAt: Math.min(previous?.earliestReceivedAt ?? Infinity, delta.receivedAt ?? Date.now()) };
    },
    refresh(work) {
      metrics.decisions++;
      refresh({ source: work.bookmaker && work.polymarket ? 'merged' : work.bookmaker ? 'bookmaker' : 'polymarket',
        quotes: [...work.quotes.values()], tokenIds: [...work.tokens], deltaReceivedAt: work.earliestReceivedAt });
    }
  });
  return { notify: scheduler.notify, dispose: scheduler.dispose, getMetrics: () => ({ ...metrics, coalescingMs: delayMs }) };
}
