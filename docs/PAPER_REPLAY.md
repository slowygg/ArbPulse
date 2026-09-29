# Offline PAPER replay

Replay reads recorded local PAPER soak JSONL only. It neither calls providers nor changes live scanning.

It can reconstruct observed candidate timelines and apply offline policy filters. An observed-only delay result reports `EXECUTION_PRICE_UNKNOWN` when no later recorded quote exists. Carry-forward is explicitly `ASSUMPTION_ONLY`.

Historical Polymarket depth is usually unavailable, so replay never treats a top-of-book price as full-size VWAP evidence. Raw arbitrage, observed survival, and verified executable evidence remain separate.

Examples: `npm.cmd run paper:replay -- --session=ID --json`; `npm.cmd run paper:replay:compare -- --session=ID`.
