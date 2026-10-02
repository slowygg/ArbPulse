const quantile = (values, p) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * p, floor = Math.floor(index);
  return sorted[floor] + (sorted[Math.ceil(index)] - sorted[floor]) * (index - floor);
};
const distribution = (values) => ({ n: values.length, p25: quantile(values, 0.25), median: quantile(values, 0.5), p75: quantile(values, 0.75), p90: quantile(values, 0.9), p95: quantile(values, 0.95), max: values.length ? Math.max(...values) : null });

export function summarizeShadowReport(report) {
  const traces = report.traces ?? [], closed = traces.filter((t) => t.exit), shadows = traces.filter((t) => t.shadow);
  const reasons = Object.fromEntries([...new Set(closed.map((t) => t.exit.firstExitReason))].map((reason) => {
    const count = closed.filter((t) => t.exit.firstExitReason === reason).length;
    return [reason, { count, pct: 100 * count / closed.length }];
  }));
  const byBookmaker = Object.fromEntries(['MelBet', 'PARI', 'Marathon', 'BetBoom'].map((bookmaker) => {
    const records = traces.filter((t) => t.entry.bookmaker.name.toLowerCase() === bookmaker.toLowerCase());
    const prepared = (report.events ?? []).filter((e) => e.bookmaker.toLowerCase() === bookmaker.toLowerCase());
    return [bookmaker, { matchedEvents: prepared.length, freshEvents: prepared.filter((e) => e.bookmakerFresh).length, opportunities: records.length, shadowExecutable: records.filter((t) => t.shadow).length,
      lifetime: distribution(records.filter((t) => t.exit).map((t) => t.exit.lifetimeMs)), bestObservedRawRoiPct: records.length ? Math.max(...records.map((t) => t.entry.rawArbRoiPct)) : null,
      linkSpecificities: [...new Set(prepared.map((e) => e.bookmakerLink.specificity))], bookmakerLimit: 'UNKNOWN' }];
  }));
  const live = (report.events ?? []).filter((e) => e.phase === 'LIVE');
  const prepared = live.filter((e) => e.orientationVerified);
  const survived = Object.fromEntries([250, 500, 1000, 2000, 3000, 5000].map((offset) => [offset, {
    observed: shadows.filter((t) => t.checkpoints.some((c) => c.offsetMs === offset)).length,
    survived: shadows.filter((t) => t.checkpoints.some((c) => c.offsetMs === offset && c.survived)).length
  }]));
  return { preparation: { liveMatched: live.length, prepared: prepared.length, unprepared: live.length - prepared.length, coveragePct: live.length ? prepared.length / live.length * 100 : null },
    counts: report.counts, timing: distribution((report.timings ?? []).map((t) => t.deltaToDecisionMs)), lifetime: distribution(closed.map((t) => t.exit.lifetimeMs)),
    censoredOpenTraces: traces.length - closed.length, shadowCount: shadows.length, shadowSurvival: survived, exitReasons: reasons, byBookmaker,
    bestShadow: [...shadows].sort((a, b) => b.shadow.snapshot.guaranteedProfitRub - a.shadow.snapshot.guaranteedProfitRub)[0] ?? null,
    traceCoverage: 'Bounded in-memory window; JSONL is authoritative for complete historical counts.' };
}
