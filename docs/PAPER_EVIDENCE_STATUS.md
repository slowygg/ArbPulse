# ArbPulse PAPER evidence status

The evidence center is read-only and uses local PAPER soak JSONL, local runtime health, freshness diagnostics, bookmaker latency diagnostics, and calibration records. It does not enable trading or make provider requests.

Commands:

- `npm.cmd run paper:decision-report`
- `npm.cmd run paper:decision-report -- --json`

The current report remains conservative while the soak is incomplete. W1/W2 orientation, representative LIVE calibration, and verified executable PAPER evidence remain separate blockers until local evidence resolves them.
