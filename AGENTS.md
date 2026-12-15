# Agent guide — mpamm.wtf

Real-time propAMM dashboard for Monad. One Rust service (`service/`) runs beside its own
Monad node: it reads the node's Execution Events ring, quotes every venue at each proposed
block, counts each trade when its block is final (with exact gas), keeps everything in
SQLite, and serves the REST API, the `/stream` WebSocket and the dashboard (`web/`, Vite +
React). `shared/` holds the dashboard's types and the pair/token registry
(`shared/registry.json`, compiled into the service). Everything is keyed by `venueId`:
venues live ONLY in `service/crates/venues/src/`; the core and the dashboard never name one.

How it works and why: [docs/architecture.md](docs/architecture.md). The host, the TLS
proxy, settings and deploys: [docs/deploy.md](docs/deploy.md). Operations:
[docs/runbooks.md](docs/runbooks.md).

`server/` is the TypeScript service this replaced. It serves `mpamm.wtf` from Railway until
the switch-over, then stays the standby until it's retired; its docs are in
[docs/legacy/](docs/legacy/) and its hosting in [docs/legacy/deploy.md](docs/legacy/deploy.md).
Add no features there. While it still serves production, a venue or pricing change lands
on both sides (see *Parity with production*).

## Commands

```bash
cd service && cargo test --workspace                     # macOS or Linux, everything but the ring adapter
service/scripts/cargo-linux.sh fmt --all --check         # fmt and clippy in the Linux container: run both,
service/scripts/cargo-linux.sh clippy --workspace --all-targets -- -D warnings   # and commit only when all three pass
cd service && cargo run -p mpamm-api --example fake      # synthetic live API on :8787, no chain …
npm -w web run dev                                       # … for the dashboard on :5173
npm run typecheck && npm run build                       # web and shared
npm -w web run test:e2e:rust                             # the dashboard's browser suite against the Rust API
service/scripts/build-linux.sh                           # release binaries → service/dist/ (never build on the node host)
service/scripts/deploy.sh <node-host>                    # binary, settings, dashboard and tools; --rollback
```

Node ≥ 22 for the web workspace. `service/README.md` lists the crates and every
`mpamm-tools` command.

## The task most contributors have: add or change a venue

Follow **[docs/venues.md](docs/venues.md)** exactly. The non-negotiables:

- One module in `service/crates/venues/src/` and one line in `all()`. **No core edits.**
- Emit only REGISTERED pairs (`registry.pair_of`); an unregistered market is dropped. A
  new market goes in `shared/registry.json` first.
- Deterministic trade ids (`venue-txHash-logIndex`, the block-level log index): every
  dedup and repair depends on them.
- Errors are load-bearing: `NotReady` or `Decode` HOLDS the block (nothing of it is
  written) and it is read again. Never swallow an error that would silently undercount
  trades; never fail a block for one malformed log (skip it).
- `decode` is pure (no chain reads). Discovery MERGES into the venue's state, never
  replaces it (it re-runs every 10 minutes). Every quote read goes through `QuoteCx.exec`
  (`CallExecutor`, pinned to the block hash with explicit `CALL_GAS = 8_000_000`) — never
  make raw `cx.rpc.*` calls inside `quote()`. Live quoting runs in-process on `monad-evm2`
  over `StateMirror` (M17) and never over RPC: a batch the mirror can't answer yet fails
  `NotReady` and the venue misses that block, so return a batch error before it can cool a
  leg or trip an outage latch.
- A protocol that **redeploys** keeps its venue id (renaming deletes its history): add a
  generation and compose both (`generations.rs`; Metric is the reference).
- A change to what a venue decodes ships its own `HistoryRevision`; a change to its gas
  sources ships a `GasRevision`. Each is applied once per database on the next boot,
  from the hosted archives. A gap no code change describes is an operator replay
  (`history_reset` in `mpamm.toml`, docs/runbooks.md → *History repairs*).
- Verify on the real chain before claiming done: fixture tests from real recorded logs
  (no network), `mpamm-tools verify-venue`, and one trade's `usd`, `baseAmount` and
  `execPx` recomputed by hand from its raw log. Decimals and scaling are where every
  venue bug lives.

## Conventions and gotchas

- **Comments explain constraints, not narration.** Match the existing density and voice;
  most files open with a comment on why they are the way they are.
- **Monad gas rule**: the chain charges the gas limit, and receipts report
  `gasUsed == limit`. The service costs every quote-update transaction exactly from its
  final block (limit × price paid); `mpamm-tools gas-day` recounts a day from receipts.
- **References are pair-terms** ([docs/architecture.md](docs/architecture.md)): never
  compare an on-chain USDC price to a raw USDT exchange price; `pricer.pair_mid(market)`
  is the bps anchor.
