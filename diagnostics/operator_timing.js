const ACTIONS = new Set(['T_TERMINAL_RENDERED', 'T_READY_DISPLAYED', 'T_BOOKMAKER_OPEN_ACTION', 'T_PREPARE_TRADE', 'T_PLAN_READY']);

/** Server receipt times are correlated by shadow ID. They include transport
 * delay; browser wall clocks are never subtracted from server clocks. */
export class OperatorTiming {
  constructor({ now = Date.now, monotonicNow = () => performance.now(), maxSamples = 256 } = {}) {
    this.now = now; this.monotonicNow = monotonicNow; this.maxSamples = maxSamples; this.samples = new Map(); this.canarySamples = new Map();
  }
  record(shadowId, signalAt, action, { systemPreparationLatencyMs = null } = {}) {
    if (!ACTIONS.has(action) || !shadowId || !Number.isFinite(signalAt) || signalAt <= 0 || signalAt > this.now()) return null;
    let sample = this.samples.get(shadowId);
    if (!sample) {
      if (this.samples.size >= this.maxSamples) this.samples.delete(this.samples.keys().next().value);
      const receivedWallAt = this.now();
      sample = { shadowId, T_SIGNAL: signalAt,
        T_SIGNAL_MONOTONIC: this.monotonicNow() - Math.max(0, receivedWallAt - signalAt) };
      this.samples.set(shadowId, sample);
    }
    if (sample.T_SIGNAL !== signalAt) return null;
    sample[action] ??= this.now();
    sample[action + '_MONOTONIC'] ??= this.monotonicNow();
    if (action === 'T_PLAN_READY' && Number.isFinite(systemPreparationLatencyMs) && systemPreparationLatencyMs >= 0) sample.systemPreparationLatencyMs = systemPreparationLatencyMs;
    return { ...sample };
  }
  getSample(shadowId) { const sample = this.samples.get(String(shadowId)); return sample ? { ...sample } : null; }
  recordCanary(current) {
    if (current?.rehearsal !== true || !current.canaryId) return null;
    const timings = current.timings ?? {};
    const sample = {
      canaryId: current.canaryId,
      shadowId: current.shadowId ?? null,
      state: current.state ?? null,
      timing: { ...timings },
      acceptedBookmakerSynthetic: current.acceptedBookmaker?.synthetic === true,
      executableRoiAtConfirmationPct: timings.executableRoiAtPaperConfirmationPct ?? null,
      readyExpired: current.abort?.reason === 'READY_VALIDITY_TOO_SHORT',
      ticketExpired: current.abort?.reason === 'TICKET_EXPIRED' || current.unresolvedExposure?.reason === 'TICKET_EXPIRED',
      hedgeImpossible: Boolean(current.unresolvedExposure?.reason || current.abort?.reason),
      paperHedgeFilled: current.state === 'SETTLEMENT_PENDING' && current.pmOrderResult?.paperSimulationOnly === true,
      blocker: current.unresolvedExposure?.reason ?? current.abort?.reason ?? null
    };
    if (!this.canarySamples.has(sample.canaryId) && this.canarySamples.size >= this.maxSamples) {
      this.canarySamples.delete(this.canarySamples.keys().next().value);
    }
    this.canarySamples.set(sample.canaryId, sample);
    return { ...sample, timing: { ...sample.timing } };
  }
  report() {
    const samples = [...this.samples.values()].map((s) => ({ ...s,
      signalToTerminalMs: s.T_TERMINAL_RENDERED_MONOTONIC !== undefined ? s.T_TERMINAL_RENDERED_MONOTONIC - s.T_SIGNAL_MONOTONIC : null,
      operatorReactionIncludingTransportMs: s.T_PREPARE_TRADE_MONOTONIC !== undefined && s.T_TERMINAL_RENDERED_MONOTONIC !== undefined ? s.T_PREPARE_TRADE_MONOTONIC - s.T_TERMINAL_RENDERED_MONOTONIC : null,
      signalToPlanMs: s.T_PLAN_READY_MONOTONIC !== undefined ? s.T_PLAN_READY_MONOTONIC - s.T_SIGNAL_MONOTONIC : null }));
    const canarySamples = [...this.canarySamples.values()].map((s) => ({ ...s, timing: { ...s.timing } }));
    const metric = (key) => canarySamples.map((s) => Number(s.timing[key])).filter(Number.isFinite).sort((a, b) => a - b);
    const percentile = (values, fraction) => values.length ? values[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;
    const latencies = metric('bookmakerLinkToAcceptedMs');
    const denominator = canarySamples.length;
    const percentage = (predicate) => denominator ? canarySamples.filter(predicate).length / denominator * 100 : null;
    return {
      clock: 'SERVER_MONOTONIC_DURATIONS', transportIncluded: true, maxSamples: this.maxSamples,
      samples, paperOperatorDrill: {
        attempts: denominator,
        medianHumanExecutionLatencyMs: percentile(latencies, 0.5),
        p95HumanExecutionLatencyMs: percentile(latencies, 0.95),
        humanLatencySamples: latencies.length,
        expiredReadyPct: percentage((s) => s.readyExpired),
        expiredPmTicketPct: percentage((s) => s.ticketExpired),
        staleQuotePct: percentage((s) => ['SOURCE_STALE', 'PM_SOURCE_STALE', 'BOOKMAKER_SOURCE_STALE'].includes(s.blocker)),
        successfulPaperHedgesPct: percentage((s) => s.paperHedgeFilled),
        opportunitiesRetainingExecutableEdgePct: percentage((s) => Number(s.executableRoiAtConfirmationPct) >= 3),
        hedgeImpossiblePct: percentage((s) => s.hedgeImpossible),
        primaryBlockers: canarySamples.reduce((counts, s) => { if (s.blocker) counts[s.blocker] = (counts[s.blocker] ?? 0) + 1; return counts; }, {}),
        canarySamples
      }
    };
  }
}
