# ArbPulse

Local research terminal for studying market-data normalization, opportunity detection and simulated execution across heterogeneous sources. **Paper-mode prototype; no real orders.**

[Русская документация](README.ru.md) · [Architecture](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Release notes](CHANGELOG.md)

## Scope

- Mock bookmaker connector and public Polymarket Gamma/CLOB market-data connector (no account credentials required).
- Event and market normalization, matching, quote freshness checks, VWAP and fee-aware calculations.
- WebSocket updates, SQLite persistence, opportunity lifecycle tracking and simulated execution plans.
- Local web interface with configurable paper risk limits and simulated P&L.

The bookmaker feed is simulated. This prototype does not demonstrate live cross-source profitability, and simulated results do not predict real outcomes. It is not a production trading system.

## Quick start (offline demo)

Requirements: Node.js 22.5+ (Node.js 24 LTS recommended), npm.

PowerShell:
```powershell
Copy-Item .env.example .env
$env:ARBPULSE_POLYMARKET_MODE = 'mock'
npm start
```

macOS / Linux:
```sh
cp .env.example .env
ARBPULSE_POLYMARKET_MODE=mock npm start
```

Open http://localhost:8787 on the same machine. The mock configuration requires no API credentials or external market feed.

```sh
npm test
```

The optional public market-data mode uses network requests. Keep the server on a trusted local machine; do not expose it directly to the internet. Real orders are outside this release's scope.

## Project layout

| Directory | Purpose |
| --- | --- |
| app/ | HTTP API, WebSocket server and application bootstrap |
| connectors/ | Market-data interfaces and source implementations |
| normalization/, matching/ | Event and market identity |
| arbitrage/ | Calculation, rounding and VWAP |
| opportunities/, execution/ | Lifecycle and paper execution |
| storage/ | SQLite persistence |
| web/ | Browser interface |
| test/ | Node.js test suite |

## Current limitations

The bookmaker source is mock-only, source identity matching is limited, and the USDC/RUB rate is a configurable assumption. Real fees, settlement rules, execution and access restrictions are not modeled exhaustively. No performance or profitability claims are made.

## License

MIT; see [LICENSE](LICENSE). Third-party data and services remain subject to their own terms.
