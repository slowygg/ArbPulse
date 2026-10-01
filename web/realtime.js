export function acceptSnapshot(state, snapshot) {
  const generatedAt = snapshot.generatedAt ?? 0;
  if (generatedAt < state.lastDataAt) return false;
  state.opportunities = snapshot.opportunities ?? [];
  state.opportunityHistory = snapshot.history ?? [];
  state.stats = snapshot.stats;
  state.lastDataAt = generatedAt;
  for (const key of ['diagnostics', 'quality', 'events']) {
    if (snapshot[key]) state[key] = snapshot[key];
  }
  return true;
}

export function withFreshness(item, snapshotAt, maxAgeMs = 15_000, now = Date.now()) {
  const observations = Object.values(item.observedTimestamps ?? {});
  const quoteAgeMs = observations.length === 2 && observations.every((value) => Number.isFinite(value) && value > 0)
    ? now - Math.min(...observations)
    : snapshotAt && Number.isFinite(item.quoteAgeMs) ? item.quoteAgeMs + Math.max(0, now - snapshotAt) : Infinity;
  const stale = !Number.isFinite(quoteAgeMs) || quoteAgeMs < 0 || quoteAgeMs > maxAgeMs;
  return { ...item, quoteAgeMs, status: stale && item.status === 'EXECUTABLE' ? 'STALE' : item.status,
    reason: stale && item.status === 'EXECUTABLE' ? 'Нет свежего подтверждения цен. Действие заблокировано до обновления.' : item.reason };
}

export function isPositiveOpportunity(item) {
  if (item?.status !== 'EXECUTABLE') return Number(item?.rawArbRoiPct) > 0;
  const edge = Number(item?.executableEdge);
  const profit = Number(item?.potentialProfitRub);
  return Number.isFinite(edge) && edge > 0 && Number.isFinite(profit) && profit > 0;
}
