# mpamm service (Rust)

The service described in [docs/architecture.md](../docs/architecture.md): one Rust
service beside its own Monad node, reading Execution Events. This directory is a Cargo
workspace.

| Crate | What it does |
| --- | --- |
| `mpamm` | The service binary: the ring reader on a pinned core, the commit pipeline, the quote engine, markout aging and rediscovery on the async runtime, one SQLite writer thread, and the REST API and stream (plus the built dashboard with `--web-dist`) through `mpamm/src/source`. |
| `crates/ring` (`mpamm-ring`) | The event model, the watch set (logs, calldata, and `StateFilter` + `watch_gen` swapped at `BLOCK_START`), and the block tracker: block assembly, block-level log indexes, canonically sorted state diffs, commit states, abandoned proposals, and heights the ring lost (`Missing`), reported strictly in order. `sdk.rs` reads the node's ring and `follow.rs` is the reader thread's loop (Linux only); everything else builds and tests anywhere. |
| `crates/core` (`mpamm-core`) | `FinalBlock`, identical whether read from the ring or over RPC, the `CallExecutor` trait, and the `Venue` trait. |
| `crates/evm` (`mpamm-evm`) | Quote reads in process, behind `CallExecutor`. `StateMirror` follows what quotes read from the ring's state diffs: a base at the newest final block (only ever read at a final block's hash, once the ring copied the key into it), an overlay per proposal by consensus id and parent hash, code by hash and the last 256 block hashes; anything lost invalidates it. `EvmExecutor` runs every venue's calls on Category Labs' `monad-evm2` over it, on `rayon` pools of its own (fast, bulk and depth, `evm_threads` in all), as `eth_call` runs them, and never over RPC: a call whose reads didn't change reuses its answer, a batch the mirror can't answer yet fails `NotReady` (the node is read only to fill the mirror, each key at most once per pass and thread), and an optional sampled shadow check against the node reports a venue that differs. |
| `crates/pipeline` (`mpamm-pipeline`) | Final blocks in strict order: RPC repair (local node, then archive), venue decode, exact gas and attribution, one commit per block; holds instead of skipping. |
| `crates/venues` (`mpamm-venues`) | The 11 venue modules (discovery, watch set, decode, gas sources, quotes), each verified on live blocks. How to write one: [docs/venues.md](../docs/venues.md). |
| `crates/pricing` (`mpamm-pricing`) | Bybit, Binance and Kraken feeds, the pair-terms reference, the price history marks and late decodes read, wrapper rates, and the exchanges' archives (Bybit book dumps, Binance klines; cached per day on disk) with the closed-day pricer history replays use. |
| `crates/quotes` (`mpamm-quotes`) | Each proposed block quoted over `CallExecutor` (`monad-evm2` live, `RpcExecutor` in the tools) in two phases: every venue's job over the watched selections, which the block's frame waits for, then each venue's rotating share of its markets for the full matrix and the history. Every read pinned to its hash, a deadline per job; each answer announced as it finishes. Depth curves (`depth`): the same quotes over a 25-size grid, for the markets someone watches, a pass per block. |
| `crates/markouts` (`mpamm-markouts`) | Markouts at each horizon and the −5…+15 s curve, marked at the proposal time from the price history; after the fact from the exchanges' archives for marks the history couldn't give (trades repaired after an outage, from before a restart). |
| `crates/analytics` (`mpamm-analytics`) | The leaderboard and markout-curve aggregations, pinned by a golden test. |
| `crates/store` (`mpamm-store`) | SQLite: every trade, daily volume and gas, the cursor, revisions, venue state; one transaction per final block; what history repairs write, a day per transaction with their cursor. |
| `crates/history` (`mpamm-history`) | History repairs and backfill: the archive pool (primary and backup, log ranges of `archive_chunk` blocks, 1,000 by default, failover, a head check, never skipping), the planner (venues' dated revisions, a new venue's lifetime, operator replays, gas revisions; a migrated database's markers adopted), and the executor (a venue's days re-decoded on an instance of its own, priced as of each block, written a day at a time; a gas revision's days re-costed with the build's gas rules, each once it is committed through). |
| `crates/registry` (`mpamm-registry`) | The market registry, compiled in from `shared/registry.json`, with its lookups pinned by a golden test; the attribution tables (routers, MEV infrastructure and operators), compiled in from `attribution.json`. |
| `crates/types` (`mpamm-types`) | Data types in the API's JSON shapes (`shared/src/index.ts`), REST and stream payloads included. |
| `crates/api` (`mpamm-api`) | The HTTP API and `/stream` protocol (`mpamm.v2.gzip` / `mpamm.v2.json`) on axum, behind the `ApiSource` trait, and the built dashboard's files (`dashboard`: hashed bundles immutable, everything else revalidated, the build's Brotli and gzip copies). `cargo run -p mpamm-api --example fake` serves synthetic live data on 127.0.0.1:8787 for `bun run --cwd web dev`. |
| `crates/chain` (`mpamm-chain`) | JSON-RPC over HTTP (calls, batches, block headers). Errors never carry a URL, so hosted keys can't reach a log. |
| `tools` (`mpamm-tools`) | Verification: `decode-range` (a block range's trades, decoded as the pipeline decodes them) and `quote-at` (one block's quotes), `gas-check` (a block range's gas against a receipts recount), `gas-day` (a UTC day's gas for every venue against a receipts recount and the day's stored rows), `verify-venue` (a venue module's live checklist), `evm-parity` (venues quoted at one final block in process on `monad-evm2`, on the shipped `evm_threads` unless `--evm-threads` says otherwise, once the mirror has warmed, and on the node, call by call and row by row), `parity` (the service against production's API), `depth-at` (depth curves at one block; `--follow-secs` measures a pass's cadence and cost), `archive-marks` (trades marked from the exchanges' archives), `migrate` (the TypeScript service's database into this schema), `repair` (a database's history repairs run as the service runs them, on a copy; `--gas venue:day` rehearses a gas re-costing), `stream-load` (many viewers on the stream at once: bytes, gaps, cuts, proposal → receive), `record-stream` (one Execution tab's stream saved for the byte-budget test), `relabel` (stored UNKNOWN trades attributed again after an attribution change). |
| `reader` (`mpamm-reader`) | A diagnostic: follows the ring, records each height's timeline, repairs lost heights over RPC, and writes daily files, a cursor and a health file. Decodes no venue data. |