- **USD for a crypto-quoted leg comes from `cx.pricer.usd_for_token`**, never from a
  reference directly. It is priced as of the block's proposal time, and a closed day
  replayed by a history repair is priced from the exchanges' archives at each trade's
  time. Priced any other way, a late decode lands at "now": the 2026-11-12 gap came out
  10–12% low on MON- and ETH-quoted markets that way, and BTR's backfill 24.5%.
- **The store is long-format** (`(utc_day, venue_id)` rows): venue changes never alter its
  shape. Migrations are additive only. **The cursor commits in the same transaction as
  its block's trades, volume, gas and venue state**, which is what makes every restart
  resume exactly; keep that invariant in anything new. Never boot on an empty database:
  migrate or restore one (docs/runbooks.md).
- **Notes are developer telemetry**: `state.notes` on `/api/markets` and the log, one
  event each with a code, URLs stripped, never on the stream. Numbers that move every
  block (lag, quote timings, the archive pool, fallback mode) are on `/api/health`:

  ```bash
  curl -s localhost:8787/api/markets | jq '.state.notes[] | select(.level=="warn")'
  curl -s localhost:8787/api/health  | jq '{status, alerts, lagBlocks, pipeline}'
  ```
- **The stream is the biggest cost centre: frame size is a budget.** It fans out to every
  open tab several times a second, so a field added to a `state` or `quotes` frame is
  multiplied by tabs × blocks × forever. The registry ships once on the hello frame,
  maintainer telemetry never ships, snapshots belong on REST (compressed by the service).
  `service/crates/api/tests/stream.rs` holds a recorded Execution tab to its byte budget.
- **Three kinds of RPC, and the choice matters.** Live quotes run in-process via
  `monad-evm2` over a ring-fed `StateMirror` (M17); the local node (the ring, and JSON-RPC
  at `127.0.0.1:8080`) handles discovery, hydrating the mirror (account and storage reads
  pinned to a block hash), gap repairs, and the optional shadow check (`evm_shadow_sample`,
  0 by default), keeping about 17 hours of blocks.
  The archive pool (`MPAMM_ARCHIVE_RPC_URL`, then `MPAMM_ARCHIVE_RPC_BACKUP_URL`) serves
  anything older: history repairs, backfill, a catch-up after a long outage. The hosted
  hot node (`MPAMM_HOT_RPC_URL`) is only for fallback mode, when the local node goes quiet
  or falls behind: final blocks and wrapper rates, never quotes. Hosted URLs carry keys:
  they come only from the environment, and `mpamm-chain` errors never carry a URL.
- Dashboard colours come from each venue's registry entry per theme; new colours must be
  distinct and colour-blind safe in both themes. The dashboard reads ONLY the API.

## The node host

- Reached through the operator's ssh config. **The repo is public**: never name the host,
  its IPs, RPC URLs or keys in code, commits, docs or PRs.
- **`internal/` is NEVER committed.** It is gitignored and holds what this public repo
  can't: `internal/v2-deployment.md` (which host, how to reach it, what runs where, its
  current state). Read it before any work on the host and update it when the host
  changes. Never `git add -f` anything under `internal/`, never copy or move its content
  to a tracked path, never quote it in commits, docs, PRs or issues. A fresh clone has
  no `internal/`: ask the user for it rather than guessing.
- Commands run as `mpamm`; the service is `mpamm.service`, which we may only start, stop
  and restart. Settings: `/var/lib/mpamm/mpamm.toml`, installed by `deploy.sh` from
  `service/deploy/mpamm.toml`. Secrets: `mpamm.env` (DevOps', root-only: the archive
  URLs) and `mpamm.local.env` (ours, owned by `mpamm`, loaded second so it wins). Never
  print or copy either.
- Never build on the host: a release build takes the node's cores.
- The host's layout, the TLS proxy, every setting and how a build gets there are in
  [docs/deploy.md](docs/deploy.md). Everything operational (health, alerts, deploy and
  rollback, node upgrades, fallback mode, history repairs, replication, host loss) is in
  [docs/runbooks.md](docs/runbooks.md).

## Parity with production

While `server/` serves `mpamm.wtf`, `service/scripts/parity-loop.sh` diffs the service
against production's public API on the host every 4 hours: trades id for id, every field,
and volume per venue-day. USD on crypto-quoted markets can differ when the quote token
moves fast (each side prices it at its own moment). Anything else (a trade on one side
only, a stable-quoted USD, a swap count) means a change landed on one side only: port it.

## Verification bar

"Done" means demonstrated: tests, fmt and clippy green; the change exercised end to end
(the fake API and the browser suite for the dashboard, `mpamm-tools` on the live chain for
chain paths, the node host for anything operational); and for anything touching money
math, one real example hand-verified against the chain or the explorer.
