# Architecture

The main-branch preview separates source interfaces from normalization, matching, calculations, persistence and simulated execution.

```mermaid
flowchart TD
  A[Mock bookmaker feed] --> C[Normalization and matching]
  B[Public market data or mock order books] --> C
  C --> D[Freshness and calculation]
  D --> E[Opportunity detector]
  E --> F[SQLite repositories]
  E --> G[Paper execution engine]
  G --> F
  F --> H[HTTP API and WebSocket]
  E --> H
  H --> I[Local browser terminal]
```

The sources are not equivalent in the default configuration: the bookmaker feed is synthetic, while the optional public market-data source is external. Offline mode uses mock order books too. All execution is simulated in this preview.

The diagram is architectural documentation, not a screenshot of a running system.
