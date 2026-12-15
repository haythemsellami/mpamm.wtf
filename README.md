# propAMM · Monad — execution monitor

**Live at [mpamm.wtf](https://mpamm.wtf).**

A real-time dashboard for **propAMMs on Monad mainnet**: venues where a market maker (or the
oracle it anchors to) sets the price. Every pair is benchmarked against its **own exchange
reference**, converted into the pair's own terms (live stable cross and wrapped/native basis,
never a $1 peg). Four views: live execution quality per block (with a standard-DEX baseline),
filled volume and quote-update gas burn, swap markouts, and a markout leaderboard.

![mpamm.wtf — realtime execution comparison](docs/assets/dashboard.png)

One Rust service runs beside its own Monad node. It reads the node's Execution Events,
quotes every venue at each proposed block, counts each trade when its block is final with
exact gas, and serves the API, the live stream and the dashboard:

```
┌──────────────────────┐  Execution Events ring   ┌──────────────────┐   REST + WS    ┌────────────┐
│ Monad node (local)   │─────────────────────────▶│     service/     │───────────────▶│    web/    │
│ + JSON-RPC           │  discovery / cold seed   │ Rust · monad-evm2│  /api /stream  │ React tabs │
├──────────────────────┤                          │      SQLite      │                └────────────┘
│ Exchange feeds       │── reference books ──────▶│                  │
├──────────────────────┤                          │                  │
│ Hosted RPC           │── archive (history),  ──▶│                  │
│                      │   hot node (fallback)    └──────────────────┘
└──────────────────────┘
```

## Quick start

The dashboard against the service's API with synthetic live data (no chain, any OS):

```bash
npm install
(cd service && cargo run -p mpamm-api --example fake)   # API on :8787
npm -w web run dev                                      # http://localhost:5173
```

The real service needs a Monad node publishing Execution Events (Linux): building it is in
[service/README.md](service/README.md), hosting and deploying it in
[docs/deploy.md](docs/deploy.md), running it in [docs/runbooks.md](docs/runbooks.md). Tests:

```bash
(cd service && cargo test --workspace)
npm run typecheck && npm -w web run test:e2e:rust       # the dashboard's browser suite against the Rust API
```

## Add your venue

The service is venue-agnostic: **one module and one line** list a new protocol. Volume,
trades, markouts, the leaderboard, gas burn and the dashboard all follow, with its on-chain
history backfilled from the archive. Start with **[docs/venues.md](docs/venues.md)**.

## Docs

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | How it works and why: Execution Events, one-block quotes, trades at finality, exact gas, the store, the stream |
| [docs/venues.md](docs/venues.md) | Writing a venue module: the trait, correctness rules, history and gas repairs, verification |
| [docs/deploy.md](docs/deploy.md) | Hosting the service: the node host, the TLS proxy, files and settings, build, deploy and rollback, seeding the database |
| [docs/runbooks.md](docs/runbooks.md) | Operations on the node host: health and alerts, deploy and rollback, node upgrades, fallback mode, history repairs, replication, parity |
| [docs/history/rebuild-plan.md](docs/history/rebuild-plan.md) | How the service was built: milestones, what each proved, the DevOps tracker |
| [docs/legacy/](docs/legacy/) | The TypeScript service (`server/`) it replaced: adapters, design spec, architecture, and its Railway hosting ([deploy.md](docs/legacy/deploy.md): production until the switch-over, then the standby) |

The pixel-level design source lives under [`design/`](design/).

## License

[AGPL-3.0-only](LICENSE). Fork it, modify it, build on it — but if you run a
modified version as a network service, the AGPL requires you to offer your
users the complete corresponding source. Improvements stay public, the same
way this project is.