The execution-event SDK (`monad-event-ring`, `monad-exec-events`) is pinned to the
node's own release tag in `Cargo.toml` (`v0.16.5`). The ring's schema hash ties a
build to a node version: upgrade the tag together with the node.

## Build and test

On any machine, for everything but the ring adapter:

```bash
cargo test --workspace            # from service/
```

For Linux (the SDK, the reader binary, clippy), in a container with the SDK's
toolchain (Ubuntu 24.04, clang-19, CMake):

```bash
service/scripts/cargo-linux.sh test --workspace
service/scripts/cargo-linux.sh clippy --workspace --all-targets -- -D warnings
service/scripts/build-linux.sh    # release binaries → service/dist/
```

Never build on the node host: a release build would take the node's cores. The
first container run fetches the Monad repository with its submodules, which is
slow; later runs reuse the cached volumes.

## Run the service on the node host

`mpamm.service` runs `/var/lib/mpamm/bin/mpamm` (since 2026-11-30). A deploy installs a
build with its settings (`service/deploy/mpamm.toml`, `service/deploy/litestream.yml`), the
dashboard (`web/dist`) and `mpamm-tools`, restarts the unit, checks health, and puts the
previous set back if it never becomes healthy (the host's layout, the TLS proxy and every
setting: [docs/deploy.md](../docs/deploy.md)):

```bash
bun run build && service/scripts/build-linux.sh
service/scripts/deploy.sh <node-host>                  # --rollback: the previous set
ssh <node-host> 'curl -s 127.0.0.1:8787/api/health'
ssh -N -L 18787:127.0.0.1:8787 <node-host>             # the dashboard at http://localhost:18787
```

A stopping service can take up to 10 s (it finishes the block in flight). Until the
cutover, the check against production's public API, per venue over the blocks both have
finished (also run every 4 hours by `service/scripts/parity-loop.sh`, docs/runbooks.md →
*Parity before the cutover*):

```bash
ssh <node-host> 'sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools parity --db /var/lib/mpamm/data/mpamm.db --hours 24'
```

