# Prepared events and shadow execution

PAPER-only workflow: prepare the bookmaker/event/market/participant identity
before an edge exists. Anonymous W1/W2 requires explicit event-specific human
evidence through the existing calibration panel. No rule is shared with another
bookmaker, event or market. A price comparison cannot verify orientation.

`GET /api/preparation` lists matched binary markets even without a positive edge.
PREPARED identity is recorded as `EVENT_PREPARED` in Evidence Journal V2 and rebuilt
against current provider caches after restart. Historical identity never supplies
current prices. The queue displays MATCHED_UNPREPARED, HOT, SHADOW_EXECUTABLE or STALE.

Bookmaker and Polymarket callbacks invoke the same existing detector/calculator
in memory before the coalesced scanner and SQLite lifecycle writes. No provider
request is made by this observer. Normal full scans remain the correctness
fallback. Both legs use their original provider timestamps.

`GET /api/shadow/report` supplies bounded traces and correlated delta-to-decision
timing. `GET /api/shadow/summary` provides measured distributions. Decisions with
no associated matched event are excluded from latency samples, because no
calculation occurred; unverified calculations are included. Full trace evidence
is append-only JSONL, separate from the bounded API window.

OPPORTUNITY_ENTERED captures the first fresh threshold crossing. SHADOW_EXECUTION
requires prepared orientation, current freshness, threshold, VWAP, liquidity,
sizing and calculator economic gates. Six cached checkpoints target 250, 500,
1000, 2000, 3000 and 5000 ms, with actual observation delay recorded. They do not
refresh the provider source time. Survival tests the original fixed stake/share
allocation against the current book. The first exit is immutable; before/after
values show the changed leg. Open traces are right-censored at observation end.

`POST /api/shadow/prepare` with `shadowId` revalidates CURRENT cached sources and
returns a PAPER order-parameter preview: READY_TO_SUBMIT or STALE_REPRICE_REQUIRED.
It has no trader and does not submit or simulate a fill. Historical snapshots
cannot revive an expired shadow. The existing explicit VERIFY/execution APIs
retain their separate safeguards.

The assisted workspace shows the exact two legs, safe source-provided bookmaker
destination, stake, PM token/shares/cost and local browser toast. It presents a
source-freshness budget; remaining market lifetime is UNKNOWN. Capital scale
previews reuse the calculator at 2k/5k/10k/20k RUB and respect existing risk caps;
bookmaker acceptance limit is UNKNOWN, including when the connector has a
configured synthetic maximum. Actual configured capital is unchanged.

## Bounded validation

`node scripts/paper-shadow-validation.mjs --duration-ms=600000`
starts an owned normal runtime with explicit PAPER and Telegram hard-disable
environment, checks safety, polls localhost only, stops after five independent
bookmaker-event-side shadows or the bounded deadline, and stops at <=8 GiB free.
`--duration-ms=20000` performs a short smoke. No existing runtime is replaced.
PORT_CONFLICT fails closed. A private parent/child IPC flushes evidence before
shutdown; forced stop is reported separately. Reports/logs are local ignored data.

## Bookmaker navigation evidence

The existing API-Sport adapter currently supplies homepages for BetBoom, MelBet,
PARI and Marathon: level 0, no selection prefill, no stake prefill. A future
source-provided event/market/selection URL may raise the level; provider event ID
alone is insufficient to invent a URL. No browser sessions or site protections
are bypassed.

## Live canary readiness checklist

Real trading remains disabled. Before any tiny real assisted canary:

- Obtain current, independently verified event/market/selection orientation.
- Prove bookmaker direct navigation and selection/stake preparation without
  submitting; measure operator time against observed shadow survival.
- Revalidate both legs immediately before any action, including full-size PM
  depth, fees, FX and rounding; record book/version IDs.
- Agree an explicit tiny experimental stake and maximum unhedged exposure.
- Choose two-leg ordering only after measuring bookmaker acceptance/rejection
  and PM fill behavior; a shadow does not prove either.
- Implement/operator-test partial-fill handling, bookmaker rejection recovery,
  PM repricing and an emergency abort procedure without duplicate submissions.
- Preserve an audit record, explicit user confirmation and an exposure limit.
- Require measured independent shadow samples and survival beyond the measured
  preparation/interaction time. Software tests alone do not establish readiness.
