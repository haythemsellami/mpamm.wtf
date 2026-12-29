# mpamm.wtf

**Live at [mpamm.wtf](https://mpamm.wtf).**

Real-time execution monitor for **propAMMs on Monad mainnet**: venues where a market maker
or oracle sets the price on-chain. Every pair is benchmarked against its own exchange
reference (Binance, or Kraken for tokenized equities) converted into the pair's own quote
and wrapper basis, never a $1 peg.

Tracked across crypto, stablecoin, gold (`XAUt0`), FX (`EURW`), and tokenized-equity
(`xStocks`) markets for 10 propAMMs (LFJ POE, Clober, Metric, Hanji pAMM Vault, Lunarbase,
ThogAMM, Capricorn pAMM, Crystal Vault, WOOFi sPMM, and BTR) alongside Uniswap v4 and
Kuru v2 baselines. See [`service/crates/venues/src/lib.rs`](service/crates/venues/src/lib.rs) and
[`shared/registry.json`](shared/registry.json) for the live roster.

![Execution in the Standard view: what $1,000 buys at each venue, and what each size costs](docs/assets/dashboard.png)

## What it shows

Every page has two views, on desktop and phone, light and dark. **Standard**, the default,
answers in plain words: what a trade gets you, and who came out ahead. **Pro** puts the full
tables, filters, and charts on one dense screen.

![Execution in the Pro view: live quotes, depth, and spreads for one market](docs/assets/dashboard-pro.png)

1. **Execution** — What each venue gives for a trade of a chosen size, against the pair's
   exchange reference: quotes that follow every block, the spread range over the last
   5 minutes, and live depth curves (up to `$100k` in Pro).
2. **Volume** — Filled notional up to the latest block by UTC day, week, or month, running
   totals, market share, and the gas each venue burns updating its quotes, in MON.
3. **Markouts** — Each trade's price against the market at `0s`, `5s`, `10s`, `30s`, and `60s`
   after it, and whether it came through a router.
4. **Leaderboard** — Venues ranked by their markout `5s` after each trade. Pro adds the other
   horizons, `-5s` to `+15s` markout curves, and the best and worst single trades.

## Architecture

One Rust binary (`service/`) runs beside a dedicated Monad full node. It reads the node's
Execution Events ring directly, maintains a local `StateMirror` to quote every venue in
process on `monad-evm2` at each proposed block (no RPC round-trips per quote), commits
finalized trades, exact gas, and cursor state atomically to SQLite, and serves the REST
API, WebSocket stream, SSE depth feed, and built dashboard from one process.

```text
┌──────────────────────┐  Execution Events ring   ┌────────────────────┐   REST / WS / SSE    ┌────────────┐
│ Monad node (local)   │─────────────────────────▶│      service/      │─────────────────────▶│    web/    │
│ + JSON-RPC           │  discovery / mirror fill │ Rust · monad-evm2  │ /api /stream /depth  │ React UI   │
├──────────────────────┤                          │       SQLite       │                      └────────────┘
│ Binance · Kraken     │── live books ───────────▶│                    │
│ Binance · Bybit      │── archives (history) ───▶│                    │
├──────────────────────┤                          │                    │
│ Hosted RPC           │── archive (history),  ──▶│                    │
│                      │   hot node (fallback)    └────────────────────┘
└──────────────────────┘
```

## Quick start

Run the dashboard locally against synthetic live data (no Monad node required, macOS or
Linux). Requires Rust, **Bun** (pinned in `package.json`), and **Node ≥ 24** (for Vite,
Vitest, and Playwright):

```bash
bun install
(cd service && cargo run -p mpamm-api --example fake)   # synthetic API + stream on :8787
bun run --cwd web dev                                   # dashboard on http://localhost:5173
```

### Tests and checks

```bash
(cd service && cargo test --workspace)                  # Rust workspace (everything except ring SDK)
bun run typecheck && bun run test                       # TypeScript check + Vitest unit tests
bun run --cwd web test:e2e                              # Playwright suite against the Rust fake API
```

The real service runs on Linux beside a Monad node publishing Execution Events. Building
with the Linux ring SDK, running `fmt` and `clippy`, and verifying venues against live RPC
with `mpamm-tools` are covered in [service/README.md](service/README.md).

## Add a venue

The core and dashboard are venue-agnostic. Adding a protocol takes **one module** under
`service/crates/venues/src/` and **one line** in `all()`. Live quotes, depth curves,
volume, exact gas burn, markouts, leaderboard stats, and archive history backfill follow
automatically. Start with **[docs/venues.md](docs/venues.md)**.

## Repository layout

| Path | Contents |
| --- | --- |
| [`service/`](service/) | Rust Cargo workspace: `mpamm` binary, ring reader, `monad-evm2` quote engine, venues, SQLite store, API, and `mpamm-tools` CLI |
| [`web/`](web/) | Vite + React dashboard, unit tests, and Playwright E2E suite |
| [`shared/`](shared/) | Shared API types and [`registry.json`](shared/registry.json) (compiled into the Rust service and imported by the dashboard) |
| [`docs/`](docs/) | Architecture, venue guide, deployment, and operations runbooks |
| [`design/`](design/) | Design source for the v2 dashboard, Standard and Pro (Claude Design files; start at `Ticket.dc.html`) |
| [`infra/`](infra/) | Edge cache worker for immutable analytics aggregates |

## Docs

| Document | Covers |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | System design: Execution Events, `StateMirror` + `monad-evm2` quotes, depth curves, finality, exact gas, store, and stream protocol |
| [docs/venues.md](docs/venues.md) | Writing a venue module: trait contract, error rules, history and gas revisions, and live verification |
| [service/README.md](service/README.md) | Crate map, Linux container builds, `mpamm-tools` commands, and host binaries |
| [docs/deploy.md](docs/deploy.md) | Node host layout, TLS proxy, configuration, GitHub Actions releases, deploy/rollback, and database seeding |
| [docs/runbooks.md](docs/runbooks.md) | Operations: health and alerts, node upgrades, fallback mode, in-process quoting, history repairs, and Litestream restores |

## License

[AGPL-3.0-only](LICENSE). Fork it, modify it, build on it — if you run a modified version
as a network service, the AGPL requires offering users the complete corresponding source.