Every route the dashboard reads, against production's (shapes path by path; the venue
registry and the leaderboard by value):

```bash
ssh -N -L 18787:127.0.0.1:8787 <node-host> &
service/tools/compare-rest.py --service http://localhost:18787
```

Health statuses, alerts and what to do about each are in
[docs/runbooks.md](../docs/runbooks.md).

The dashboard's browser suite runs against the API without a chain (the API's fake example
serves the built app): `bun run --cwd web test:e2e`.

Settings come from flags, then the `[service]` table of `/var/lib/mpamm/mpamm.toml`
(`db`, `ring`, `rpc_url`, `archive_url_env`, `archive_backup_url_env`, `hot_url_env`,
`archive_concurrency`, `archive_chunk`, `history_reset`, `reader_cpu`, `http`, `web_dist`,
`finalize_wait_ms`, `stall_secs`, `quote_deadline_ms`, `depth_min_interval_ms`,
`archive_cache`, `litestream`, `litestream_config`, `litestream_addr`, `replica_url_env`,
`evm_shadow_sample`, `evm_threads`), then defaults. Hosted URLs are read
only from the environment, by the variable names those settings give (defaults
`MPAMM_ARCHIVE_RPC_URL`, `MPAMM_ARCHIVE_RPC_BACKUP_URL`, `MPAMM_HOT_RPC_URL`,
`MPAMM_REPLICA_URL`), and never printed. The unit loads them from
`/var/lib/mpamm/mpamm.env` (DevOps') and `/var/lib/mpamm/mpamm.local.env` (ours, loaded
second). Litestream's pinned binary is installed by `deploy.sh` after
`service/scripts/fetch-litestream.sh`.

Replication: with `litestream` set and the replica URL in the environment, the service
runs Litestream as its child, which copies the database's write-ahead log to object
storage (`mpamm/src/replication.rs`; operations in
[docs/runbooks.md](../docs/runbooks.md) → *Replication and restore*).

Markouts the live history couldn't give (trades repaired after an outage, from before a
restart) are filled from the exchanges' public archives every 10 minutes, once published
(Bybit's book dumps the next day, Binance klines as they close). The service fetches them
over HTTPS and caches the reduced days under `archive_cache` (default
`/var/lib/mpamm/archives`, ~7 MB a day, pruned after 9 days).

## Run the reader on the node host

```bash
scp service/dist/mpamm-reader <node-host>:/tmp/
ssh <node-host> 'sudo -u mpamm install -D -m 0755 /tmp/mpamm-reader /var/lib/mpamm/bin/mpamm-reader'
ssh <node-host> 'sudo -u mpamm /var/lib/mpamm/bin/mpamm-reader --cpu 0 --duration-secs 600'
```

`--cpu 0` pins it to the one core no node daemon is pinned to on our first node
host. It stops cleanly on SIGTERM or SIGINT (writing what it holds and the
cursor), and resumes from `cursor.json` on the next start: from the ring if the
height is still there, otherwise from the ring's oldest block with the heights in
between repaired over RPC (`--fresh` starts at the newest block instead).

Repairs read the local node (`--rpc-url`, default `http://127.0.0.1:8080`), then
the hosted archive named by the environment variable in `--archive-url-env`
(default `MPAMM_ARCHIVE_RPC_URL`; its value is never printed).

Output goes to `/var/lib/mpamm/reader/` (`--out-dir`):

- `blocks-YYYY-MM-DD.jsonl`: one line per settled height (`final` from the ring,
  `repaired` over RPC with the reason) or losing proposal (`abandoned`). After a
  crash a few lines past the cursor can repeat; keep the last line per height.
- `summary-YYYY-MM-DD.jsonl`: one line per interval (also printed to stdout):
  percentiles, gaps, repairs, unrepaired heights, reader lag, ring depth.
- `authors.json`: arrival delay per proposer key, to join with validator locations.
- `cursor.json`: the first height not yet written.
- `health.json`: rewritten every second: `ok`, `repairing`, `stalled`, `no_ring`
  or `stopped`, with reader lag and the unrepaired heights.

Daily files older than `--keep-days` (30) are deleted.

`arrival_ms` uses the proposer's clock (`proposal_epoch_nanos`) against this host's
clock, so it includes their NTP offsets; every other duration is measured on one clock.
