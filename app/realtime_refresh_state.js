const finiteTime = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;

const quoteIdentity = (quote) => String(quote?.quoteEventId ?? quote?.id ?? `${quote?.providerEventId ?? ''}|${quote?.bookmakerSlug ?? quote?.bookmakerName ?? ''}|${quote?.outcomeId ?? quote?.providerOutcomeKey ?? quote?.outcome ?? ''}`);

export function mergeRealtimeTriggers(current = null, incoming = {}) {
  const next = current ? {
    apiSportQuotes: new Map(current.apiSportQuotes),
    // Token IDs remain a bounded union, while retaining the newest observed
    // change record preserves its receipt/source timestamps for diagnostics.
    polymarketChanges: new Map(current.polymarketChanges),
    deltaReceivedAt: current.deltaReceivedAt,
    coalescingEndAt: current.coalescingEndAt,
    queueEnteredAt: current.queueEnteredAt,
    triggerCounts: { ...current.triggerCounts }
  } : {
    apiSportQuotes: new Map(),
    polymarketChanges: new Map(),
    deltaReceivedAt: null,
    coalescingEndAt: null,
    queueEnteredAt: null,
    triggerCounts: { apiSport: 0, polymarket: 0 }
  };
  const apiTrigger = incoming.wsOddsTrigger;
  const pmTrigger = incoming.polymarketTrigger;
  if (apiTrigger) {
    next.triggerCounts.apiSport += Number(apiTrigger.deltaCount) || 1;
    for (const quote of apiTrigger.winnerQuotes ?? []) next.apiSportQuotes.set(quoteIdentity(quote), quote);
  }
  if (pmTrigger) {
    next.triggerCounts.polymarket += Number(pmTrigger.deltaCount) || 1;
    for (const change of pmTrigger.changes ?? []) {
      if (change?.tokenId) next.polymarketChanges.set(String(change.tokenId), { ...change });
    }
  }
  const received = [apiTrigger?.receivedAt, pmTrigger?.receivedAt].map(finiteTime).filter(Boolean);
  const coalesced = [apiTrigger?.coalescingEndAt, pmTrigger?.coalescingEndAt].map(finiteTime).filter(Boolean);
  next.deltaReceivedAt = Math.max(next.deltaReceivedAt ?? 0, ...received, 0) || null;
  next.coalescingEndAt = Math.max(next.coalescingEndAt ?? 0, ...coalesced, 0) || null;
  return next;
}

export function materializeRealtimeTrigger(state) {
  if (!state) return null;
  return {
    wsOddsTrigger: state.apiSportQuotes.size ? {
      source: 'api-sport',
      receivedAt: state.deltaReceivedAt,
      coalescingEndAt: state.coalescingEndAt,
      deltaCount: state.triggerCounts.apiSport,
      winnerQuotes: [...state.apiSportQuotes.values()]
    } : null,
    polymarketTrigger: state.polymarketChanges.size ? {
      source: 'polymarket',
      receivedAt: state.deltaReceivedAt,
      coalescingEndAt: state.coalescingEndAt,
      deltaCount: state.triggerCounts.polymarket,
      changes: [...state.polymarketChanges.values()]
    } : null,
    deltaReceivedAt: state.deltaReceivedAt,
    coalescingEndAt: state.coalescingEndAt,
    queueEnteredAt: state.queueEnteredAt,
    triggerCounts: { ...state.triggerCounts }
  };
}

/** A bounded, serialized, realtime-first refresh coordinator. */
export function createRealtimeRefreshState({ runRealtime, runFallback, now = () => Date.now(), defer = queueMicrotask } = {}) {
  if (typeof runRealtime !== 'function' || typeof runFallback !== 'function') throw new Error('Realtime and fallback runners are required.');
  let active = false;
  let activePromise = null;
  let pending = null;
  let fallbackDue = false;
  const metrics = {
    realtimeRuns: 0,
    fallbackRuns: 0,
    fallbackDeferred: 0,
    mergedUpdates: 0,
    collapsedDeltas: 0,
    mergedApiSportTriggers: 0,
    mergedPmTriggers: 0,
    followUpRefreshes: 0,
    maxPendingDepth: 0,
    fallbackDeferredCount: 0
  };

  const drain = () => {
    if (activePromise) return activePromise;
    active = true;
    activePromise = (async () => {
      let completedWork = false;
      while (pending || fallbackDue) {
        // A pending realtime snapshot always wins over the 15s fallback.
        if (pending) {
          const work = pending;
          pending = null;
          if (completedWork) metrics.followUpRefreshes += 1;
          completedWork = true;
          metrics.realtimeRuns += 1;
          await runRealtime(materializeRealtimeTrigger(work));
          continue;
        }
        fallbackDue = false;
        completedWork = true;
        metrics.fallbackRuns += 1;
        await runFallback();
      }
    })().finally(() => {
      active = false;
      activePromise = null;
    });
    return activePromise;
  };

  return {
    requestRealtime(incoming) {
      const hadPending = Boolean(pending);
      pending = mergeRealtimeTriggers(pending, incoming);
      pending.queueEnteredAt ??= now();
      if (hadPending) {
        metrics.collapsedDeltas += 1;
        metrics.mergedUpdates += 1;
      }
      metrics.mergedApiSportTriggers += Number(incoming?.wsOddsTrigger?.deltaCount) || 0;
      metrics.mergedPmTriggers += Number(incoming?.polymarketTrigger?.deltaCount) || 0;
      metrics.maxPendingDepth = Math.max(metrics.maxPendingDepth, 1);
      return drain();
    },
    requestFallback() {
      if (fallbackDue || active || pending) {
        metrics.fallbackDeferredCount += 1;
        metrics.fallbackDeferred += 1;
      }
      fallbackDue = true;
      return drain();
    },
    get active() { return active; },
    getMetrics() {
      return {
        ...metrics,
        pendingDepth: pending ? 1 : 0,
        pendingRealtimeAgeMs: pending?.queueEnteredAt ? Math.max(0, now() - pending.queueEnteredAt) : null,
        fallbackDue
      };
    }
  };
}
