# mpamm.wtf rebuild — implementation plan

How the rebuild in [architecture.md](../architecture.md) gets built: milestones in order,
the tasks in each, what "done" means, and what waits on DevOps. The spec says *what*
and *why*; this file says *how* and *in what order*. Tick a box when its work is on
`v2` (PR #176); a milestone is done only when its **Done when** checks pass.

Status as of 2026-12-15: the service runs on the node host under `mpamm.service` with
all 11 venues quoting in process (M17), on production's migrated database, deployed and
rolled back with the script, with history repairs proven through the hosted archives, and
public at `beta.mpamm.wtf` behind DevOps' nginx since 2026-12-14. **Decided 2026-12-02:**
the time-gated runs stop (M1's 7-day reader run, M8's 7 identical parity days); instead
the service goes public at `beta.mpamm.wtf` and runs beside today's production for a
while before `mpamm.wtf` moves to it (M15). **Decided 2026-12-14:** promote M17
(in-process EVM quoting via `monad-evm2` over a ring-fed `StateMirror` behind
`CallExecutor`) ahead of M15 instead of waiting on more `monad-rpc` cores.

**The node keeps about 17 hours of history** (it served blocks from 125,604,242 when the
head was 125,811,220). Repairs beyond that, a catch-up after a long outage, and history
replays read the hosted archives (their URLs in the unit's env file since 2026-11-30).

## Ground rules

- **One branch, one PR.** All rebuild work lands on `v2` and in PR #176, which merges
  into `main` only after M15. Today's system on `main` keeps serving until then.
- **The repo is public.** No host names, IPs, RPC URLs, keys or internal node names in
  code, commits, docs or the PR.
- **Correctness first.** Every item in the spec's *Correctness requirements* must hold.
  Today's system is the reference: phase gates compare against it, never against our
  own expectations.
- **Built off the node host.** Release builds come from CI (or `service/scripts/build-linux.sh`
  until CI exists), never from compiling on the host.
- **SDK pinned to the node.** `monad-event-ring` / `monad-exec-events` use the node's
  release tag. A node upgrade means a rebuild against the new tag, shipped together.
- **Measure, then claim.** Every latency or parity statement in a commit or the PR is
  backed by a run on the host or a recorded fixture.

## Milestones at a glance

| # | Milestone | Phase | Depends on | Waits on DevOps for | Status |
| --- | --- | --- | --- | --- | --- |
| M1 | Reader hardening and the 7-day gate run | 1 | — | — | Done: gate run stopped after 5 days 7 hours with no gap (12-02) |
| M2 | CI, release artifacts, deploy script | 1 | — | registry credentials (publishing only) | Deploy and rollback rehearsed on the unit (11-30, 12-01); publishing waits for credentials |
| M3 | Service skeleton: crates, config, store, commit pipeline, registry | 2 | M1 | — | Done |
| M4 | Pricing: exchange feeds, references, late-decode pricing | 2 | M3 | — | Done (archives → M7; USD parity checked in M8) |
| M5 | Venue discovery and decode ports (11 venues) | 2 | M3, M4 | — | Done: all 11 ported, each passing `verify-venue` live |
| M6 | Exact gas and attribution | 2 | M5 | — | Done: 11-28, 11-29 and 11-30 exact against the chain |
| M7 | Markouts and analytics | 2 | M4, M5 | — | Built, archives included |
| M8 | Shadow run and daily parity (phase-2 gate) | 2 | M5–M7 | — | Shadow run under `mpamm.service` since 11-30; 7-day count and parity loop stopped 12-02 (the beta replaces them) |
| M9 | Quote engine | 3 | M3, M4 | — | Built, with depth curves |
| M10 | Venue quote ports and same-block parity (phase-3 gate) | 3 | M5, M9 | — | All 11 ported and identical; p90 over local `monad-rpc` hit 95–120 ms (450 ms/block across 4 cores) → solved by M17 (under 46 ms in process on the host, 12-15) |
| M17 | Zero-RPC quoting (`CallExecutor` + `monad-evm2` `StateMirror`) | 3 | M10 | — | Live on the host (12-15): every venue quotes in process with no RPC quote fallback, the mirror's node reads flat once warm, per-venue quote p90 under 46 ms once warm, and `evm-parity` on the host identical for all 11. Left: `monad-rpc` measured idle and the optional 24 h shadow check |
| M11 | Stream and REST | 4 | M8, M10 | — | Today's REST and v2 stream ported, byte budget locked; REST parity converging (leaderboards) |
| M12 | Frontend on the service | 4 | M11, M17 | — | Dashboard unchanged on the Rust API; render rules and timing done; one shared stream (11-29), today's protocol kept (11-30); 200 ms latency target waits on M17 |
| M13 | Data migration and replication | 4 | M8 | — | Done (2026-12-15): migrated production DB live; history repairs proven through hosted archives; Litestream replicating live to an S3-compatible bucket (1.00 GB restore drill passed in 39.6 s) |
| M14 | Operations readiness | 4 | M11, M13 | hot node key and WebSocket, TLS hostname, on-call | Alerts, notes, runbooks, fallback mode built and proven, armed on the host (12-02); the service on the unit since 11-30; the TLS endpoint (12-14), pre-beta fixes (12-14) and `deploy.md` (12-15) done; the CPU set and the untried runbooks left |
| M15 | Beta, switch-over and merge (phase-4 gate) | 4 | M12–M14, M17 | TLS and firewall for `beta.mpamm.wtf` | Beta public at `beta.mpamm.wtf` since 12-14 beside production with 0 alerts; the switch-over, its rollback drill and the merge left |
| M16 | Edge relays (optional) | 5 | M15 | relay hosting | Only if chosen |

```mermaid
flowchart LR
  M1[M1 reader] --> M3[M3 skeleton]
  M2[M2 CI] --> M8
  M3 --> M4[M4 pricing]
  M3 --> M5[M5 venue decode]
  M4 --> M5
  M5 --> M6[M6 exact gas]
  M4 --> M7[M7 markouts]
  M5 --> M7
  M6 --> M8[M8 shadow parity]
  M7 --> M8
  M3 --> M9[M9 quote engine]
  M4 --> M9
  M5 --> M10[M10 venue quotes]
  M9 --> M10
  M10 --> M17[M17 monad-evm2 mirror]
  M8 --> M11[M11 stream + REST]
  M10 --> M11
  M11 --> M12[M12 frontend]
  M17 --> M12
  M8 --> M13[M13 migration]
  M11 --> M14[M14 ops]
  M13 --> M14
  M12 --> M15[M15 switch-over]
  M14 --> M15
  M17 --> M15
```

M1's gate run, M2, M3–M7 and M9 can proceed in parallel once M3's skeleton exists.
The gates (M1, M8, M10, M15) take calendar time: start their runs as early as the
code allows.

## Target layout

```text
service/
  Cargo.toml            workspace; SDK pinned to the node tag
  reader/               mpamm-reader: phase-1 tool (stays as a diagnostics binary)
  crates/
    types/              shared types (Fill, QuoteRow, block refs) in today's JSON shapes
    registry/           tokens, assets, pairs, markets, sizes, references (data file loader)
    ring/               event-ring reader library: watch set, state diffs, block assembly, gaps
    chain/              RPC clients: local node, hosted hot, archive; availability gate; RpcExecutor
    evm/                in-process monad-evm2 StateMirror, EvmExecutor, cold hydration, shadow parity
    store/              SQLite schema, migrations, commit batches, revisions
    pricing/            exchange feeds, pair-terms reference, wrapper rates, late pricing
    venues/             Venue trait + one module per venue (+ generations)
    pipeline/           trades at Finalized: decode, price, attribute, gas, markouts
    quotes/             per-block quote jobs, deadlines, late rows, depth curves
    api/                today's v2 stream and REST (axum)
  mpamm/                the service binary: config, wiring, threads, health
  tools/                verify-venue, parity diffs, migration, benchmarks
  deploy/mpamm.toml     settings installed on the host (no secrets)
  scripts/              cargo-linux.sh, build-linux.sh, deploy.sh
shared/registry.json    the market registry (single source for service and web)
```

---

## Phase 1 — event feed

### M1 · Reader hardening and the 7-day gate run

**Goal:** the reader runs unattended for 7 days, loses nothing, and produces the
measurements the spec needs (proposal delay, execution time, commit timings, ring depth).

- [x] Read the ring with the SDK pinned to the node tag; assemble per-block timelines
- [x] Record arrival, execution, voted / finalized / verified times, abandoned proposals,
      gaps, expired payloads, reader lag, ring depth; per-proposer arrival
- [x] First live run on the host (60 s: 0 gaps, lag 0)
- [x] 1-hour run analysed (2026-11-27): 11,915 blocks, 22.1M events, 0 gaps, 0 expired
      payloads, 0 abandoned, reader lag ≤ 94 events. Arrival p50 47.7 ms / p90 113.5 ms
      (by proposer: Europe 37 ms, North America East 73 ms, West 95 ms, Asia-Pacific 122 ms);
      execution p50 7.0 ms / p99 22.7 ms; finalized +573 ms, verified +1,478 ms. Ring depth
      218–407 s as load ranged 4,600–12,800 events/s.
- [x] **Gap repair:** heights the ring can't deliver whole (sequence gap, expired
      payload, record error, lost finalization) are reported `Missing` in order by the
      ring crate's tracker and read over RPC, local node first, then the archive.
      On the host, an 8-minute forced pause lost 1,585 heights; all were repaired from
      the local node within seconds.
- [x] **Resume:** `cursor.json` holds the first height not yet written; a restart
      replays from the ring, or from its oldest block with the rest repaired. On the
      host: a restart after 2 minutes resumed with no repair and no duplicate; one
      after 7.5 minutes (cursor out of the ring) repaired the 194 heights in between.
- [x] **Shutdown:** SIGTERM/SIGINT write what is held, the cursor and a last health line
- [x] **Rotation:** daily `blocks-` and `summary-` files (UTC), `--keep-days` (30)
- [x] **Health:** `health.json` every second (status, lag, unrepaired heights)
- [x] **Core pinning:** `--cpu <n>` (or `cpu` in `/var/lib/mpamm/mpamm.toml`, for runs
      under the unit, which passes no arguments)
- [x] Ring adapter proven against the SDK's recorded ring (31 blocks, 8,582 logs: block
      hashes, transaction headers and every log's block-level index match)
- [x] Gate run: started 2026-11-27 07:17 UTC by hand (CPU 0, output in
      `/var/lib/mpamm/reader/`), stopped 2026-12-02 after 5 days 7 hours (decided: the
      beta in M15 replaces the 7 days). 1,520,349 final blocks with 0 gaps, 0 missing,
      0 abandoned, 0 expired payloads and nothing unrepaired; 6 stalls and 2 ring reopens,
      each recovered by itself

**Done when:** 7 consecutive days with no unrepaired gap; ring depth, execution-time and
arrival distributions published in the PR; restart and repair paths exercised at least
once each on the host.

### M2 · CI, release artifacts, deploy script

- [x] GitHub Actions job (`.github/workflows/service.yml`): `cargo fmt --check`,
      `cargo clippy -D warnings`, `cargo test` for `service/` on Ubuntu 24.04 with
      clang-19, CMake, libhugetlbfs-dev, libzstd-dev
- [x] Cache the cargo registry and the Monad git checkout between runs
- [x] Release build for `x86-64-v3` as a workflow artifact named after the commit SHA
      and node tag (publishing to a registry waits for credentials)
- [x] `service/scripts/deploy.sh`: installs a build as `/var/lib/mpamm/bin/mpamm` with
      `service/deploy/mpamm.toml`, keeps the previous binary, restarts `mpamm.service`,
      checks health and puts the previous binary back on failure; `--rollback`
- [x] Ring-snapshot fixture tests: the SDK's own recorded ring replayed through the
      adapter and tracker (`crates/ring/tests/snapshot.rs`), no node needed
- [x] `service/scripts/cargo-linux.sh`: any cargo command for Linux in the build container
- [x] Rehearse a deploy and a rollback with the script. The first deploy, 2026-11-30
      17:48 UTC, moved the shadow run onto `mpamm.service` with the build it was running:
      the hand-started run stopped, its database moved to `/var/lib/mpamm/data/` (the
      default path), `deploy.sh` installed the binary and settings and restarted the unit;
      down 51 s, resumed at the next block from the ring, 0 repairs planned. 2026-12-01: a
      new build deployed (down ~2 s: everything is staged before the restart), rolled back
      with `--rollback` (9 s in all) and deployed again, each start resuming at the cursor +
      1 from the ring with 0 gaps. A rollback puts back the settings files deployed with the
      previous binary too (an older binary refuses a settings key it doesn't know)

**Done when:** every push to `v2` runs the job green; a deploy and a rollback have been
done with the script.

---

## Phase 2 — trades, volume and gas (shadow)

### M3 · Service skeleton

- [x] Workspace crates per *Target layout* (plus `core`: the final-block shape and the
      venue trait shared by venues and the pipeline); `mpamm` binary with settings (flags,
      `[service]` in `mpamm.toml`, secrets from the environment), `tracing` logs, the
      spec's thread model (pinned ring reader, async runtime, one SQLite writer thread),
      `GET /api/health` on localhost, clean SIGTERM
- [x] `registry`: tokens, assets and pairs moved from computed TypeScript to
      `shared/registry.json` (byte-identical values; v1's tests unchanged), read by
      `shared/src/index.ts` and by `crates/registry`, whose lookups are tested against
      today's TypeScript answers (`tests/golden.json`, kept fresh by a server test)
- [x] `types`: Fill, QuoteRow, VenueMeta, daily volume and gas in today's JSON shapes
      (REST stays compatible). With today's stream kept (2026-11-30), `shared/src` stays
      the TypeScript source; the browser suite against the service guards the mirror
- [x] `ring`: the reader's logic as a library: watch set (logs by address+topic0,
      transaction headers, calldata by `to`), block assembly at `BLOCK_END`, block-level
      log index from `log_count` and `txn_count`, commit-state tracking, abandonment at
      finalization, lost finalizations recovered from parent hashes, `Missing` heights
- [x] `store`: new SQLite schema (trades kept forever, daily volume, daily gas marked
      exact / estimate / mixed, cursors, revisions, venue state, meta); one transaction per
      final block including the cursor, refusing anything but cursor + 1; volume grows
      only by trades actually inserted; a newer schema is refused, never wiped
- [x] `pipeline`: strict block-order commits at Finalized; a lost height is read over RPC
      (local node, then archive, one client per block) and holds later commits until it
      is; fail-closed on any read, decode or commit error
- [x] `chain`: JSON-RPC client (calls, batches, URL-free errors); pinned reads with
      explicit gas arrive with the quote engine (M9), the hosted hot client with fallback
      mode (M14)
- [x] Revisions: dated, one-shot history repairs as data (`historyRevisions` /
      `markets`): built with M13's history repairs, today's markers adopted
- [x] Gas revisions (today's `gasRevisions`: ThogAMM's `params-pushed-topic`, Capricorn's
      `receipts-by-block`): a venue whose gas rules change ships a `GasRevision`, and a job
      of its own (`mpamm-history`, `Kind::Gas`) re-costs its days with the build's rules
      (the live pipeline's `GasRules`), a whole UTC day per transaction from the archive
      pool, replacing each row as exact. It runs through the last day an earlier build
      committed blocks of, which waits until the cursor has passed it (the pipeline adds
      each block's gas to its day as it commits). Today's two are declared and adopted from
      their `v1:gas_rev_*` markers: the shadow run did so on 2026-11-29. Rehearsed on a copy
      of the shadow run's database (`mpamm-tools repair --gas`), re-costing 2026-11-28 from
      the node: ThogAMM (297,342 transactions, 6,176.108 MON), Capricorn (260, 2.646), WOOFi
      (4,812, 218.342) and Hanji (823,855, 17,283.879) came out equal to the stored exact
      rows, which the receipts recount had matched. 78 minutes for the four (17–40 minutes
      per venue-day that reads most blocks); 2,461 of 37,030 reads answered null under
      concurrent batches and were retried, nothing skipped

On the host (2026-11-27), with no venues: every final block committed from the ring at a
lag of 1–2 blocks, no holds; stopped by SIGTERM and restarted 30 s later, it resumed at
the cursor + 1 and caught up 159 blocks from the ring.

**Done when:** the binary runs on the host with an empty venue list, commits empty final
blocks in order with the cursor, survives a restart mid-stream without a gap, and the
registry and types round-trip into the web build.

### M4 · Pricing

- [x] Exchange feeds: Kraken WS v2 (book checksums on Kraken's exact decimal text,
      per-book repair and resubscribe, instrument and engine status), Bybit (MONUSDT
      book + crosses), Binance (data mirror); one connection loop with a 30 s silence
      watchdog; every mid of the last 3 hours kept per symbol with its time
- [x] Pair-terms reference (stable crosses, wrapped/native basis, USDT/USD crossing,
      share rates): all 86 pair mids and all 344 reference rows equal today's TypeScript
      for the same books (`tests/reference_parity.rs`)
- [x] ERC-4626 wrapper rates (wrapped xStocks), one batch on the local node every minute
- [x] Pricing a block as of its own proposal time: exchange history at that time, else
      chain prints (`fill-time-prices.ts`, median of an asset's newest stable-quoted
      trades) when nearer than now, else live
- [x] Market-hours handling: Kraken closures withhold the reference and keep the last
      good price for settled trades
- [x] Archived exchange prices for closed days (`closed-day-prices.ts`, `history/cex.ts`):
      built in M7 with the archives markouts need (`archives::ClosedDayPrices`, a `Pricer`
      as of a time; wired when history replays land)
- [x] Reference starvation notes (`mpamm/src/reference_notes.rs`): today's
      `reference.starved` / `reference.parity` / `reference.recovered`, same messages, a
      closed market neither starting nor ending one, checked every second after a minute's
      warm-up; a note is cleared when its cause ends (`NoteBuffer::drop`, today's `dropNote`)

On the node host (2026-11-27): all three feeds live and all 86 of 86 pairs priced,
wrapped xStocks included.

**Done when:** for a recorded day, USD for every crypto-quoted fill matches today's
system within its documented tolerance (checked with M8's daily parity), and late-decode
prices beat today's on the 11-15 outlier cases.

### M5 · Venue discovery and decode ports

Port in order of volume. Each venue: discovery (merging), sources (watch set), decode,
generations, revisions, fixture tests (reuse `server/src/venues/__tests__/fixtures`;
record new ones where a venue has none), `verify-venue` run on the live node.

Proven with `mpamm-tools decode-range` against `server/scripts/decode-range.ts` over the
same blocks of the live chain (`service/tools/compare-fills.py`), plus every TS fixture
test ported:

- [x] Hanji (17 CLOBs, wrapped xStocks, FastLane quoters): ids and every field identical
      over 20,000 blocks but crypto-quoted USD (each tool priced at its own moment); a
      2,000-block range decoded by both at once is identical, USD included. The FastLane
      relay counts only the four quoters that carry `fastLaneCall`
- [x] Metric (v0 decode-only generation, v1, through a reusable generations composer):
      920 trades over 100,000 blocks identical; v0 by its fixture (older than the node's
      history)
- [x] WOOFi: 624 trades over 100,000 blocks identical, 6 crypto-quoted markets bit-exact
- [x] ThogAMM (proxy upgrades, unwrapped xStocks still unlisted today): 99 trades over
      two 20,000-block ranges identical but for MON-quoted USD (live-price drift in whole
      MON ticks); one range holds a real proxy upgrade and a `MakerTokenAdded`. Token-list
      changes follow the events (decode reads no chain)
- [x] POE: 94 trades over 20,000 blocks identical; on the host its 3 live trades matched
      production's id for id
- [x] Capricorn: 109 trades over two ranges identical; a pool from `PoolCreated` is admitted
      in its own block and persisted with it
- [x] BTR (executors): 84 trades over 206,000 blocks identical (crypto-quoted USD within
      the live-price tolerance)
- [x] Crystal (vault maker scope): no vault trade in the node's history; 18 fixture tests
- [x] Uniswap v4 (quote-only baseline: no trades; ported with its quotes in M10)
- [x] Clober (on-chain book classification; the subgraph fallback is not ported): 281
      trades over 20,000 blocks of 2026-10 identical, bit for bit, on the public RPC (the
      node's history starts later); a Take no seen Open or discovery answer settles holds
      the block and asks for a rediscovery
- [x] Lunarbase (paused; decode only until it resumes): 42 trades over 20,000 blocks of
      2026-08 identical
- [x] `mpamm-tools verify-venue` (port of `verify-adapter`): all 11 venues pass every
      check live on the host (2026-11-28); the warnings are expected ones (no Kraken book
      for EWYx, SMHx or MUx, so their pairs have no reference on either system; Clober's
      vault books priced away from mid; Lunarbase paused)
- [x] The Rust venue guide: [venues.md](../venues.md) (`adapters.md` stays
      for today's TypeScript adapters until the switch-over) venue modules

**Done when:** every fixture decodes to the same fills as today's adapters; each venue's
fills for one full recorded day match today's database id-for-id with exact USD.

### M6 · Exact gas and attribution

- [x] Gas rules from each venue: destinations, relays bound to their own targets
      (FastLane handler word), and emitted logs (today's 'logs' mode)
- [x] Cost per transaction = gas limit × price paid by type (legacy and access-list:
      `gasPrice`; EIP-1559 and later: min(max fee, base fee + priority fee)); POE over
      10,001 blocks equals the receipts recount exactly (`mpamm-tools gas-check`)
- [x] Gas written with the block's trades and cursor; method flag (exact / estimate /
      mixed) stored per venue-day
- [x] Attribution (aggregators, MEV infrastructure, operators) from each transaction's
      header in the final block: the lookup that could fail today can't
- [x] Fallback path: a block read over RPC carries every transaction, so gas stays exact
- [x] Three sampled days recounted per venue, once every venue is ported
      (`mpamm-tools gas-day`: every venue in one pass over a UTC day, each receipt's
      `gasUsed × effectiveGasPrice` against the pipeline's header costing and the stored
      rows). 2026-11-27, all 286,032 blocks: the header costing equals the receipts
      recount for every venue to the last digit (Hanji 1,436,012 transactions, 24,954.007
      MON; ThogAMM 292,468, 13,298.391; POE 286,002, 1,058.387; Metric 124,400, 888.374;
      WOOFi 7,757, 312.131; Capricorn 348, 3.544), 20 minutes on the host. Today's
      estimate that day against the recount: WOOFi +48.7% MON, Hanji −10.6%, Metric −1.5%,
      ThogAMM −1.2%, POE +0.5%, Capricorn exact. 2026-11-28, the first day the shadow run
      kept whole (286,374 blocks, 18 minutes): stored rows, header costing and receipts
      equal for every venue (Hanji 823,855 transactions, 17,283.879 MON; ThogAMM 297,342,
      6,176.108; POE 286,318, 1,058.870; Metric 111,823, 798.494; Crystal 10,187, 876.258;
      WOOFi 4,812, 218.342; Capricorn 260, 2.646; Clober 6, 1.040). Today's estimate that
      day: WOOFi −45.8% MON, Crystal −26.7%, ThogAMM −3.2%, Metric −3.1%, Hanji −2.2%,
      POE −0.2%, Capricorn and Clober exact. 2026-11-29 (286,346 blocks, 19 minutes):
      equal again for every venue (Hanji 972,868 transactions, 20,185.366 MON; ThogAMM
      300,446, 11,125.277; POE 286,295, 1,059.101; Metric 118,226, 844.633; Crystal 6,491,
      316.637; WOOFi 6,515, 265.390; Capricorn 305, 3.108; Clober had no quote updates in
      any of the three). Today's estimate that day: WOOFi −25.2% MON, Crystal −17.8%, Hanji
      −6.1%, Metric +1.5%, ThogAMM +0.9%, POE −0.4%, Capricorn exact; −3.7% over all
      venues. 2026-11-30 (286,250 blocks, 20 minutes; the shadow run moved onto the unit
      that afternoon): equal for every venue (Hanji 1,420,476 transactions, 30,002.578 MON;
      ThogAMM 321,987, 21,692.423; POE 286,241, 1,059.487; Metric 106,420, 760.600; WOOFi
      8,911, 365.343; Crystal 3,195, 142.827; Clober 523, 90.709; Capricorn 357, 3.654).
      Production spent that day on its public fallback RPC, so its estimate isn't compared

**Done when:** exact gas for three sampled days equals an independent chain recount, and
sits within today's estimate's error band per venue.

### M7 · Markouts and analytics

- [x] Markouts at 0 / 5 / 10 / 30 / 60 s at the proposal time, against the pair-terms
      mid in effect then (every exchange update kept; outages and closures recorded, so no
      price is carried across them). On the host, POE's markouts sat ~0.5 bp from
      production's: production's Bybit USDC cross is frozen at its startup snapshot
      (Bybit's spot ticker stream has no bid/ask); the rebuild reads the top of book.
- [x] Markout curves (complete curves only, rounded as today)
- [x] Wrapped xStocks marked like any pair: until 2026-11-28 20:37 UTC the wrapper-rate
      history kept a read only when the rate changed, so a markout more than 5 minutes
      after a rate's first read found no rate and stayed empty (found by
      `compare-rest.py`; the shadow run's earlier wrapped trades keep empty markouts)
- [x] Analytics: leaderboard and markout-curve aggregation, identical to today's on
      2,518 synthetic fills, every float bit-equal (`crates/analytics`)
- [x] Trades carry their time source (proposal time, block second over RPC, migrated)
- [x] Archived exchange prices (`history/cex.ts`) for markouts of trades decoded after the
      fact and for closed-day pricing (`pricing::archives`, `markouts::archive`, the
      service's sweep every 10 minutes): Bybit book dumps replayed to BBO mids, Binance
      1 s / 1 m klines, today's staleness caps, the pair's mid built by the live
      reference's own pair-terms code; ~7 MB of cache a day. Parity with today's TypeScript:
      every registered pair over synthetic windows with outages and gaps (2,219 marks
      priced, 329 null, all equal), and production's 7,375 trades of 2026-11-26 on every
      archived market marked as today marks them (at most 4.4e-12 bp apart at every
      horizon; `mpamm-tools archive-marks` against `server/scripts/archive-marks.ts`). Four
      real Bybit days (MONUSDT, USDCUSDT) replay byte-identical to today's cache files. A
      closed day takes ~1.5 min to fetch (1-second klines dominate: 8–23 s a symbol-day)
- [x] Quote stats (`/api/quotes/stats`, five-minute windows per venue): against
      production's for the same window, 2026-11-28, every venue's median within 0.02 bp
      on MON/USDC, ETH/USDC and wANTx/USDC (Uniswap v4's MON/USDC 1.6 bp apart on
      different samples); the service samples ThogAMM ~4% less often (late frames, M10's
      RPC cores) and quotes Metric's wANTx pool, which production's Metric fails on

**Done when:** for a recorded day, markouts match today's within the expected shift from
the precise anchor, and every analytics endpoint's numbers match today's.

### M8 · Shadow run and daily parity (phase-2 gate)

- [ ] Run the service on the host with its own database beside today's production
      (under way since 2026-11-27 09:04 UTC, all 11 venues since 09:36, under
      `mpamm.service` since 2026-11-30 17:49; the first hour
      found two bugs, both fixed: gas rules read before WOOFi's decode had loaded its
      oracles held the first block, and reads pinned to a just-proposed block failed until
      its state was readable). First 5,586 blocks: 842 trades, every id and field identical
      to production but 3 BTC/MON USD values priced at different moments (0.23–0.37%;
      MON/USDC trades in the same second side with the service). Over the first ~8 hours
      (blocks 125,820,570–125,892,322) 9,000+ trades matched id for id: Hanji 6,952, WOOFi
      494, Metric 452, ThogAMM 414, Capricorn 252, POE 208, BTR 142; the only gaps were 23
      ThogAMM trades in the five xStocks production listed mid-run (#177), now in the
      service's registry too, and the parity window restarts at its redeploy
- [ ] `tools/parity`: daily diff against today's system: trade id sets, USD per trade,
      volume and counts per venue-day; reports every difference with its cause
      (`mpamm-tools parity`: trades per venue over a common block window against
      production's `/api/fills`, per venue-day volume on whole days against `/api/volume`,
      crypto-quoted pricing drift reported apart; runs hourly on the host). Over
      production's 2026-11-30 RPC outage, once it had caught up (2026-12-01, blocks
      126,465,904–127,021,900, 11-29 15:10 → 12-01 13:50 UTC; production's 50,000-fill
      cap sets the start): all 50,000 trades identical id for id, every field equal but USD
      on MON-quoted markets (cbBTC/MON, BTC/MON, XAUt/MON), 29 of them past the 1% drift
      bound, every one from production's late decode between 11-30 02:05 and 11:02 UTC,
      priced at the chain's last stable print. Three checked against Bybit's MON/USDT
      minute candles: the service within 0.3%, production about 1% off. Volume on all 34
      whole days through 11-30 identical (swaps equal, USD within 0.2%)
- [ ] Exact-gas check against a chain recount for sampled days (M6's `gas-day` runs):
      11-28, 11-29 and 11-30 exact for every venue
- [x] Gap and restart drills during the run (restart 1, 2026-11-27: stopped at block
      125,826,805, resumed at 125,826,806 from the ring, 0 gaps, 0 holds; restarts for new
      builds on 2026-11-28 20:26 and 20:37 UTC and 2026-11-29 06:05 UTC, each resumed at
      the cursor + 1). Gap drill 2026-11-29: stopped 20 minutes (the ring holds ~11), it
      resumed at the cursor + 1 with 4,024 blocks to catch up, read the 2,302 the ring no
      longer held over RPC from the node and the other 1,787 from the ring, and was at the
      tip within 25 s with 0 holds; `parity` over the two hours around it: identical to
      production, trade for trade

**Done when:** 7 consecutive days with identical trade ids, USD and per-venue volume, and
exact gas matching the recount. *(DevOps: env file with archive URLs.)*

Stopped 2026-12-02 (decided: the beta in M15 replaces the 7-day count). 11-27 to 11-29
were identical; 11-30's only differences were production's own outage pricing; the gas
recounts of 11-27 to 11-30 were exact. The hourly parity loop stopped too: it compared
from 11-27 on, and production's `/api/fills` returns only its newest 50,000 fills, so
from 11-30 it reported old trades as missing on production's side.

---

## Phase 3 — quotes

### M9 · Quote engine

- [x] One quote job per fresh proposed block, started from the reader's "block executed"
      signal; one job in flight per venue (a timed-out job is cancelled)
- [x] Reads pinned to the block hash (EIP-1898)
- [x] Explicit 8M gas on every call; JSON-RPC batches for independent calls
- [x] Per-venue deadline (150 ms default); each venue published as it finishes
- [x] Reference frame captured per job; CEX comparison columns per venue
- [x] ~~Venues whose watched contracts changed go first~~: not needed. Every venue starts at
      once, and with one frame per block (M12) the frame waits for its slowest venue either way
- [x] Depth curves at today's cadence (`quotes/src/depth.rs`): demand-driven (a market is
      computed while someone watches it), a pass per executed block with blocks coalescing
      while one runs (`depth_min_interval_ms` caps it, as production's 1 s does today),
      each venue's own `quote()` over the 25-size grid pinned to the block hash, with a frame
      that prices only the requested markets; served on `/api/depth`, its SSE stream and the
      `depth` topic. Curves identical to today's at the same block (`mpamm-tools depth-at`,
      `server/scripts/depth-at.ts`, `compare-depth.py`): POE, Crystal, WOOFi, BTR, Metric, and
      Uniswap v4 against today's one-call-per-leg reads. Live on the host 2026-11-27 (one pass
      a second, as production): the dashboard's depth panel draws every quoting venue; a
      pass takes p50 63 ms, p90 110 ms, and realtime quote timings are unchanged
- [x] Per-venue timings on the health endpoint

**Done when:** with stub venues, jobs start within 1 ms of `BLOCK_END` and the engine keeps
pace with every block for 24 h without a missed job.

### M10 · Venue quote ports and same-block parity (phase-3 gate)

- [x] Port each venue's quote path (same order as M5); split Hanji's helper call and
      Uniswap v4's 22M / 150M calls under 8.1M gas. Done: POE, Metric, WOOFi, BTR, Crystal,
      Uniswap v4 (one leg per call; it also quotes WBTC/cbBTC, which today's 12-leg
      multicalls lose to out-of-gas walkers), Hanji (one book per call, 0.22–0.90M gas
      each), ThogAMM (drained legs sit out, as today), Capricorn (best price per side
      across pools), Clober (the vault's books read from its adoption table, so it quotes
      even while the subgraph today's discovery depends on is down), Lunarbase (paused:
      hidden, as today; a quote never changes what decode watches)
- [x] Every leg failing is the venue missing for that block, with the commonest reason;
      a revert's reason travels with the error (`Error(string)`, `Panic`, custom selector)
- [x] Reads pinned to a just-proposed block retry while its state is not yet readable
- [x] Quote parity: `mpamm-tools capture-prices` freezes the reference, `quote-at` and
      `server/scripts/quote-at.ts` quote the same block with it, `compare-quotes.py` diffs
      every row (POE: identical)
- [x] POE quotes (identical); Metric and WOOFi (identical at 7 blocks); BTR and Crystal
      (identical at 3 blocks); Uniswap v4 (identical at 3 blocks with one call per leg);
      Hanji, ThogAMM and Capricorn (identical at 6 blocks each: 68, 162 and 1 rows); Clober
      (identical at 5 blocks of 2026-10 with rows, and its dark verdict at 3 live ones) and
      Lunarbase (identical at 3 blocks of 2026-07/08 with rows, and paused at 3 live ones)
- [x] Per-venue timing on the host under live load. 2026-11-27, six quoting venues: at
      first BTR p90 77 ms and Uniswap v4 130 ms (39 of 199 jobs late); with calls sent as
      concurrent batches of 25 and Uniswap's failing legs sitting out 25 blocks, every
      venue's p90 is within 60 ms and none is late (BTR 50, Uniswap 60, WOOFi 47, Crystal 41,
      POE 40, Metric 32). The fast venues slowed (POE 16 → 40) because every venue now
      reaches the node's RPC at once and it runs on 4 cores: the CPU set is DevOps'.
      With Hanji, ThogAMM and Capricorn quoting too (nine venues), every venue's p90 is
      95–120 ms, under the 150 ms deadline but over 60: `monad-rpc` (pinned to 4 of the
      host's 16 cores; execution has 7, consensus 4, the reader 1) spends ~450 ms of CPU
      per block on the eth_calls, mostly ThogAMM's ~345 legs at ~0.4M gas and Uniswap's.
      Today's production frame takes ~205 ms. Decided 2026-12-14: rather than asking DevOps
      for more `monad-rpc` cores, move hot quoting into M17's in-process `monad-evm2`
      state mirror fed by the ring's `STORAGE_ACCESS` / `ACCOUNT_ACCESS` events. Done
      2026-12-15 with every venue in process (M17), at 13:03 UTC over ~200 proposals each:
      ThogAMM 42.2 ms, Hanji 36.0, WOOFi 35.2, POE 35.0, BTR 34.4, Capricorn 33.7, Uniswap v4
      33.4, Lunarbase 33.1, Clober 4.3, Crystal 0.9 (Metric had no pool to quote), none
      late. Once warm, ThogAMM's p90 read 37.7 to 45.8 ms across three snapshots

**Done when:** every venue's rows match today's at the same block; per-venue p90 ≤ 60 ms
is achieved by M17.

### M17 · Zero-RPC quoting (`CallExecutor` + `monad-evm2` `StateMirror`)

Promoted from Phase 6 (optional) to Phase 3 on 2026-12-14. Removes local `monad-rpc` from
the per-block quoting and depth critical path with zero changes to the 11 venues' pricing
logic, using Category Labs' `monad-evm2` (`category-labs/monad-alloy-evm2` on
`alloy-rs/evm2`).

- [x] Verify `monad-evm2` builds inside `service/build/Dockerfile` (`alloy-primitives = "1.7"`,
      Rust ≥ 1.96, `edition = "2024"` dep). 2026-12-14: `monad-alloy-evm2` `cce1cc2b`
      (2026-11-18; `evm2` `e25a95fb`, `rust-version` 1.96) builds in the same binary as the
      event-ring SDK, debug and release, on the image's stable rustc 1.100.1 and clang 19, and
      runs an `eth_call` through `MonadEvmFactory`, a revert and `Ring::open` there. The
      workspace already resolves `alloy-primitives` / `alloy-sol-types` 1.7.3: no bump and no
      Dockerfile or CI change. It adds 89 crates to the lock (`alloy-consensus` / `alloy-eips`
      2.8, pure-Rust `ark-bn254`, no gmp) and moves none
- [x] Measure `STORAGE_ACCESS` / `ACCOUNT_ACCESS` event volume on the live host with
      `mpamm-reader`. 2026-12-14, node `v0.16.7` with only `--exec-event-ring`: the
      `v0.16.5` crates match the ring's schema hash with 0 gaps across 397 blocks;
      `STORAGE_ACCESS`, `ACCOUNT_ACCESS` and `TXN_AUTH_LIST_ENTRY` are emitted. Transaction
      accesses always carry `txn_idx`; `BLOCK_PROLOGUE` has none (2 storage and 3 account
      accesses on system addresses) and `BLOCK_EPILOGUE` none at all. Every `modified`
      write has `start != end` and no transient one appeared; `code_hash` is never zero.
      Known venue pools take ~10.4 writes a block (10.6 distinct slots mean, p99 23, max
      29) plus 2.9 on registry tokens; decoding and bucketing cost the reader p50
      87–134 µs a block
- [x] Introduce `CallExecutor` in `mpamm-core` (`call_batch(&[CallSpec], BlockRef)`) and
      `RpcExecutor` in `mpamm-chain`; switch `QuoteCx.rpc` → `QuoteCx.exec`,
      `venues/src/chain.rs`, `quotes::Engine`, and `quotes::Depth` with zero behavior change.
      Done 2026-12-14: all 11 venues' `quote()`, fallback mode and `quote-at` /
      `verify-venue` / `depth-at` read through it (`storage_batch` carries Lunarbase's ERC-1967
      slot, `CallSpec.from` its whitelisted route); `discover()`, `prepare()` and the
      wrapper rates stay on `Rpc`. A revert reads as the node's error for it did, whoever ran
      the call, so cooldowns and revert classifiers can't tell the executors apart. `quote-at`
      on the public node matched the base build's rows at the same block for all 11. Fallback
      mode now also starts depth passes on the hosted heads (a watched curve used to freeze
      until the ring came back), until 2026-12-15, when fallback mode stopped quoting
- [x] Extend `mpamm-ring`. Done 2026-12-14: the SDK's recorded snapshot (30 re-executed
      blocks, 14,246 storage writes, 25,530 account accesses) replays with every slot's
      writes and every account's balance and nonce chaining from one access to the next,
      within and across blocks. That snapshot already delivers transactions in block order;
      the sort is the guarantee, not a fix observed there
  - [x] Add `StateFilter` (`AllSlots` for propAMM pools/oracles/vaults, `Slots(HashSet<B32>)`
        for shared mega-contracts like `USDC`, `WMON`, and Uniswap v4 `PoolManager`) plus
        monotonic `watch_gen` on `WatchSet`. Every publisher (discovery, rediscovery, the
        mirror) goes through one atomic `grow`, which takes a new generation only when the
        set grew
  - [x] Swap `WATCH` strictly at `BLOCK_START` (removing `follow.rs`'s 10 ms mid-block swap)
        and stamp `watch_gen` on `Block` and `Output::Executed`
  - [x] Forward `desc.info().flow_info.txn_idx` into `sdk::pick`, filter out
        `!modified || transient` storage events, watch `TXN_AUTH_LIST_ENTRY` for EIP-7702
        changes, and capture `beneficiary` + `prev_randao` in `BlockStart`
  - [x] Sort per-block state diffs in `Tracker::seal` by `(access_context, txn_idx,
        access_index)` before emitting `Output::Executed` (unit tests for out-of-order txns,
        forks, and ring gaps). An access the block can't place makes it incomplete, and a
        gap, expired payload, reopen or record error also emits `Output::Lost` at once
- [x] Build `service/crates/evm/` (`mpamm-evm`) and wire it into `mpamm` behind
      `evm_venues` (empty by default: each venue is opted in), `evm_shadow_sample` (0 to 1)
      and `evm_threads`. Done 2026-12-14: `mpamm-tools evm-parity` quoted all 11 venues at
      final block 130,826,595 on the public node (monad-rpc 0.16.7), in process and on the
      node: 1,588 calls identical byte for byte (827 returns, 761 reverts, no error), every
      one answered in process once warm, and all 475 rows and the one storage read
      identical. ThogAMM's 1,224 calls and Uniswap v4's 160 legs matched again at
      130,825,176 and 130,828,526. Metric made no call (discovery found no pool with an
      oracle price), and Clober, Crystal and Lunarbase quoted no row on either side (books
      2,826 bps from mid, a paused pool); their calls matched. Running every call afresh
      on 4 EVM threads in a 4-vCPU orb with nothing else running took 27 ms for Uniswap v4
      and 136 ms for ThogAMM (0.44 ms a call a thread); how often answers are reused, and
      so each venue's p90 on the host, is the first rollout's to measure
  - [x] `StateMirror`: a base at the newest final block, each entry read pinned to its hash
        (never from a proposal) when a quote first needs it; an overlay per proposal keyed by
        `block_id`, chained by `parent_hash` and carrying its own `BlockEnv`; code by
        `code_hash`; the last 256 block hashes; and two-phase `watch_gen` warming (a key is
        served once the base and every proposal above it were read with a watch set holding
        it; a new slot of a contract followed whole is read at the base at once). Registry
        tokens are followed by slot; Uniswap v4's `PoolManager` whole (0.74 swaps a block).
        A `code_hash` the ring reports that the base disagrees with has the base read the
        account again; an account created in a proposal or named by an EIP-7702
        authorization is left unanswered until a final block (answered by the node until
        2026-12-15), never served stale
  - [x] `EvmExecutor`: `MonadEvmFactory` + `MonadHardfork::from_chain_and_timestamp(143, ts)`,
        `tx.origin == caller == spec.from.unwrap_or(Address::ZERO)`, each call's own gas
        (`CALL_GAS = 8_000_000`), base fee 0 and no nonce, balance or fee checks, state
        discarded after each call, on its own `rayon` pool bridged with `oneshot`. As probed
        on the public node and asserted in its tests: `BASEFEE` and `GASPRICE` read 0, caller
        and origin, out of gas as `-32603 out of gas`, other halts and empty reverts as a
        bare `execution reverted`, revert reasons worded as the node words them, `BLOCKHASH`
  - [x] Per-venue `dirty`-slot short-circuit, per call: a call reuses its last answer while
        every key it read holds what it saw and every block field it read (`TIMESTAMP`,
        `NUMBER` or `BLOCKHASH`, `COINBASE`, `PREVRANDAO`, `GASLIMIT`, seen by an inspector)
        is unchanged, so no venue declares a `time_sensitive` hint
  - [x] Fail-closed invalidation on a ring gap, expired payload, record error or reopen
        (`Output::Lost`), a final block the ring couldn't deliver (`Output::Missing`) and
        entering fallback mode, and async shadow parity sampling (`evm_shadow_sample`, calls
        and storage reads, one check per venue at a time: a `quote.evm.mismatch` note and
        the `evm_mismatch` alert; out of gas on one side only is a difference, the node's
        other errors aren't compared). Until 2026-12-15 a difference also sent the venue
        back to `RpcExecutor` until a restart
- [x] In-process quoting as the only live path, for all 11 venues at once (decided
      2026-12-15, replacing the staged rollout of ThogAMM and Uniswap v4 first behind
      `evm_venues` under full shadow parity). Done 2026-12-15: `evm_venues` is gone (a host
      file that still sets it fails to boot), every venue reads through `EvmExecutor`, and
      nothing answers a quote over RPC: a batch the mirror can't answer whole (warming, no
      view of the block, a failed read) fails `NotReady` and the venue misses that block,
      its cold keys still followed, with no Uniswap v4 leg cooled and no outage latch
      tripped. The node is read only to hydrate the mirror, pinned to a block hash, each
      unfollowed key at most once per pass and thread (a scratch cache on the view, never
      written to the base), and `/api/health` counts `evm.mirror.unfollowedReads` beside
      `baseReads` and each venue's `unserved` reads. `evm_shadow_sample` defaults to 0
      (a diagnostic whose differences are reported, never rerouted), `evm_threads = 6` on
      the host, and fallback mode commits trades from the hosted node while quotes and
      depth curves pause with the ring. `evm-parity` warms the mirror over up to 5 rounds
      before it compares, and asks the node at most 500 calls at a time. On the public
      nodes (blocks 131,005,797 to 131,011,777) it matched all 11 venues in process, each
      warm within 4 rounds: ThogAMM's 1,224 calls and 330 rows (its warming pass made 268
      reads of the node) and Uniswap v4's 160 legs and 55 rows (4,022 slots)
- [x] On the host, 2026-12-15: the build of `5843773` live at 12:58 UTC (`evm_threads = 6`,
      `evm_shadow_sample = 0`), every venue quoting in process, each publishing 200 of 200
      jobs with none late, busy or failed, 0 invalidations. The mirror's node reads flat once
      warm: `unfollowedReads` 2,910 from 35 s of uptime on, `baseReads` 8,266 → 8,289 over
      the next three minutes, then +5 in 16 s while 55,580 quote calls were answered (43,238
      run, 12,342 reused). Each venue's quote p90 is in M10. MON/USDC depth p50 3.7 ms, p90
      37.4 ms over its first 8 passes once a viewer opened it (an early sample). `evm-parity`
      on the host matched all 11 venues over two runs: ten at blocks 130,988,199 to
      130,988,549 with the previous build's tools (10:29 to 10:31 UTC), and ThogAMM after
      the deploy at block 131,018,048 (1,224 of 1,224 calls, 564 returns and 660 reverts,
      and 323 rows), where the node's 1,000-call limit had left the first run inconclusive
- [ ] `monad-rpc` idle between discovery passes, measured on the node (not yet: no quote
      reaches it at `evm_shadow_sample = 0`, but the mirror still reads it to fill), and,
      optionally, the shadow check at 1.0 for 24 h (not run: the host `evm-parity` runs
      stood in)

**Done when:** all 11 venues quote via `monad-evm2` with 0 shadow parity mismatches over
24 h, per-venue quote p90 ≤ 60 ms (target single-digit ms), and local `monad-rpc` is idle
between discovery passes.

---

## Phase 4 — delivery and switch-over

### M11 · Stream and REST

- ~~Stream: compact schema, preset-dictionary deflate once per topic~~ and ~~dictionary
  build, hashing and serving; JS inflate on the client side~~: not adopted (decided
  2026-11-30). The service keeps today's v2 protocol, which already streams at or under
  production's rate; the compact protocol stays an option after the switch-over
  (docs/architecture.md → *Considered, not adopted*)
- [x] Today's v2 stream and REST on axum (`crates/api`), with the service as its source
      (`mpamm/src/source`): per-block quote frames, the execution history, the tape,
      volume, the store's fills, gas and analytics; 26 unit, 22 REST and 16 stream tests,
      plus the source end to end behind the real router
- [ ] REST: every endpoint the UI uses today, with the rebuild's semantics
      (`service/tools/compare-rest.py`, every route against production's: shapes path by
      path, the venue registry and the leaderboard by value). 2026-11-28: every route the
      same shape, the registry identical field for field; its first run found the top
      bar's RPC chip missing (`state.rpc`, now the node, fallback mode's hosted node, or
      down after 5 s without a block) and wrapped-xStock trades without markouts (a
      wrapper rate unchanged for 5 minutes fell out of its history; fixed 2026-11-28 20:37
      UTC, so the 1-day leaderboard converges from 11-29 and the 7-day one from 12-05)
      (`/api/bootstrap`, `/api/markets`, `/api/quotes`, `/api/quotes/history`,
      `/api/quotes/stats`, `/api/fills`, `/api/volume`, `/api/gas`, `/api/venues`,
      `/api/leaderboard`, `/api/leaderboard/publication`, `/api/markout-curves`,
      `/api/analytics/:revision.json`, `/api/depth`, `/api/depth/stream`, `/api/health`)
- [x] Byte-budget test on a recorded session (target: at most production's rate).
      Measured live on today's v2 protocol, 2026-11-27, 60 s, one Execution tab (state +
      MON/USDC $1k quotes, gzip): the Rust service 2.84 KB/s (3.9 frames/s), today's
      production 3.58 KB/s (4.2 frames/s); the compact protocol is now an optimization,
      not a requirement. Again 2026-11-28 with all 11 venues and `proposalTs`, the same
      minute on both: the service 3.79 KB/s, production 3.89 KB/s. Locked in by a test
      since 2026-11-29: one Execution tab's minute recorded from the shadow run
      (`mpamm-tools record-stream`: 236 frames, 3.69 KB/s) replays through the gateway
      frame for frame, to within 1% of the recorded bytes, under a 3.9 KB/s ceiling
      (today's production). The spec's ~3.5 KB/s came from the compact protocol on a
      heavier benchmark session; with today's protocol kept, the budget is production's

**Done when:** a recorded session replays through the stream within budget, and every
REST endpoint returns the same data as today's for the same window.

### M12 · Frontend on the service

- [x] Today's dashboard on the Rust API unchanged: the four tabs live from the host's
      shadow run (browser-checked), and today's browser suite (9 tests) against the API's
      fake example, in CI (`npm -w web run test:e2e:rust`)
- ~~Stream client for the new protocol~~ and ~~adapter from the new messages to today's
  view models~~: not needed, the service serves today's protocol (decided 2026-11-30).
  Per-channel stores stay a #100 item, outside the rebuild
- [x] Render rules: late venues keep their last rows greyed and labelled `−N BLK` for up
      to 3 blocks, never ★ (`lib/late-venues`); trades at Finalized (the pipeline commits
      final blocks); the block number marks its commit state; a FEED STALLED banner after
      1 s without a block, timed on the browser's own clock. Browser suite: 10 tests against
      both backends (the Rust fake skips a venue every sixth block)
- [x] `?timing=1` measuring proposal → paint: frames carry `proposalTs`; an overlay shows
      p50 / p90 of proposal → paint, receive → paint and receive → draw. First reading from
      the shadow run through an ssh tunnel to a laptop: proposal → receive p50 299 ms, p90
      365 ms, of which ~190 ms is server side: a frame waits for its slowest venue (quote
      p90 95–135 ms, bound by the node's 4 RPC cores). The stream stays one shared frame
      per block for all venues (decided 2026-11-29: every venue at the same block, one
      redraw), so the 200 ms target rests on moving hot quoting in-process (M17)

**Done when:** today's four tabs work unchanged on the new backend, verified in the
browser, with proposal → paint p50 at most 200 ms near the host.

### M13 · Data migration and replication

- [x] `mpamm-tools migrate`: today's database into the new schema (trades with markouts
      and curves, daily tables, every meta key under `v1:`, the fills cursor as the commit
      cursor), verified row for row; rehearsed on a database built from production's
      public API (`server/scripts/v1-db-from-api.ts`): 50,000 trades in 2 s
- [x] Rehearse on a snapshot of production's database: 2026-11-27 16:09 UTC, a read-only
      `VACUUM INTO` copy streamed off Railway (sha256 checked, the container copy removed).
      526,378 trades, 1,586 volume and 1,642 gas rows, 216 meta keys, verified field for
      field in 49 s. The service then ran on it on the host as the shadow run: it resumed
      at the snapshot's cursor + 1, replayed the 808 blocks since from the ring and was at
      the tip within 45 s (0 gaps); all 372 closed days match production's `/api/volume`
      exactly ($1,599,917,586.58, 3,261,628 swaps), the dashboard shows the full history, and
      the trades it decodes from that block on are diffed against production hourly
- [x] History repairs and backfill (crate `mpamm-history`), read from the hosted archive
      pool (primary and backup, `MPAMM_ARCHIVE_RPC_URL` / `_BACKUP_URL`) because the
      node keeps blocks only from its last state sync:
  - [x] The archive pool: 1,000-block log ranges, a few requests in flight, every error
        retried on the next node then after a pause, never skipped; a node whose head is
        short of a range never serves it
  - [x] One job kind for every repair, per venue: a block range `[from, B0]` re-decoded
        by a venue instance of its own (live decode state untouched), where `B0` is the
        last block an earlier build committed (recorded when the job is first planned:
        blocks after it were decoded by this build). Blocks holding only gas-event logs
        are not read (no venue decodes them). Each block is priced as of its own time:
        exchange archives for a closed day, the service's prices at that time for today
  - [x] Written a day at a time with the job's cursor, in one writer transaction, so a
        restart resumes where it stopped. Days the trades table covers (from its first
        complete day on) get their trades replaced and their volume re-summed from them;
        older days get their volume set from the replay. Gas is never touched
  - [x] Kinds: `Replay` and an operator's replay (`venue:from[@nonce]`) replace;
        `Markets` adds only the listed markets' trades (inserted if absent, so nothing
        is counted twice where trades are stored), priced at fill time (today's TS
        prices these at the live price), and stops where a pending replay starts;
        `Fills` re-sums stored trades; a new venue's lifetime is a `Replay` from its
        `history_from_utc` and stands for every revision
  - [x] Applied once: today's markers (`v1:history_revision_*`, `v1:backfill_done_*`,
        `v1:backfill_reset_applied_*`) are adopted when their text matches (a parity test
        against today's `revisionTargets` covers all 11 venues); a changed definition runs
        again. The shadow run on production's migrated database adopted all 22 and ran none
  - [x] Wired into the service (health, notes, volume reload, markouts for replayed
        trades); `mpamm-tools repair` runs a database's repairs on a copy. Proven on the
        host: a ThogAMM replay of 2026-11-27 → today (the node as its archive) wrote day by
        day, resumed at its cursor after a hold, and matched production's 1,892 trades id
        for id; closed-day USD within 1% (fill-time archive prices against production's
        live ones)
  - [x] A run against the devcore archives, 2026-12-01: their URLs are in the unit's env
        file since 2026-11-30 (named in the reverse of the chosen order; `deploy/mpamm.toml`
        maps them back). An operator replay of Capricorn from 2026-11-27, set by hand in the
        host's `mpamm.toml` with `archive_chunk = 10000` (their `eth_getLogs` limit since
        11-30), rewrote five days (763 trades) in 52 s, every trade's id, USD and block
        identical to what was stored. Both archives sometimes answer `null` for a block in
        a batched read (18 of 221 requests on the primary, 2 of 18 on the backup), as the
        local node does; each was read again from the other node. The span stays 1,000 by
        default: a replay's reads are mostly whole blocks, 25 a request, for every block
        with a watched log, so a longer log span saves little, and the heaviest venue
        (ThogAMM, ~1,780 logs and 1.7 MB per 1,000 blocks) would answer ~17 MB per 10,000
- [x] Continuous replication built: Litestream (v0.5.18, pinned and checksummed by
      `scripts/fetch-litestream.sh`) run by the service as its child
      (`mpamm/src/replication.rs`), fail-open, restarted with a back-off, one copier per
      database (a lock it inherits), stopped after its final sync; `replication` on health
      and the alert `replication_down`. Drill on the host 2026-11-28 (a test instance on a
      copy of the shadow's database, a file replica): first snapshot 207 MB for the 349 MB
      database in 4 s, the position moving every second with the commits, Litestream's
      once-a-minute checkpoint ahead of the service's own; the copier killed → restarted in
      1 s; the service killed → the copier gone in 1 s; a restart resumed without a new
      snapshot. Eight minutes steady: one position a second, one checkpoint a minute, the
      write-ahead log under 1.5 MB, no errors; the replica 828 MB once the first full
      image left L0, then ~150 KB a minute
- [x] Replication to object storage: live 2026-12-15 on an S3-compatible Railway bucket
      (`alerts: []`, `replication.state: "running"`, 1-second incremental WAL uploads at
      ~7.5 KB/s, 0 errors); a follow-mode replica on Railway (`litestream restore -f`)
      remains optional
- [x] Restore drill, 2026-11-28 (file replica): the test instance stopped with SIGTERM
      (the copier's final sync), the replica restored on the host (6.5 s) and on a laptop
      (copied in 4.5 min, restored in 5 s), `-integrity-check full` passing on both; all
      12 tables (574,964 rows) identical to the source by row count and content hash, the
      cursor the last block committed. The service booted on the restored copy resumed at
      the cursor + 1, caught up 1,135 blocks from the ring, and its trades over them
      matched the shadow run's (13 of 13, ids, USD, labels). Repeated 2026-12-15 against
      the live S3 bucket (read-only, zero downtime): 1.00 GB database restored in 39.6 s,
      both `-integrity-check full` and `PRAGMA integrity_check` `ok`, every table count
      matching live and cursor tracking within ~1 s of the live tip

**Done when:** a full migration rehearsal verifies with zero differences, and the restore
drill completes.

### M14 · Operations readiness

- [ ] One unit, `mpamm.service`; the service pins its threads to the CPU set agreed with
      DevOps; environment and secrets layout. The unit runs the service since 2026-11-30
      (settings in `/var/lib/mpamm/mpamm.toml`, log in the journal). Secrets: DevOps'
      root-only `mpamm.env` (the archive URLs) and, since 2026-12-01, `mpamm.local.env`,
      owned by `mpamm` and loaded second, for the ones we add (bucket keys, hot node URL).
      The CPU set is left
- [x] Fallback mode: heads, quotes and final-block reads from the hosted hot node
      (`MPAMM_HOT_RPC_URL`) when the local node goes quiet for 5 s, its ring can't be read,
      or it trails the hosted head by more than 10 blocks for 30 s; back after 10 healthy
      seconds. The pipeline takes heights from two producers (drops committed ones, reads
      skipped ones first), so the switch needs no handshake. Proven on the host with a test
      instance (no ring, a dead local RPC, the node standing in for the hosted one): in 6 s
      it switched, committed 1,838 blocks over RPC with no hold, quoted all 11 venues on the
      hosted node, and its trades matched the shadow's exactly; with the ring linked in it
      switched back 11 s later, and across both switches 63 trades over 2,244 blocks matched
      the shadow's with no difference
- [ ] The hosted head over `monadNewHeads` instead of a 250 ms poll *(DevOps: hot node
      WebSocket and its URL in the env file)*. Probed 2026-12-02 from the host and from
      production's container, with the keys in use: none of the hosted nodes serves one.
      Their HTTP RPC answers at the head, but the hot nodes' WebSocket paths answer 410 and
      502 and the archives have none (404); the public RPC's and the local node's take
      `monadNewHeads`. Production's configured WebSocket is among the dead ones, so it
      polls heads over HTTP too
- [x] Alerts: node behind, ring lag, unrepaired gap, no final commit for 3 s, venue outages
      (`alerts` on `/api/health`, for whatever monitor DevOps attaches); `state.notes` on
      `/api/markets` keeps every warning, URLs removed
- [ ] Runbooks: node upgrade (rebuild against the new SDK tag), node resets, host loss,
      rollback to the standby (written: [runbooks.md](../runbooks.md); restart
      run on the shadow run, deploy and rollback on the unit 2026-12-01, the rest not yet
      run)
- [x] Load test with the node under load (`mpamm-tools stream-load`: viewers subscribed as
      an Execution tab, run beside the shadow run, 2026-11-28): 250 and then 1,000 viewers
      for 60 s each, all connected, none cut, no sequence gap, no slow client; 3.8 KB/s per
      viewer (3.8 MB/s in all at 1,000); proposal → receive p50 178 → 188 ms, p90 246 →
      244 ms; the service at 10–30% of one core and 290 MB; venue quote times and the
      pipeline's lag unchanged (production had 1 viewer that hour)
- [x] Public endpoint: TLS hostname, firewall *(DevOps)*. Done 2026-12-14 for
      `beta.mpamm.wtf`: ports 80 and 443 open, nginx with a Let's Encrypt certificate in
      front of `127.0.0.1:8787`, first answering at 13:15 UTC. Checked from outside
      2026-12-15: HTTP/2, a 301 from plain HTTP, the `/stream` upgrade answering 101 with
      its subprotocol (400 without one), `/api/depth/stream` streaming unbuffered. It sends
      no HSTS yet, which it must before `mpamm.wtf` moves ([deploy.md](../deploy.md)); its
      timeouts were not checked. `mpamm.wtf` and `www` join at the switch-over (M15)
- [x] Rewrite `AGENTS.md` and `docs/deploy.md` for the Rust service, in PR #176 before it
      merges (decided 2026-12-02). Done 2026-12-03 but `deploy.md`: `AGENTS.md`, the
      README, `service/README.md` and the PR template rewritten for the service; the
      rebuild docs renamed (`architecture.md`, `venues.md`, `runbooks.md`, this plan to
      `history/`), the TypeScript service's docs moved to `legacy/` with a banner, every
      link in the repo updated. `deploy.md` done 2026-12-15, once the beta was live: the
      host as it runs (what runs where, the TLS proxy, files, settings, build, deploy,
      seeding the database), with Railway's moved to `legacy/deploy.md`

**Done when:** each runbook has been executed once on the host, and fallback mode has
served live traffic during a planned node restart.

### M15 · Beta, switch-over and merge (phase-4 gate)

Decided 2026-12-02: the service goes public at `beta.mpamm.wtf` and runs beside today's
production for a while; `mpamm.wtf` moves to it after.

- [x] Pre-beta hardening (from 2026-12-14 architecture review):
  - [x] Port BTR pool v14 (`Swap14` decoding + v14 implementation address in `IMPLEMENTATIONS`)
        and re-sync `attribution.json` / PR #184 chart smoothing from `main` (2026-12-14:
        `main` merged into `v2` with #190's chain order, `?before=` keyset cursor and 90
        outliers ported; #191 only commented the retired Coop executors, which
        `attribution.json` already held; `swap14-fills` replays from 2026-12-08)
  - [x] Cancel `fallback::Driver` on SIGTERM so `pipeline` and the SQLite writer join cleanly
        before Litestream's final sync (fixes 10 s shutdown hang when `MPAMM_HOT_RPC_URL` is set)
  - [x] Return 200 (degraded/fallback) on `/api/health` while fallback mode is actively
        committing/quoting so `deploy.sh` does not auto-rollback deploys during node outages
        (committing only since 2026-12-15, when fallback mode stopped quoting)
  - [x] Switch `Depth` and ERC-4626 wrapper-rate refresh to `hot` RPC during fallback mode,
        guard `cursor == 0`, and bound fallback feed backpressure (depth no longer since
        2026-12-15: it pauses with the ring)
  - [x] Fix `replace_history_day` to clear stale `markouts_bps`/`curve_bps` when decoded
        price/side/market changed, re-fetch in `history::Executor` if `venue.watch()` grows
        mid-day, and advance migrated `history_trades_from` past v1's partial retention day
  - [x] Replace outer `CompressionLayer::new()` (Brotli-11 on `/api/*`), add singleflight +
        read pool on leaderboard/curves/fills, and move `marks.rs`'s 10-min `trades_unmarked`
        scan off the SQLite writer thread
  - [x] Rate-limit Lunarbase's flapping "state unreadable / readable again" warnings (one
        per pool per 10 min, later flaps counted into the next). Kraken's `TSLAx/USD`
        checksum re-snapshot loop did not reproduce: a 30-min capture of TSLAx, NVDAx and
        SPYx (25,761 book messages) replayed through the service's book code with 0
        mismatches; capture the raw frames on the host if it recurs
- [x] `beta.mpamm.wtf` served by the host: ports 80 and 443 open and a TLS proxy in front
      of `127.0.0.1:8787` that passes the stream's WebSocket upgrade *(DevOps)*; the DNS
      record at the registrar (in place 2026-12-08). Neither could be done from our side:
      the host's firewall refused every port but the node's and ssh, ports below 1024 need
      root to bind, and our sudo covers only running as `mpamm` and restarting the unit.
      Done by DevOps 2026-12-14 with nginx (M14's public endpoint)
- [ ] Both in production for a while: today's system at `mpamm.wtf`, the service at
      `beta.mpamm.wtf` (public since 2026-12-14), with `service/scripts/parity-loop.sh`
      diffing them every 4 hours over the last 16 (6 over 30 until 2026-12-04, when trading
      outgrew production's 50,000-fill answer; running since 2026-12-02; first run: 37,324
      trades identical id for id, volume identical, 8 MON-quoted USD values apart during an
      8% MON move)
- [x] Docs rewritten for the Rust service in this PR, before it merges (M14; `deploy.md`
      last, 2026-12-15)
- [ ] Final migration and catch-up from the snapshot cursor
- [ ] DNS to the host; Railway keeps page files, replica and today's system as standby
- [ ] Rollback drill (DNS back to the standby and forward again)
- [ ] Merge PR #176

**Done when:** nothing lost (migration verified), stream bytes within budget, quote
p50 at most 200 ms near the host, and the rollback drill passed.

---

## Optional

- **M16 · Edge relays** — only if viewers far from Amsterdam matter: relays holding one
  upstream per topic and passing bytes through unchanged.

## DevOps tracker

The host runs one unit for us, `mpamm.service`, which runs the service (since
2026-11-30). It runs as `mpamm`, restarts on failure, stops with SIGTERM and reads the env file.
We may only start, stop and restart it, so what it runs is set once by DevOps; after that
a deploy replaces the binary at its path and restarts the unit, with no DevOps step.

| Ask | Needed by | Status |
| --- | --- | --- |
| Node host with event ring, local RPC + WS | M1 | Done |
| One edit to `mpamm.service`: `ExecStart=/var/lib/mpamm/bin/mpamm`, `WorkingDirectory=/var/lib/mpamm`, enabled at boot | M2 deploy rehearsal | Done 2026-11-30 |
| Env file with the archive RPC URLs | M13 repairs and backfill | Done 2026-11-30 (root-only; the two archives named in the reverse of the chosen order, mapped back in `mpamm.toml`) |
| Archive `eth_getLogs` limit raised from 1,000 blocks | Backfill speed | Done 2026-11-30: 10,000 blocks on both archives |
| Hot-fallback node URL in the env file | M14 fallback mode | Armed 2026-12-02 with production's backup hot node key, in `mpamm.local.env`; a key of our own asked |
| An env file the `mpamm` user can write (a second, optional `EnvironmentFile=-…`), so adding a secret needs no DevOps change | M13 bucket keys | Done 2026-12-01: `/var/lib/mpamm/mpamm.local.env`, `mpamm:mpamm`, loaded after `mpamm.env` (set to 600 by us: only `mpamm` reads it) |
| CPU set for the service (reader + EVM `rayon` pool) | M14, M17 | Asked |
| Registry credentials for CI publishing | M2 (publishing) | Asked |
| Bigger event ring at the next node restart | Not blocking | Asked |
| Hot-fallback node WebSocket (`monadNewHeads`) | M14 | Asked |
| Object storage bucket (S3-compatible; a Railway bucket works) | M13 | Done 2026-12-15 (Railway S3-compatible bucket; live restore drill passed) |
| TLS hostname, firewall for the public endpoint | M14 | Done 2026-12-14 for `beta.mpamm.wtf` (nginx); HSTS not sent yet (12-15); `mpamm.wtf` and `www` at the switch-over |
| Node-upgrade notice | Ongoing | Asked |
| Build toolchain on the host (optional) | — | Asked |

## Open decisions that affect the plan

- Decided 2026-12-02: a beta at `beta.mpamm.wtf` beside today's production replaces the
  time gates (M1's 7-day reader run, M8's 7 identical parity days); the docs are rewritten
  in PR #176 before it merges.
- Decided 2026-12-14: move hot quoting off local `monad-rpc` into an in-process
  `monad-evm2` (`alloy-rs/evm2`) state mirror fed by the ring's `STORAGE_ACCESS` and
  `ACCOUNT_ACCESS` events behind `CallExecutor` (M17, promoted ahead of M15), rolling out
  ThogAMM and Uniswap v4 first under shadow parity.

- Exact recount of past days' gas before the cutover (M6) — open.
- Re-indexing trades older than 31 days (M13) — open.
- Storing quote history beyond memory (M3 schema, M11) — open.
- Hosting budget and a second host (M14) — open.
- Edge relays (M16) — open.
