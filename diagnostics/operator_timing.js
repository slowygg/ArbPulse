const ACTIONS = new Set(['T_TERMINAL_RENDERED', 'T_BOOKMAKER_OPEN_ACTION', 'T_PREPARE_TRADE', 'T_PLAN_READY']);

/** Server receipt times are correlated by shadow ID. They include transport
 * delay; browser wall clocks are never subtracted from server clocks. */
export class OperatorTiming {
  constructor({ now = Date.now, maxSamples = 256 } = {}) { this.now = now; this.maxSamples = maxSamples; this.samples = new Map(); }
  record(shadowId, signalAt, action, { systemPreparationLatencyMs = null } = {}) {
    if (!ACTIONS.has(action) || !shadowId || !Number.isFinite(signalAt) || signalAt <= 0 || signalAt > this.now()) return null;
    let sample = this.samples.get(shadowId);
    if (!sample) {
      if (this.samples.size >= this.maxSamples) this.samples.delete(this.samples.keys().next().value);
      sample = { shadowId, T_SIGNAL: signalAt }; this.samples.set(shadowId, sample);
    }
    if (sample.T_SIGNAL !== signalAt) return null;
    sample[action] ??= this.now();
    if (action === 'T_PLAN_READY' && Number.isFinite(systemPreparationLatencyMs) && systemPreparationLatencyMs >= 0) sample.systemPreparationLatencyMs = systemPreparationLatencyMs;
    return { ...sample };
  }
  report() {
    return { clock: 'SERVER_RECEIPT', transportIncluded: true, maxSamples: this.maxSamples, samples: [...this.samples.values()].map((s) => ({ ...s,
      signalToTerminalMs: s.T_TERMINAL_RENDERED ? s.T_TERMINAL_RENDERED - s.T_SIGNAL : null,
      operatorReactionIncludingTransportMs: s.T_PREPARE_TRADE && s.T_TERMINAL_RENDERED ? s.T_PREPARE_TRADE - s.T_TERMINAL_RENDERED : null,
      signalToPlanMs: s.T_PLAN_READY ? s.T_PLAN_READY - s.T_SIGNAL : null })) };
  }
}
