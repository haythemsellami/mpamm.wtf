# Architecture

How the mpamm.wtf service works and why. It is kept current as decisions change; each
decision made after the first design (2026-11-26) carries its date. Hosting and deploys are
in [deploy.md](deploy.md), operations in [runbooks.md](runbooks.md), and venue modules in
[venues.md](venues.md).

mpamm.wtf is one Rust service running beside its own Monad node. It reads Monad's Execution Events, shows each venue's quote within one block of the block being proposed, and counts each trade when its block is final.

## Goals and non-goals

The service shows each venue's quote within one block of the block being proposed, and counts each trade within about 0.7 s, with exact gas and no history lost. It is the real-time core of [mpamm.wtf 2.0 (#100)](https://github.com/haythemsellami/mpamm.wtf/issues/100).

### Goals

| Goal | Target |
| --- | --- |
| Quote on screen after its block is proposed | p50 ≤ 200 ms, p90 ≤ 300 ms (one block), for viewers near the host |
| Trade on screen and counted | When its block is final: about 0.6 s after proposal, plus the pipeline |
| Gas burn | Exact per transaction, counted at each final block; on the dashboard at most a second later |
| One slow venue | Never delays or blanks the others |
| Exactness | Every trade and its USD match the chain, as in the weekly audits |
| Provider outages | Live data keeps flowing with hosted RPCs down |
| History | Nothing lost in migration, and every trade kept |

*Latency budget and observability* splits the first two into hops, each measured on its own.

### Non-goals

- Changing what the dashboard measures. Venues, markets, references, sizes and markout horizons are the product; how they are computed is open.
- Showing trades before their block is final. Trades appear and count at Finalized only. Monad has no global mempool anyway (`newPendingTransactions` is not supported).
- Running a validator, or serving public RPC from our node.
- Replaying quotes older than about 3 hours from our own node. A full node keeps only \~40,000 blocks of state, so that stays on archive providers.
- A UI redesign, which is its own track.

## Decisions

Thirteen choices are settled; the open ones are under Open questions. Each section below follows from this table.

| Area | Decision | Why |
| --- | --- | --- |
| Backend language | Rust for the whole backend: event reader, state mirror, in-process EVM, venue modules, quotes, trades, gas, markouts, store, stream and REST. The frontend stays TypeScript. | One language, no garbage-collector pauses, direct access to the event ring, and an in-process EVM (`monad-evm2`). |
| Trades | Shown and counted only when their block is final | No retractions and no speculative decoding, about 0.6 s after proposal. |
| Late quotes | A venue that misses a block stays on screen, greyed and labelled with its age, for up to 3 blocks (\~1 s). It is never used in comparisons. | One miss doesn't make a venue flicker, and no stale price lingers. |
| Gas | Exact per transaction, from a marked cutover date; migrated days before it stay sampled estimates | The event feed sees every transaction, where a sampled estimate was ±5–10% off. |
| Time | Trades and markouts use the block's proposal time (`proposal_epoch_nanos`), not the 1-second block timestamp | Markouts anchor on when the trade happened, not up to a second earlier. |
| Quote computation | In-process `monad-evm2` (`alloy-rs/evm2`) over a ring-fed `StateMirror` behind a `CallExecutor` trait, for every venue and with no RPC quote fallback: the node is read only to hydrate the mirror, pinned to a block hash, and `RpcExecutor` stays behind the trait for the tools and an optional shadow check (decided 2026-12-14, the RPC fallback dropped 2026-12-15; originally `eth_call` to the local node first, `revm` optional). Never a native re-implementation of a venue's pricing. | The venue's deployed contract stays the source of truth while removing per-block `monad-rpc` load (450 ms a block across 4 cores when quotes ran there). |
| Venue model | One Rust trait (discover, watch, decode, quote, gas sources), one module per venue | The venues differ too much for a declarative format. |
| Store | SQLite, with its primary copy on the node host, a new schema, and every trade kept | One writer; about 14 MB of trades a day. |
| History | Migrated from the previous service's database and verified against the chain | Stored markouts cannot be recomputed. |
| Stream encoding | The v2 protocol (JSON, gzip once per topic), one shared quote frame per block for all venues | The dashboard needs no new client, and one Execution tab costs 3.7 KB/s. A compact schema with a preset dictionary cut 64% on a benchmark session; it stays an option (decided 2026-11-30). |
| Hosting | A bare-metal host runs the node, the service (which serves the dashboard too) and the database, behind a TLS proxy; Litestream copies the database to object storage | Monad needs bare metal, and SQLite lives beside its writer. |
| Monitoring | Server-side metrics only; no real-user or synthetic probes for now | Enough for the rollout gates. |
| Naming | No version names: the product is just mpamm.wtf. | — |

## Monad facts the design relies on

Monad publishes every block's data at the Proposed state, a few hundred ms before it is final. The fastest feed, Execution Events, can only be read on the node's own host. Timings below are our measurements; everything else comes from the docs listed under Sources.

| Fact | Detail | What the service does with it |
| --- | --- | --- |
| Block time | 300 ms since MIP-12 (mainnet v0.15.1, 2026-07-23). We measured a 305 ms average on 2026-11-22. | Everything is budgeted against one 300 ms block. |
| Commit states | Proposed → Voted (QC) → Finalized → Verified. On the public RPC, Voted came 292 ms after Proposed, Finalized 543 ms and Verified 1,459 ms (medians over 20 s). A block can skip Voted. | Quotes at Proposed; trades, gas and storage at Finalized. Verified is not needed. |
| Block identity | Before finalization a block is identified by its block id, not its number. Two proposals can share a number. A losing proposal is never announced: another block is finalized at that height. | Speculative quotes are keyed by block id; abandonment is inferred at finalization. |
| Speculative execution | Execution runs on proposed blocks before consensus decides. `latest` = Proposed, `safe` = Voted, `finalized` = Finalized. The state root trails by D = 3 blocks. | Quotes read Proposed state, pinned to the block hash. |
| Execution Events | A shared-memory ring written by the execution daemon, readable only on the same host. SDKs in C (`libmonad_event`) and Rust (`monad-event-ring`, `monad-exec-events`). | The service reads the ring directly, in Rust. |
| Event timing | `BLOCK_START` comes as execution begins, the first `TXN_HEADER_START` about 1 ms later, and most transaction events less than 1 µs after the transaction completes. | A block's logs and state changes are known within its execution time. |
| Event order | Different transactions' events can interleave. Within one transaction: logs, then call frames, then state accesses, each in index order. A log's `index` counts within its transaction; `ACCOUNT_ACCESS` / `STORAGE_ACCESS` carry `txn_idx` on descriptor `flow_info` and `access_context` (`BLOCK_PROLOGUE`, `TRANSACTION`, `BLOCK_EPILOGUE`). | Block-level log indexes sum earlier transactions' `log_count`; state diffs sort by `(access_context, txn_idx, access_index)` at `BLOCK_END`. |
| State changes | `STORAGE_ACCESS` carries address, slot key, `start_value`, `end_value`, `modified` and `transient` flags (`monad-execution` diffs `original` vs `current`, so reverted storage writes never set `modified`); `ACCOUNT_ACCESS` carries prestate `code_hash` plus balance and nonce changes. | Feeds the in-process `StateMirror` directly off the ring and detects which venues changed in each block. |
| Ring overwrite | The ring never waits for readers. A slow reader loses events, detected by a sequence-number gap or an expired payload. The default size holds "several minutes" of blocks at 10k TPS. | Gaps are repaired from the node's RPC, then from hosted archives. |
| Schema hash | The ring header carries a hash of the event layouts; a reader built for another node version must not read it. | The service build is pinned to the node version; both upgrade together. |
| `eth_call` pools | Calls at or under 8,100,000 gas run in a pool of 1,000; larger ones in a pool of 20. A call with no gas limit that runs out in the small pool is retried in the large one. Our own node caps `eth_call` at 30M gas by default. | Every quote call sets its gas and stays under 8.1M. |
| Batch vs Multicall3 | A JSON-RPC batch runs its calls in parallel; Multicall3 runs them one after another. | Large multicalls are split into parallel batches. |
| History on a full node | All historic blocks, receipts and logs (providers back older data with a separate archive), and as much state as the disk holds: "about 40,000 blocks" on a 2 TB disk, about 3.3 hours. Traces need `--trace_calls`. `rpc2.monad.xyz` and `rpc-mainnet.monadinfra.com` serve old state. | History and gap repair beyond the node keep the hosted archive pool. |
| Hardware | Bare metal only ("Cloud-based environments are not officially supported"): 16 cores at 4.5 GHz+, 32 GB+ RAM, 2 TB NVMe for TrieDB plus 500 GB, PCIe Gen4x4, 100 Mbit/s. | The node host is a dedicated server. |
| Block delivery | Full nodes receive proposals over secondary RaptorCast from validators, in groups of up to 150, and may join several groups. Propagation time is not documented. | Join three groups (`max_num_group = 3`). |
| Node recovery | Soft and hard resets skip execution, leaving no local logs or receipts for skipped blocks. A full replay re-executes them: slower, but no gap. | After a reset, the service backfills the skipped range from hosted RPCs, using its cursor. |
| WebSocket on our node | `--ws-enabled` requires the event ring; without it, RPC exits with an error. `monadNewHeads` / `monadLogs` read the same ring. | Local subscriptions fail together with the ring; the independent cross-check is the hosted pool's `monadNewHeads`. |
| Timestamps | Block `TIMESTAMP` has 1-second granularity; about 3 blocks share each second. `BLOCK_START` carries `proposal_epoch_nanos`, and every event descriptor carries `record_epoch_nanos`. | Trades and markouts use the proposal time. |

## Architecture

One Rust service on the node's host does everything time-critical: it reads the event ring, quotes every venue, counts trades, and serves the stream, REST and the dashboard. Litestream copies its database to object storage.

| Part | Runs on | Owns |
| --- | --- | --- |
| Monad full node | Node host | Receiving and executing blocks, the event ring, local RPC (discovery, cold hydration, gap repair) |
| Event reader | The service, on its own core | Reading the ring, the watch set (`watch_gen` swapped at `BLOCK_START`), block assembly, sorted state diffs, gap detection |
| State mirror & EVM | The service (`mpamm-evm`, dedicated CPU pool) | `FinalizedBase` + `ProposedOverlay` chain fed by `STORAGE_ACCESS`/`ACCOUNT_ACCESS`, running `monad-evm2` behind `CallExecutor` |
| Venue modules | The service | Each venue's discovery, sources, decoding, quoting and gas destinations |
| Quote engine | The service | Per-block quote jobs (the watched selections first, then a rotating background) and depth passes over `CallExecutor`, deadlines, late venues, shadow parity |
| Trade pipeline | The service | Decoding at Finalized, pricing, attribution, exact gas, markouts |
| Store | The service, with SQLite on the host | Trades, totals, cursors and revisions; a continuous copy to object storage (Litestream) |
| Stream and REST | The service (`axum`) | The v2 stream, REST and the dashboard's files: subscriptions, snapshots, compression |
| Exchange feeds | The service | Live references from Binance and Kraken; past prices from Binance's and Bybit's archives |
| Hosted RPC pools | Providers | Fallback mode, history, gap repair beyond the node |
| TLS proxy | nginx on the host | HTTPS for viewers, in front of the service's loopback port ([deploy.md](deploy.md)) |

**One process, separated by threads.** The event reader owns a pinned core and never waits on anything. CPU-bound `monad-evm2` quote batches run on dedicated `rayon` pools so EVM execution never starves the Tokio async runtime (HTTP/WS gateway, feeds, trade pipeline), and SQLite writes go through one writer thread. A crash restarts the whole service, which resumes from its cursor in seconds (see Failure modes).

Building blocks: `tokio`, `axum`, `alloy` (ABI and RPC), `monad-evm2` (`alloy-rs/evm2`, in-process Monad EVM), `rayon` (the EVM's fast, bulk and depth pools), `rusqlite`, `monad-event-ring` / `monad-exec-events`, `tokio-tungstenite` (exchange feeds), `flate2` (gzip, once per topic), `serde`, and `tracing`.

## Hosting and the node host

One bare-metal server runs the Monad node, the service and the database. The service serves the dashboard too, and viewers reach it through a TLS proxy on the host. Litestream copies the database off the host as it changes ([deploy.md](deploy.md)).

### Layout

| Place | Runs | Why |
| --- | --- | --- |
| Bare-metal host | Monad full node, the mpamm service (with the dashboard's files), SQLite, the TLS proxy | Execution Events are readable only on the node's host. SQLite lives beside its one writer, so no internet link sits inside the counting path. |
| Object storage | A continuous copy of the database's write-ahead log: Litestream, run by the service, to an S3-compatible bucket | Point-in-time recovery if the host is lost, to any second of the last 7 days. |
| Viewers | Stream, REST and the dashboard from the host, through its proxy | No relay adds a hop to every message. |

**Why the database lives on the host:** SQLite is a file inside the process that writes it, and the service writes at every final block. A database elsewhere would mean Postgres over the internet, and every count of trades, volume and gas would depend on the link between two providers: if it dropped, counting would stop until it came back (correct, but stalled). Litestream gives an off-host copy without that dependency.

### Hardware

Monad's docs set the same hardware for full nodes as for validators, except bandwidth:

| Part | Requirement | Note |
| --- | --- | --- |
| CPU | 16 cores at 4.5 GHz+ base (e.g. Ryzen 9950X / 7950X, EPYC 4584PX) | The service needs cores of its own; see CPU layout. |
| RAM | 32 GB+ | The event ring lives in huge pages, which come out of this budget. |
| Storage | 2 TB NVMe for TrieDB, 500 GB for MonadBFT / OS, both PCIe Gen4x4 | The docs rank Samsung 980/990 Pro first and flag Nextorage as unreliable. SQLite goes on the 500 GB disk or a third disk. |
| Network | 100 Mbit/s for a full node | Plus the stream's outbound traffic to viewers. |

### Node configuration

- Install a full node per the [full-node installation guide](https://docs.monad.xyz/node-ops/full-node-installation.md), as systemd units: `monad-bft`, `monad-execution`, `monad-rpc`.
- Mount hugetlbfs with `hugeadm --create-user-mounts monad` in a oneshot unit, so it survives reboots.
- Start execution with `--exec-event-ring <hugetlbfs path>/event-rings/monad-exec-events`. Set the size shifts explicitly (`<name>:<descriptor-shift>:<payload-buffer-shift>`) so the ring holds at least 10 minutes of blocks, long enough to restart the service without a gap. Size `/proc/sys/vm/nr_hugepages` to match, or execution exits with "no space left on device".
- Start RPC with `--exec-event-path` (the same ring) and `--ws-enabled`, bound to localhost only.
- Leave `--eth-call-provider-gas-limit` at its 30M default; every quote call stays under 8.1M anyway.
- Disable `--trace_calls`, which the Debian package turns on by default. Nothing needs call frames: attribution and relay gas read a transaction's `to` and calldata from `TXN_HEADER_START`.
- In `node.toml`, set `enable_client = true` and `max_num_group = 3` (the documented example), so proposals arrive from up to three validators. The docs say full nodes "can (and should) join multiple secondary RaptorCast groups for redundancy."

### CPU layout

The node needs its cores on time; the docs exclude VMs for exactly that reason. Node daemons and the service run in separate cgroups with separate core sets. The event reader gets a core of its own, because at 10k TPS it has "about 10 microseconds to process each event." As shipped, the reader pins itself to core 0 (`reader_cpu`) and the in-process EVM runs 6 threads (`evm_threads`): 2 fast, 3 bulk and 1 for depth passes.

### Placement

The host should sit where proposals reach it fastest, since viewers' distance is handled separately (edge relays are an open question). The docs give no propagation figures; `mpamm-reader` measures how long `BLOCK_START` trails each block's `proposal_epoch_nanos`, per proposer. A validator can also list our node under `full_nodes_prioritized`, which needs an agreement with that validator's operator.

### Upgrades and recovery

- Monad ships node releases often (v0.16.0 to v0.16.7 so far). The service reads the ring's event layouts, pinned to the node version by the schema hash, so each node upgrade ships with a matching service build. During the window, the service runs in hosted fallback mode, counting trades while quotes pause (see Failure modes).
- If the node falls behind, the docs offer a soft reset (statesync), a hard reset (snapshot) or a full replay. The first two skip execution, leaving no local logs or receipts for the skipped blocks; the service backfills that range from the hosted archive pool. A full replay leaves no gap but takes longer.
- Hosted RPC pools stay configured: hot for fallback mode, archive for history and gap repair. Their credentials live in the host's environment, never in code or logs.

### Exposure

The host exposes only the TLS proxy, the node's P2P ports and ssh. The service, RPC, WebSocket and the ring listen on loopback only.

## Event reader

A dedicated thread in the service reads the event ring, keeps only what the venue modules watch, and assembles each block. It holds no business logic: no prices, no USD, no venue names. It does two jobs: it tells the quote engine which venues changed at Proposed, and it hands the trade pipeline each block's data at Finalized.

### What it reads

The reader uses `ExecEventRing` and `EventReader` from `monad-event-ring` and `monad-exec-events`. It tracks commit states itself from the consensus events, and infers that a proposal was abandoned when another block id finalizes at its number. The SDK's `CommitStateBlockBuilder` reports abandonment explicitly, but it sits on `ExecutedBlockBuilder`, which copies every block whole. So it serves as a test oracle, not as the hot path.

| Event | Used for |
| --- | --- |
| `BLOCK_START` | Opens a block: block id, proposed number, round, epoch, parent hash, execution inputs (`beneficiary`, `prev_randao`, timestamp, base fee, gas limit, transaction count), and `proposal_epoch_nanos`. |
| `TXN_HEADER_START` | Transaction hash, sender, `to`, type, gas limit, gas price or fee caps, and calldata: for gas and attribution. |
| `TXN_AUTH_LIST_ENTRY` | EIP-7702 delegation changes on watched accounts (invalidates cached account code in `StateMirror`). |
| `TXN_EVM_OUTPUT` | The receipt: status, `log_count` (for block-level log indexes) and gas used. |
| `TXN_LOG` | Address, topics and data of each log from a watched address. |
| `ACCOUNT_ACCESS` / `STORAGE_ACCESS` | Committed state diffs for watched contracts (`modified && !transient`, balance/nonce/code-hash changes), tagged with `flow_info.txn_idx` and `access_context` and sorted at `BLOCK_END` for `StateMirror`. |
| `BLOCK_END` | Closes the block: Ethereum block hash and execution outputs. |
| `BLOCK_QC` / `BLOCK_FINALIZED` / `BLOCK_VERIFIED` | Commit-state changes. |
| `BLOCK_REJECT`, `TXN_REJECT` | A proposal, or a transaction, that produced nothing. |

Call frames, access-list entries and perf events are skipped.

### The watch set

The venue modules and `StateMirror` declare what to watch. Each change increments a monotonic `watch_gen`, is applied strictly at the next `BLOCK_START` (never mid-block), and only ever grows by merging. Every assembled block and `Executed` output carries the `watch_gen` active when its `BLOCK_START` was read.

- **Logs:** (address, topic0) pairs from every module's sources: trades, state and attribution, plus log-based gas sources.
- **Transactions:** every transaction whose `to` is a venue's gas destination, or a relay whose calldata names one (FastLane's handler, for example), for exact gas. Also every transaction that emitted a watched log, for attribution.
- **State (`StateFilter`):** contracts mirrored for `monad-evm2`, split into `AllSlots` (propAMM pools, oracles, vaults and factories — low write volume, captures dynamic tick/bin writes immediately) and `Slots(HashSet<B32>)` (high-traffic shared contracts: the registry's tokens such as `USDC`, `USDT0` and `WMON`, filtering out unrelated transfers in the zero-copy ring filter). Uniswap v4's `PoolManager` is followed whole: it saw 0.74 swaps a block on 2026-12-14, so copying every write costs a few events a block and a tick a leg walks into for the first time is served at once. A venue can still put a contract in `Slots` from its `watch()`, and the mirror then follows it slot by slot.

A log's address and topics sit in its payload, so the reader reads the head of every `TXN_LOG`, `TXN_EVM_OUTPUT`, `ACCOUNT_ACCESS` and `STORAGE_ACCESS` payload and copies only matches (skipping `!modified` and `transient` storage accesses before allocation). It uses the zero-copy `try_filter_map_raw` API (payload plus descriptor flow tags), which discards results whose payload expired mid-read. The descriptor's flow tags (`block_seqno`, `txn_idx`, `account_idx`) supply the transaction context for state diffs and let the reader skip unwatched event types without touching payloads.

### What it produces

| Output | When | Contents |
| --- | --- | --- |
| Block executed | At `BLOCK_END` (Proposed) | Block id, number, hash, proposal time, `BlockEnv` inputs (`beneficiary`, `prev_randao`, timestamp, base fee, gas limit), `watch_gen`, and sorted state diffs for `StateMirror`. The quote engine starts from this. |
| Block data | Held in memory until the block's fate is known | Watched logs (with transaction hash, transaction index and block-level log index) and watched transactions. |
| Block final | `BLOCK_FINALIZED` | The finalized block id. The trade pipeline takes that block's data, and any other proposal at the same height is dropped. |
| Gap | Sequence gap or expired payload | The sequence range lost and the block numbers it touched. |
| Heartbeat | Every second | Writer and reader sequence numbers, so ring lag is visible. |

A log's ring `index` counts within its transaction, while trade ids use the index within the block. The reader adds the `log_count` of every earlier transaction, using `BLOCK_START`'s transaction count to know when every receipt is in; a rejected transaction adds no logs. Trade ids therefore stay `venue-txHash-logIndex`, the ids the migrated history carries, so it and new trades never collide or double up.

### Restart and gaps

- On start, the service resumes from its last committed final block + 1. The reader rewinds to the oldest event still in the ring and replays from there. If that block has already left the ring, it reports a gap straight away.
- A sequence gap or expired payload never stops the reader. It reports the gap and carries on at the next `BLOCK_START`.
- Commits wait for gap repair: the service fetches the missing blocks from the node's own RPC (`eth_getLogs` by block hash, plus full blocks for gas and attribution). It falls back to the hosted archive pool when the node itself lacks them, after a reset.

## Block lifecycle

The service acts twice per block: it quotes at Proposed, and it decodes and counts trades at Finalized. Voted and Verified change only a label.

![Block commit states and what the service does at each](assets/block-lifecycle.png)

- **Keys:** before Finalized, quotes are keyed by block id. After it, everything is keyed by block number.
- **Skipping:** a block can go straight from Proposed to Finalized, so Voted is optional.
- **Lag:** if execution lags consensus, `BLOCK_START` can arrive after consensus has voted. The docs say execution "implicitly considers everything it executes to only be proposed", so the service relies on the order of events, not their timing.
- **Order:** final blocks commit strictly in order. A missing block holds every later commit until it is repaired.

## Quote engine

The quote engine quotes every venue at every block, pinned to that block, executing each venue's deployed quoter bytecode in-process via `monad-evm2` over a ring-fed `StateMirror` (decided 2026-12-14). A quote is not in the event stream: it only exists by running the venue's own pricing code against the block's state, so the engine runs that code for every venue the moment `BLOCK_END` arrives, with zero per-block RPC calls once warm.

### Trigger and order

- The reader's "block executed" output updates `StateMirror` with that proposal's sorted state diffs and starts quoting that block id, with the block hash and `BlockEnv` inputs already known.
- Every venue is quoted at every block in two phases (decided 2026-12-16), both against the reference frozen at the block's start (one `FramePricer`, the exchange rows taken once), so every row of a block compares and describes one explicit block:
  - **Watched:** one job per venue over the selections someone watches, the product of their markets and sizes (a few extra legs cost less than more jobs). Every venue's job starts at once, and the block's frame waits for these jobs alone (*Publishing*).
  - **Background:** once every venue's watched job has ended (published, failed, late or busy), each venue quotes its share of its markets at all four sizes, the first venue rotating with the block number so none always queues last. These answers never make a frame; the stream carries them only in a new quote topic's snapshot (*Publishing*). A block's background is skipped once a later block's has started: it would only quote older state.
- Each venue has at most one job in flight per phase. A venue still quoting block B's watched selections skips B+1's, and its row is late for that frame; a background job still running makes the next block's background busy, never its watched job. Other venues never wait.
- **What is watched:** every market and size a stream `quotes` topic is subscribed to, plus MON/USDC at $1,000 always, the dashboard's opening selection, so the default chart and its LAG never gap. The gateway takes the selection's demand (`Engine::watch_quotes`) when it creates a quote topic's group and drops it with the group, as depth does, and the engine reads the set at each block's start. REST never adds to it: a request never starts quote work. If viewers spread over most markets, the watched jobs grow toward full ones and the frame slows toward their time.
- **Rotation:** each venue's background job quotes 1/k of its markets, the share quoted longest ago, so every market comes round every k jobs; k is 1, 2, 4, 8 or 16 and starts at 1 (every market every block). A background job that ends late or busy doubles k, and 50 in a row published within half the deadline halve it, so more heavy venues refresh the unwatched markets less often instead of missing the deadline. Watched selections are quoted every block whatever k is. At k above 1 an unwatched selection gets the venue's chart point and statistics every k blocks, shows no LAG for the venue until it has been watched for about 15 s (50 blocks), and its row in the full matrix and in a new topic's snapshot can be k blocks old, never more than 32 (*Publishing*). Each change of k is a `quote_rotation` note.

### Reads (`CallExecutor`)

- Venue modules issue contract reads through `QuoteCx.exec: &dyn CallExecutor` (`chain::quote_many`, or `chain::spec` / `chain::returns` around one mixed `call_batch`), at the job's block. None of the 11 venues know whether a call ran in-process or over RPC. The trait is `mpamm-core`'s; `CallSpec`, `CallOutcome` and `RpcExecutor` live in `mpamm-chain`, which the core depends on, and the core re-exports `CallSpec` and `CallOutcome`:

```rust
pub struct CallSpec {
    /// None: `eth_call`'s zero address (Metric v1's oracles); Lunarbase's quoters run from its whitelisted route.
    pub from: Option<[u8; 20]>,
    pub to: [u8; 20],
    pub data: Vec<u8>,
    pub gas_limit: u64, // CALL_GAS = 8_000_000
}

pub enum CallOutcome {
    Return(Vec<u8>),
    /// Contract reverted cleanly (revert bytes preserved for venue reason parsing).
    Revert(Vec<u8>),
    /// Out-of-gas, transport failure, or unreadable block.
    Error(String),
}

#[async_trait]
pub trait CallExecutor: Send + Sync {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError>;
    /// Raw storage words (Lunarbase's ERC-1967 implementation slot), each with its own failure.
    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError>;
    /// Who runs the reads, for logs (`local`, `hot`).
    fn label(&self) -> &str;
}
```

- Preserving raw revert bytes in `CallOutcome::Revert` keeps venue cooldowns and revert classifiers (Uniswap `cold`, ThogAMM `"maker: balance"` and `"maker: side off"`, Metric `PoolPaused`) identical across `EvmExecutor` and `RpcExecutor`: `CallOutcome::into_result` renders a revert as monad-rpc's error for it (an `Error(string)` one reads `rpc error 3: execution reverted: <reason> (reverted: <reason>)`, the reason decoded as monad-ethcall decodes it), and `RpcExecutor` reports a revert as `Revert` only when its data renders back to the node's exact words, keeping them otherwise.
- Every quote call carries an explicit gas limit of at most 8,100,000 (`CALL_GAS = 8_000_000`). Heavy reads stay split (Hanji one book per call, 0.22–0.90M gas; Kuru v2 the same, 0.24–0.88M; Uniswap v4 one leg per call, 38k–2.8M gas, with legs that walk past 8M reverting and sitting out). Because `monad-evm2` enforces Monad's exact gas schedule (`MonadTen`: 8,100 gas per 128-slot page, 10,100 cold account, 8 MiB linear memory, repriced precompiles, staking and reserve-balance precompiles), heavy walkers hit the 8M cap at the same tick as `monad-rpc`.
- On the live ring path, `EvmExecutor` runs batches on dedicated `rayon` thread pools via `MonadEvmFactory` (reserve-balance rejection off for read-only simulation; hardfork resolved with `MonadHardfork::from_chain_and_timestamp(143, block.timestamp)`; `MonadBlockEnv` populated from `BlockStart` at base fee zero, so `BASEFEE` and `GASPRICE` read 0 as they do in monad-rpc's `eth_call`; `Recovered::new_unchecked(MonadTxEnvelope::Legacy(...), spec.from.unwrap_or(Address::ZERO))` so `caller == origin` is the zero address Metric v1's oracles require unless the call names its caller (Lunarbase's whitelisted route); base-fee, balance, nonce, block-gas-limit and EIP-3607 checks and fee charging disabled; each call transacted and its state discarded, so legs never see each other's writes). A call that runs out of gas answers monad-rpc's `-32603 out of gas` error, and any other halt (an invalid opcode, a bad jump) its bare `execution reverted`, as probed on the public node.
- **Three pools, by the kind of batch, never by venue:** every quote batch starts on the fast threads (the look-up of its last answers, storage reads), and one with 64 calls or fewer to run runs there whole; a longer one (ThogAMM's ~600 legs) hands its calls to the bulk threads, so it never holds up every other venue's 8 to 40. The watched jobs' batches (`Evm::watched_executor`) run whole on the fast threads however long, never behind a long background batch on the bulk threads; background jobs keep the quote lane, so their long batches have at most the bulk threads for their deadline. Watched jobs and depth passes share their venue's answers, warming and stats, and depth passes run on threads of their own (`Evm::depth_executor`). `evm_threads` is every EVM thread: the bulk pool takes half, depth passes a sixth (one at least) and the fast pool the rest, so the shipped 6 run 2 fast, 3 bulk and 1 depth; below 3 there are too few to split, and one pool runs every batch. `/api/health` → `evm.pools` counts each pool's threads and calls.
- **Kept hosts:** each EVM thread keeps its `MonadHost` from call to call (made per call, a host cost each call its own allocations): evm2 discards a transaction's state, warm accounts and slots after each call, and what the host cached of the state is cleared before the next, but code, which is keyed by its hash. What a thread's calls read of one view serves that view's other calls on the thread without the mirror's lock, and is dropped at another view or after a call left unanswered; every key a call reads is still logged, so answers are reused exactly as if each call had a host of its own.
- `monad-evm2` (`category-labs/monad-alloy-evm2` on `alloy-rs/evm2`) is pinned by commit/tag in `service/Cargo.toml` alongside `monad-exec-events` (with `alloy-primitives` / `alloy-sol-types` aligned to `1.7` and `@stable` Rust ≥ 1.96). Its default feature set (`std`, `c-kzg`, `secp256k1`, `portable`, `blst`) builds inside `service/build/Dockerfile` with no extra system libraries.
- `RpcExecutor` (`eth_call` batches of 25) stays behind the same trait for the tools (`quote-at`, `verify-venue`, `depth-at`, `evm-parity`) and the optional shadow check; live quotes never use it. Cold state is hydrated with account and storage reads pinned to a block hash (`RpcFetch`), never with `eth_call`.
- The pair-terms reference (exchange mid, wrapper rate, stablecoin cross) is captured once at the start of each job. A stable/stable market (USDC/AUSD) has no exchange book of its own: its reference is the ratio of its legs' USDT prices (USDC from Binance USDCUSDT, USDT0 = 1, AUSD from Kraken AUSD/USD over USDT/USD), and it has no exchange rows. A leg book that is down leaves the market unmarked rather than pegged at 1.

### State mirror and `monad-evm2`

`mpamm-evm` keeps `StateMirror` in memory with two strict invariants: its base is only ever read at a final block's hash, never from a proposal, and an account or slot is served only when every block the view spans was read while the ring was copying it. Every venue's quotes and depth curves read it, and none falls back to the node: a batch it can't answer whole fails `NotReady` (warming, no view of the block, a failed read), and the venue misses that block.

- **Layered state:** the base is the newest final block. It holds each account and slot a quote has read, read pinned to that block's hash (EIP-1898) the first time a call needs it, or in one batch per kind before a call that read it runs again. Each proposal that finished executing adds an overlay of its watched changes in block order, keyed by consensus `block_id`, linked by `parent_hash`, and carrying its own `BlockEnv`; a view at a proposal is its chain of overlays down to the base, so a fork is another chain. On `Output::Final` the winning overlay folds into what the base holds and overlays at or below it are dropped; on `Output::Abandoned` that overlay is dropped. Code is kept by `code_hash`, and the last 256 final blocks' hashes serve `BLOCKHASH`.
- **Two-phase warming:** a call that reads an account or slot the mirror doesn't follow yet runs to its end on reads of the node at its block, each key read at most once per pass and EVM thread (a scratch cache on the view, dropped with it and never written to the base: ThogAMM's 1,224-call warming pass made 268 reads of the node in all), so one pass finds everything it reads. Its batch fails `NotReady`, and those keys join the reader's `WatchSet` in one atomic `grow` (generation `G`), which the reader swaps in at the next `BLOCK_START`. A view serves them once the base and every proposal above it were read with `watch_gen >= G`, that is from the first final block that started after the swap. A new slot of a contract followed whole (`AllSlots`) is served at once, read at the base's hash, because the ring already copies every write to it; on a contract followed by slot, it warms like a new contract. What the watch set already copies when the mirror starts is followed from that generation. The EVM's threads are shared and a cold call waits on the node for each read, so one pass per venue at a time reads unfollowed state: a call of another pass (a depth pass beside the block's quote job) that needs it ends at that read, unanswered. A pass whose deadline passed stops at its next read, keeping what it found. Once every venue is warm, quoting reads the node only for state no quote read before (a price moving into new ticks or levels): `/api/health` → `evm.mirror` counts `baseReads` and `unfollowedReads`, which otherwise stay flat.
- **Skip unchanged calls:** each in-process venue keeps, per call, its last answer with every key the call read and the value it saw, and which block fields it read (`TIMESTAMP`, `NUMBER` or `BLOCKHASH`, `COINBASE`, `PREVRANDAO`, `GASLIMIT`, seen by an inspector). The call reuses that answer at a later block when every key still holds what it saw and every field it read is unchanged, so a quoter that reads `block.timestamp` (ThogAMM's age spread, an oracle's staleness check) runs again whenever the timestamp moves and a pure reserve, tick or book read runs again only when its state changes. The venue's own code still turns the answers into rows against the new reference. An answer not asked for again within 64 blocks is dropped, and one that read `NUMBER` or `BLOCKHASH`, which holds at its own block only, within 2: kept 64, a venue pricing every leg by its age left ~35,000 dead entries for each batch to sweep under its cache's lock.
- **Fail-closed invalidation and shadow parity:** a ring gap, expired payload, record error or reopen (`Output::Lost`), a final block the ring couldn't deliver (`Output::Missing`), or entering fallback mode calls `invalidate()`: the base and every overlay are dropped (code and the followed keys stay, since the watch set only grows) and no quote is answered until the next final block seeds a new base. A block whose `ACCOUNT_ACCESS` names a `code_hash` other than the one the base holds has the base read that account again (a proxy upgrade changes a storage slot, which the mirror already follows). A call reading an account created in a proposal, or one a `TXN_AUTH_LIST_ENTRY` (EIP-7702) may have delegated, goes unanswered until a final block's hash says what its code is. `evm_shadow_sample` (0 to 1; 0 by default, a diagnostic) has the node answer that fraction of the batches answered in process too, off the quote's path and at the same `BlockRef`, and compares every call and storage read: a return, revert or out-of-gas that differs (the node's other errors carry nothing to compare) is kept for `/api/health` (`evm.mismatches`, the `evm_mismatch` alert) and the venue's first writes a `quote.evm.mismatch` note; its quotes stay in process. One check per venue waits on the node at a time; a sample taken meanwhile is dropped, so even a full sample never stacks batches on it.
- **Why `monad-evm2` over `monad-revm`:** `evm2` runs up to 2× faster on read-heavy workloads, `MonadEvmFactory` disables reserve rejection by default for read-only simulation, and `CallExecutor` confines the engine to `crates/evm/`.

### Deadlines and late venues

- Each venue's job gets a deadline, in either phase: 150 ms by default, configurable. A venue that misses it is late only for itself.
- A late venue stays on screen with its last rows, greyed and labelled with their age, for up to 3 blocks (about 1 s). After that it is hidden until it quotes again.
- Late rows never take part in same-block comparisons (best price, spread chart, rankings, the CEX columns).
- With in-process `monad-evm2` execution, misses should be rare. Expected causes are cold warming (a venue's first blocks after a start or an invalidation, and a newly listed market), a saturated host, fallback mode (no quotes until the ring returns), or a service restart.

### Publishing

- One shared frame per block for all venues (decided 2026-11-29), of the watched selections and the exchanges' rows: it goes out when every venue's watched job has answered, or at the deadline with the silent ones marked late, and never waits for the background. It carries the block number and block id, and the CEX comparison columns computed for each venue against the block's reference. Its telemetry (`durationMs`, `adapterMs`) times the watched jobs.
- Why one frame and not a message per venue: a frame shows every venue at the same block, so the best price, the spread chart, the rankings and the CEX columns are settled once, and the page redraws once per block. The cost is that a frame waits for its slowest venue, which is why quotes run in process on `monad-evm2` rather than on `monad-rpc`'s 4 cores, and why it waits for the watched selections only: quoting every market, ThogAMM's job alone set every frame's time (48–70 ms on beta, against 7–21 ms for the others).
- If the proposal is abandoned, the next block's rows replace its rows.
- Background answers join their block's frame in the execution history (the chart's seed, spread statistics and LAG) while that proposal stands, with their spreads and mids; where the frame has a row for the same venue, market and size, the frame's wins, and an abandoned proposal's answers join nothing.
- REST (`/api/quotes`, `/api/markets`) returns the full matrix: every venue's latest row for every market and size (the engine's board), a watched leg's from the newest frame and any other's from the venue's latest background job, under the newest frame's head. A row doesn't carry its own block. One missing venue never blanks a snapshot.
- The board serves no row more than 32 blocks (twice `ROTATION_MAX`, about 10 s) behind its newest block, to REST and to topic snapshots alike. A healthy rotated leg refreshes at least every 16 background jobs, and a venue runs at most one a block (a busy one skips a block), so the bound drops only a leg its venue stopped publishing: every leg of a venue in an outage, or the legs of a share whose job fails each time it comes round while the venue's other shares publish. Such a leg leaves the matrix instead of standing at its last quote, and comes back with the venue's next row for it.
- A quote topic's snapshot, sent when it is subscribed, is the full matrix for its market and size, the exchanges' rows included. A selection no frame carried, such as one a tab switches to, opens with the background's rows instead of an empty point in every venue's chart line and a blank table.

### Depth curves

Depth curves follow each head and coalesce while a pass runs, executing through the same `CallExecutor` as quotes (`monad-evm2` on `StateMirror`). `depth_min_interval_ms` (500 ms as shipped) is the interval a pass starts: a block executed inside it waits, and past it a pass waits for the next block. In fallback mode no head arrives, so curves keep their last pass until the ring returns.

- **A pass starts as its block executes**, as a quote frame does, so the AMM state it quotes is as fresh as the CEX frame it captures; a 1 s timer quoted a block 167 ms older than its frame on average (p95 343 ms). Replayed through the real scheduler on 630 s of MON/USDC block executions recorded on the beta (2,092 blocks, 2026-12-19, each timed as the quote engine started on it, which is when depth hears of it), 500 ms passed 1.57 times a second, 638 ms apart on average and 976 ms at most, every pass as its block executed. 500 is between one block and two: blocks executed 302 ms apart at the median (p99 490 ms), and two spanned 380 to 827 ms (median 603), so a pass waits for a third block only when two come within 500 ms, as 12% of passes did. At 600, 52% did (1.33 passes a second). Longer intervals hardly lower the rate, because more blocks are held and a held block that goes out at the deadline frees the next (below): 700 passed 1.25 times a second, 800 1.30 and 900 1.52. Only 1,000 gets to one a second, with exactly the 1 s timer's passes.
- **A held block goes out a second after the pass before, and the next block passes as it executes.** A block executed during the interval waits for a newer one until then (`MAX_PASS_GAP`, as long as a 1 s timer left between passes), so passes are at most a second apart while blocks come, and a stalled chain's last block still gets its pass. Counted from the pass before, a held block goes out only when no block executes between the interval's end and the deadline, which never happened in the recording (its longest gap was 530 ms, 13 over 500). Counted from the held block instead, a long gap after a short one sends the held block out just before the next block executes, which then falls inside the interval that late pass started and is held in turn. The pass at the deadline starts no interval for the same reason: had it started one, a gap near 900 ms after each short one would put the next block inside it, and 78% of passes would quote a held block, a second apart. Freed, the next block can pass just after the held one, so up to 3 passes start within a second; the cadence still averages 2 a second at most, a 500 ms timer's rate. From a second up, the interval's end is the deadline and starts the next interval: a 1 s interval publishes exactly a 1 s timer's passes. Through the real scheduler, the age of the curve on screen (mean / p95, ms) and the share of passes that quoted a held block:

  | Block executions | 1 s timer | Deadline from the held block, 500 ms | From the pass before, 1 s | The same, next block free (shipped) |
  | --- | --- | --- | --- | --- |
  | Recorded | 682 / 1,169 | 343 / 669, 0.7% held | 340 / 660, none | 340 / 660, none |
  | Recorded, each block's proposal-to-execution delay tripled | 708 / 1,232 | 460 / 1,031, 18% | 387 / 802, 3% | 375 / 764, 3% |
  | Gaps alternating 300 and 600 ms | 715 / 1,264 | 965 / 1,369, all | 465 / 870, none | 465 / 870, none |
  | Gaps of 200, 200 and 550 ms | 690 / 1,230 | 990 / 1,417, all | 490 / 917, none | 490 / 917, none |
  | Gaps alternating 150 and 900 ms | 887 / 1,567 | 512 / 965, 33% | 1,045 / 1,686, 78% | 533 / 961, 50% |
  | Gaps of 100, 950 and 950 ms | 540 / 990 to 965 / 1,815 | 624 / 1,265, 40% | 965 / 1,815, 50% | 514 / 948, 33% |

  On that 2 s cycle the timer's figure depends on where in the cycle it starts, a second being half the cycle: two of the three starts give 540 / 990. The other schedulers' don't. Shipped, passes ran 1.57 a second on the recording and 1.48 with its delays tripled, and at most 2 and 3 started within any one second. A model of the scheduler, which matched the real one pass for pass on every row above, tried 354 patterns of block gaps: under the shipped rule the curve on screen was never 10 ms older on average than under the 1 s timer or under the rule without the free block, and it was 328 ms younger than under the timer, averaged over the patterns.

- **Two kinds of pass don't wait.** A replaced tip goes at once. So does a market nobody was watching, on a pass of its own that leaves the watched markets' cadence as it was; viewers start these, so at most one runs an interval, and on a stalled chain one more a second at the deadline. A held block's pass at the deadline ends its interval as it starts but keeps its deadline as far off as any pass's: with a viewer opening a market every 25 ms on a stalled chain, passes ran 3.0, 2.35 and 2.15 times a second at intervals of 500, 750 and 900 ms, where a deadline moved back with the interval let them recur every second less an interval (4.0, 5.35 and 11.15).
- **Wire precision.** A snapshot goes out with each bps rounded to a hundredth and `refMid` to 8 significant digits, in the same schema. A full-precision bps is 17 digits that gzip can't shrink, and rounding moves no point a fifth of a pixel, even where the chart is widest (1,300 px across its ±18 bp, 36 px a bp). `build_snapshot` and `depth-at` keep full precision.
- **What a viewer pays.** Each pass goes to every viewer of its market. Measured on 2026-12-19 through the gateway (envelope and gzip as sent), from MON/USDC passes recorded on the beta: at 1.57 passes a second, every shape below costs a viewer less than one full-precision pass a second did, and 1.48 with the recording's delays tripled cost less still. Gaps the recording never showed can raise the rate to a 500 ms timer's at most, two passes a second on average, which costs 1.09 times as much on 6 curves and 1.18 times on 4 (gaps alternating 150 and 900 ms: 1.91 a second, 1.03 and 1.12 times). A second in which 3 passes start sends a viewer 3 frames, 3.4 KB on 6 curves.

  | MON/USDC snapshot | Frame, full precision → rounded | Per viewer, 1 s full precision | Per viewer, 1.57 passes a second, rounded |
  | --- | --- | --- | --- |
  | 4 curves, 60 points (the beta's, 151 passes) | 1,624 → 958 B | 1.62 KB/s | 1.50 KB/s (0.92×) |
  | 6 curves, 86 points (the same passes, two curves added) | 2,105 → 1,143 B | 2.11 KB/s | 1.79 KB/s (0.85×) |
  | 6 curves of all 25 sizes | 4,157 → 1,837 B | 4.16 KB/s | 2.88 KB/s (0.69×) |

- **Every pass is published, unchanged curves too.** A viewer ages its snapshot by `ts`: the chart marks it stale 1.5 s after it, and the size hint and the stream hub's replay drop it after 5 s. Skipping a pass whose curves repeat leaves the viewer's copy aging, so a skip would have to be followed by a publish within about a second, which leaves nothing to skip with passes 638 ms apart on average. Curves rarely repeat anyway: on MON/USDC every venue's quote was the same as the block before's in 8% of 246 blocks.
- **The depth thread.** One pass covers every watched market and passes never overlap. Each venue's part of a pass ends at the quote deadline (150 ms), and a warm MON/USDC pass takes 5 to 25 ms, so the thread is idle most of each interval, and over 90% of a second in which 3 passes start; viewers can add at most one pass an interval (a market nobody was watching), and on a stalled chain one more a second. Depth batches stay on the depth thread whatever their length (only quote batches hand calls to the bulk threads), so the quote frames never wait on them.

## Venue modules

Every venue is a Rust module implementing one trait, under `service/crates/venues/src/`; the reader and the core never name a venue. The registry is data that the service and the dashboard both read. How to write and verify a module: [venues.md](venues.md).

### The venue trait

```rust
#[async_trait]
pub trait Venue: Send + Sync {
    /// The venue id its trades carry, and static metadata for the web app.
    fn id(&self) -> &str;
    fn meta(&self) -> Vec<VenueMeta>;

    /// Finds the venue's markets on chain. Re-runs every 10 minutes and must
    /// merge into what it holds, never replace it.
    async fn discover(&self, cx: &ChainCx<'_>) -> Result<(), VenueError>;

    /// What the reader must copy out of the ring: trade, state and attribution
    /// logs, gas transactions and mirrored contracts. `NotReady` holds the cursor.
    fn watch(&self) -> Result<WatchSet, VenueError>;

    /// The trades in one final block. Called once per block, strictly in block
    /// order; an error holds the block, a single malformed log is skipped.
    fn decode(&self, cx: &DecodeCx<'_>, block: &FinalBlock) -> Result<Vec<Fill>, VenueError>;

    /// Bid and ask for every market and size, every read through `cx.exec`
    /// (`CallExecutor`: in-process `monad-evm2` over `StateMirror` live,
    /// `RpcExecutor` in the tools) pinned to `cx.block`.
    async fn quote(&self, cx: &QuoteCx<'_>, sizes_usd: &[f64]) -> Result<Vec<QuoteRow>, VenueError>;

    /// The transactions that are its own quote updates, for exact gas.
    fn gas_sources(&self) -> Result<Option<GasSources>, VenueError>;

    /// One-shot, dated history and gas repairs shipped with a decode or gas change.
    fn history_revisions(&self) -> Vec<HistoryRevision>;
    fn gas_revisions(&self) -> Vec<GasRevision>;
}
```

Abridged from `service/crates/core/src/venue.rs`, which also has `prepare` (chain state a block's decode needs that the block doesn't carry), `markets`, `entry_points` (attribution) and `history_from_utc`. A protocol that redeploys keeps one venue id, with one module per contract generation behind a wrapper (`generations.rs`). Because `decode` only ever runs on final blocks, in order, it may keep state between blocks (Clober's `Open`, ThogAMM's upgrade events, Capricorn's and Metric's `PoolCreated`) without any speculative copy.

### The registry

Tokens, assets, pairs, markets, sizes and references are one data file, `shared/registry.json`, compiled into the service and bundled into the dashboard. The stream and REST types are TypeScript (`shared/src/index.ts`), mirrored by the service's Rust types (`mpamm-types`); the API's REST tests and the dashboard's browser suite keep the two from drifting.

## Trades, volume, gas and markouts

A trade is decoded, priced, attributed and counted when its block is final, and stored with the cursor in the same transaction. Nothing speculative is ever shown or stored, so there is nothing to retract and no un-count path to need.

### When a block is final

1. The reader reports `BLOCK_FINALIZED` for a block id. Any other proposal at that height is dropped.
2. Each venue module decodes that block's watched logs into trades. Blocks are processed strictly in order, and a missing block (a gap) holds every later one until it is repaired.
3. Trades are priced, attributed and given their markout anchor.
4. Trades, the day's volume and trade counts, the block's exact gas, and the cursor are written in one SQLite transaction.
5. The stream publishes the trades, and volume and gas totals move.

Trade ids stay `venue-txHash-logIndex`, with the block-level log index. The fail-closed rules are unchanged: an error from a module's `sources` or `decode` holds the cursor, and a single malformed log is skipped and noted.

### Prices

- USD for a crypto-quoted leg comes only from the pricer, never from a raw reference.
- At the tip, the pricer is live. A block decoded late (after a gap, a restart or a node reset) is priced as of its own block, using the chain's last stable-quoted prints (`crates/pricing/src/prints.rs`). Closed days replayed by history repairs use the exchanges' archived prices (`crates/pricing/src/archives/closed_day.rs`).

### Time

- A trade's time is its block's `proposal_epoch_nanos`, stored in ms with a fraction. It replaces the 1-second block timestamp, which is up to a second earlier than the trade.
- Daily buckets don't move: the block timestamp is the same moment cut to the second.
- Blocks repaired over RPC have no proposal time, since block headers carry seconds only. Their trades fall back to the block timestamp and are flagged, so their markouts can be told apart.
- Migrated history keeps its second-resolution times.

### Markouts

- Markouts anchor on the trade's proposal time, at 0, 5, 10, 30 and 60 s, against the pair-terms reference.
- MON's market price is Binance's since 2026-12-29, and was Bybit's before: Binance trades about twice as much MON, its price step is a tenth of Bybit's, and its spread is tighter. Marks already stored keep Bybit's price, so a window that spans the change mixes the two for up to 30 days.
- The reference history keeps every exchange update rather than a sample, so the precise anchor buys real precision.
- Marks the history couldn't give come from the exchanges' keyless archives, which only Bybit and Binance have. Kraken-priced markets (xStocks, and the stable crosses with an AUSD leg) are marked live only. MON reads Bybit's archived order book (`archiveCex` in the registry): Binance's archive has trade prices only, which sat 3.3 bps from its own mid at the median where Bybit's mid sat 1.6, and none before it listed MON on 2026-12-02.
- Later horizons age in memory and are written as they complete.

### Exact gas

- Every transaction to a venue's gas destination, directly or through a declared relay, is costed when its block is final: cost = gas limit × price paid. Monad charges the gas limit, not the gas used.
- Price paid depends on the transaction type: `gasPrice` for legacy and access-list transactions, and min(max fee, base fee + priority fee) for EIP-1559 and later types, with the base fee from `BLOCK_START`.
- Gas is written with the block's trades and cursor, in the same transaction. Per-venue gas cursors remain only for lifetime backfill jobs.
- Days migrated from the previous service keep its sampled estimates (`estimate`; the migration's own day `mixed`). `/api/gas` names each day's estimated venues and the first day of exact gas (`exactFromUtc`), and the burn chart marks that cutover and prefixes estimated figures with ≈. Recounting a window exactly is an open question.
- When the node is down, fallback mode reads full blocks over RPC so gas stays exact.

### Attribution

Router and MEV labels (the router, and FastLane's category) come from the transaction's `to` and calldata in `TXN_HEADER_START`, which arrive with the block. No extra lookups are needed at the tip.

### History repairs

Dated, one-shot repairs ship with the venue change they describe: a `HistoryRevision` (re-decode from a day, re-sum stored trades over a window, or a newly listed market's history) or a `GasRevision` (re-cost stored gas with new rules). Each runs once per database, on the archive pool behind the availability gate, and a database migrated from the previous service adopts the repairs it already applied ([venues.md](venues.md) → *Redeploys and history*, [runbooks.md](runbooks.md) → *History repairs*).

## Data migration and history

The database began as a copy of the previous service's, migrated from its 2026-11-27 16:09 UTC snapshot and verified against it, and the service has costed every block since. From then on every trade is kept, so nothing is ever pruned again.

### What the migration kept

- Trades keep their ids, markouts and curves, flagged as second-resolution. That service pruned trades after 31 days, so older days hold daily totals only.
- Daily volume and gas are copied as they were. Gas days are marked `estimate`, and the snapshot's own day `mixed`.
- Applied repair markers are kept under `v1:`, so no repair runs twice. Venue state is not copied: the modules re-discover it.
- Every trade's id, USD, amounts and markouts, and the daily tables, are checked row for row, and the service resumed at the block after the snapshot's cursor.

Seeding, replacing and restoring a database on the host: [deploy.md](deploy.md) → *The database*.

### Retention

Every trade is kept. At about 45,000 trades a day, that is roughly 14 MB a day, or 5 GB a year, small next to the node's disks.

### Optional: re-index older trades

Trades from before the migrated 31-day window exist only as daily totals. Their logs are still on chain, so they can be re-indexed, with USD from archived exchange prices. Their markouts, though, could only be approximated from 1-second exchange archives, so they would be flagged. Whether to do this is an open question.

## Stream and REST

The service speaks the v2 stream protocol (`mpamm.v2.gzip` / `mpamm.v2.json`). Each topic's message is encoded and gzipped once and the same bytes go to every viewer. One Execution tab (state plus one quotes topic) costs 3.7 KB/s, recorded on 2026-11-29; `crates/api/tests/stream.rs` holds that recording to its byte budget. Its depth chart's topic comes on top: 1.5 to 1.8 KB/s on MON/USDC at 1.57 passes a second, as shipped (*Depth curves*). Pro on a desktop adds the spreads topic, about 0.6 KB/s for 111 quoted markets (769 bytes gzipped, sampled 2026-12-27), and in exchange reads the full board from REST (16.8 KB) every minute instead of every 15 seconds.

### Considered, not adopted: a compact protocol

Decided 2026-11-30: keep the v2 protocol. At 3.7 KB/s per Execution tab nothing smaller is needed yet, and a compact protocol would need a new stream client and an adapter in the web app. It stays an option if egress from the host calls for it. The benchmark behind it, recorded 2026-11-26: 180 s of a heavier session (two quote markets at $1,000, MON/USDC depth, trades, volume and state; 12 messages a second), re-encoded each way. The figures include about 28 bytes per message of WebSocket and TLS framing.

| Encoding | KB/s per viewer | vs v2 |
| --- | --- | --- |
| v2: JSON, gzip on messages of 512 B or more | 9.6 | — |
| MessagePack | 16.3 | +70% |
| MessagePack + gzip | 9.6 | ±0% |
| MessagePack with shared key records | 8.9 | −7% |
| Compact schema, JSON | 9.0 | −6% |
| Compact schema + gzip | 5.5 | −43% |
| **Compact schema + preset-dictionary deflate, once per topic** | **3.5** | **−64%** |
| Compact schema + deflate kept per viewer connection | 1.7 | −82% |

- Browser decoding costs under 0.15 ms of CPU per second for every option, so client cost doesn't decide anything.
- Per-viewer deflate is the smallest, but it compresses once per viewer instead of once per topic (about 0.3 ms of CPU per second and up to \~256 KB of memory per viewer), and it breaks "encode once, send the same bytes to everyone".
- The compact schema: the session id once at hello; market and size implied by the topic; per-row timestamps as offsets; quote rows as fixed-order arrays keyed by venue; depth points as `[notional, bid bps, ask bps]`; display precision (0.01 bp, 7 significant digits).
- The dictionary: the latest message of each topic type, up to 32 KB, identified by its hash, fetched once and cached by the client, rebuilt with each release; messages under 256 bytes and trades uncompressed; a JavaScript inflate library in the browser, because `DecompressionStream` can't take a dictionary.
- One message per venue saves no bytes (about 2.4 venues change per block, and compression removes the repetition), and the stream stays one shared frame per block (decided 2026-11-29).

### Topics

| Topic | Messages | When |
| --- | --- | --- |
| quotes (market, size, baseline) | Every venue's rows for one block (an opt-in baseline's only when `baseline` is set; a `default_on` one's always), with block, block id and proposal time; while subscribed, the selection is watched (*Quote engine*) | When every venue's watched job has answered, or at the deadline |
| fill | A final trade, or a resync when stored trades changed | At Finalized; once per repair |
| depth | A market's depth curves | On the first block past each `depth_min_interval_ms`, at most a second after the last while blocks come (about every other block, as shipped) |
| volume | A day's totals whenever blocks add to it (today's, or yesterday's for blocks stamped before midnight), or a resync when closed days changed | On change; once per repair |
| gas | A day's quote-update gas whenever blocks add to it, as with volume, or a resync when a gas revision re-costed closed days | At most once a second; once per revision |
| spreads | Each market's tightest propAMM at $1,000 and its spread to 0.1 bps, for Pro's market list: from the board's latest rows, so it asks for no quotes and an unwatched market's can be a few blocks old | On a quote frame, at most once a second, when a figure changed |
| state | Head, connection state; the venue registry on the first one only | At most once a second |

### Delivery rules

- Subscriptions are a full replacement set, validated against the registry, at most 128 topics. Each topic carries a sequence number, and an epoch change or a gap in trades triggers a REST resync.
- A quote topic's snapshot, sent on subscribe, is every venue's latest row for its market and size, under the newest frame's head (*Publishing*).
- If a viewer is slow, a newer quote frame replaces a queued one for the same topic, trades keep their order, and a viewer too far behind is cut and reconnects.
- A client must offer one of the subprotocols, `mpamm.v2.gzip` or `mpamm.v2.json`.
- No maintainer telemetry goes on the stream; it stays on the health endpoint. An automated test locks the per-viewer byte rate for a recorded session.

### REST

- REST runs on the host and is compressed by the service.
- The latest quotes come back per venue: the full matrix, every venue's latest row for every market and size (*Publishing*).
- Trades are read from SQLite. Volume and gas by day are read once, then kept in memory from each final block exactly as it was stored. Immutable artifacts are cacheable at any CDN.
- Leaderboards and markout curves are served from memory, for each window (1, 7 and 30 days). A background warmer rebuilds them from SQLite and encodes each build once: its JSON, gzip and brotli bodies, its ETag and its publication hash. A request never waits on a rebuild; only one before a window's first build waits for that build. Boards rebuild 5, 30 and 60 s after a change under them (the 1-, 7- and 30-day windows), and curves 30, 60 and 120 s after one. Every window rebuilds at least every 60 s (every 120 s for the 30-day curves), since its start moves on, and a history repair rebuilds them all at once. So the 7- and 30-day publications can now be that old, where they used to be at most about 5 s old. A window whose rebuilds fail keeps answering from its last build, and `/api/health` shows each window's age and raises `aggregation_stale` at three of its rolls.

Whether to add edge relays near viewers is still open. If they are added, they pass the same bytes through, because compression already happened once per topic.

## Frontend

The dashboard (`web/`, React) reads only the service's REST routes and stream, and the service serves its built files; a redesign is its own track. It follows the render rules below and has a timing overlay.

### Render rules

- **Late venues:** a venue whose rows are older than the newest quoted block is greyed. After 3 blocks it is hidden until it quotes again.
- **Comparisons:** best price, the spread chart, rankings and the CEX columns use only rows from the newest block.
- **Trades** appear when their block is final, and totals (volume, gas, trade counts) move only then. A number on screen never goes down.
- **Header:** the block number ticks with each quote frame, with a dot for its commit state. If no new frame arrives for 1 s, a banner says the feed is stalled and how long ago the last block came.
- **Quote history charts:** one point per block, keyed by block id. A point from an abandoned proposal is replaced when its height finalizes with another block.

### Instrumentation

The developer timing mode (`?timing=1`) records, for each quote, its proposal time, receive time, draw time and the next paint, and shows p50 / p90 of proposal → paint in an overlay. Nothing is collected from visitors.

## Latency budget and observability

A quote's budget from proposal to pixel is 200 ms at p50 for viewers near the host. The service reads each block from its own node's ring rather than polling hosted RPC, and quotes in process. Every hop has its own measurement, so a miss can be pinned on one hop.

| Hop | Target | Measured by |
| --- | --- | --- |
| Proposal reaches our node | — (placement sets it) | `BLOCK_START` record time minus `proposal_epoch_nanos` (the proposer's clock, so offsets need checking) |
| Block executes | — (the node sets it) | `BLOCK_START` to `BLOCK_END` record times |
| Pipeline sees the block | ≤ 1 ms after `BLOCK_END` | In-process timestamps |
| Quote a venue | ≤ 10 ms p50 (in-process `monad-evm2`), ≤ 60 ms p90 per venue | Per-venue timings on the health endpoint |
| Encode and send | ≤ 2 ms | Service timestamps |
| Host → viewer | Network distance (edge relays are open) | `?timing=1` |
| Browser receive → paint | ≤ 20 ms p90 | `?timing=1` |
| **Proposed → pixel (quote)** | **p50 ≤ 200 ms, p90 ≤ 300 ms near the host** | End to end in `?timing=1` |
| **Proposed → trade on screen** | **Finalized (\~0.55–0.6 s) + ≤ 50 ms** | Trade proposal time vs browser receive |

### What the service reports

- `/api/health` reports the ring (events, gaps, reopens, lag), the pipeline, the exchange feeds, each venue's quote times and misses over the last minute, depth passes, history repairs, fallback mode, replication and the state mirror, with the alerts active now. Each alert and what to do about it: [runbooks.md](runbooks.md) → *Health and alerts*.
- Developer notes are one line per event, each with a code (`fallback.enter`, `history.held`, `quote.evm.mismatch`, venue outages), on `/api/markets` and in the log, never on the stream.
- Nothing is collected from visitors. There are no real-user or synthetic probes for now.

### Tests that guard the budget

- The ring tests replay a recorded ring (the SDK's test snapshot, `crates/ring/tests/snapshot.rs`), so they need no node and no network.
- `crates/api/tests/stream.rs` holds a recorded Execution tab to its byte budget.

## Correctness requirements

These are the guarantees behind the rules in `AGENTS.md`. Any change must keep every one of them.

| Requirement | Why | How the service meets it |
| --- | --- | --- |
| Every counted trade is on chain, and every on-chain trade of a tracked market is counted exactly once. | The weekly audits recount the chain and expect an exact match. | Deterministic trade ids (venue, transaction hash, block-level log index) on every path, ring or RPC. |
| Nothing speculative is ever counted or shown as a trade. | A proposal that loses would leave phantom volume. | Trades are decoded only at Finalized, in block order. |
| A failure never silently undercounts. | An unread source looks exactly like a quiet market. | Any source or decode error holds the cursor; a single malformed log is skipped and noted. |
| Data and its cursor are stored together, atomically. | Restarts and crashes must resume exactly where they stopped. | One SQLite transaction per final block. |
| USD is priced as of the trade's block. | Late decodes priced at "now" were 10–25% wrong (the 2026-11-12 gap, the BTR backfill). | Live prices at the tip; prices as of the block for anything decoded late; archived exchange prices for replays. |
| Comparisons are in each pair's own terms. | A USDC price can't be compared with a raw USDT exchange price. | A pair-terms reference, captured once per quote job. |
| A quote row describes one block, and rows from different blocks are never ranked together. | Same-block comparison is what the Execution tab is for. | Every row carries its block and block id; late rows are excluded from comparisons. |
| Only registered markets are emitted. | An unregistered market has no reference and no meaning on the dashboard. | A registry check in decode and quote. |
| Venue knowledge lives only in venue modules. | Adding or fixing a venue touches one module. | The watch set, decode and quote all come from the venue module; the reader and core name no venue. |
| Discovery only ever adds. | A failed read must not remove a market that exists. | Merged discovery and a merged watch set. |
| A transaction's gas cost is its gas limit × the price it paid. | Monad charges the gas limit. | Exact per-transaction costing, priced by transaction type. |
| History repairs are explicit, dated and applied once. | A decode fix must correct the past without a manual step. | Revisions kept as data, applied once per database; a migrated database's markers are adopted. |
| Bytes per viewer have a budget, and maintainer telemetry never reaches viewers. | The stream is the largest running cost. | The byte budget is locked by a test; telemetry stays on the health endpoint. |
| Reads of old data go only to nodes that can serve them, and a partial answer never moves a cursor. | The 2026-11-12 outage held the trades tail for 4 days on the wrong pool. | Deep reads use the archive pool behind an availability gate; the local node covers the tip and recent gaps. |

## Failure modes and fallbacks

Every failure falls back to a slower path or pauses, never to wrong numbers, with one exception: a parity mismatch in the optional shadow check raises an alert but leaves the venue quoting in process. Quotes never fall back to RPC, so they pause while the ring is down; trades keep counting in fallback mode, at the hosted node's finality.

| Failure | Detected by | What viewers see | Recovery |
| --- | --- | --- | --- |
| Node stops or falls behind | The reader goes quiet, or our head trails the hosted head by more than 10 blocks for 30 s | Quotes and depth curves pause (the stall banner) until the ring returns; trades keep counting at the hosted node's finality | Fallback mode: trades and gas from the hosted pool's finalized range reads, wrapper rates from the hosted node, and the state mirror dropped. Quotes resume with the ring's first fresh blocks once a final block seeds the mirror again. After a node reset, the skipped range is backfilled from the archive pool. |
| Ring gap (reader too slow) | Sequence gap or expired payload | Trades for those blocks arrive late; venues miss quotes for a block or two | The service fetches missing blocks from local RPC before committing them. `mirror.invalidate()` drops the mirror's state at once, and the next final block the ring delivers whole seeds it again. |
| `StateMirror` / EVM parity mismatch | `mpamm-tools evm-parity`, or the optional shadow check (`evm_shadow_sample`, off by default; `quote.evm.mismatch`) | The venue keeps quoting in process, possibly wrong | Kept on `/api/health` (`evm.mismatches`, the `evm_mismatch` alert), with a warning note for the venue's first. Nothing moves the venue to RPC: the cause is fixed in the mirror or the engine. |
| Service crashes | systemd | Stall banner for a few seconds | Restart; resume from the last committed final block, rewinding in the ring or reading RPC. |
| Schema hash mismatch after a node upgrade | The reader refuses the ring | Same as "node stops" | Fallback mode until the matching service build ships. Node and service always upgrade together. |
| Proposal abandoned | Another block id finalizes at its height | Its quote points are replaced | None needed: its trades were never shown. |
| A venue is slow or failing | Per-venue deadline (150 ms); venue-outage notes | That venue's row is greyed for up to 3 blocks, then hidden; others unaffected | It resumes on its own; an outage shows on the health endpoint (`venue_outage`). |
| Exchange feed down | Reference starvation note | The affected pairs are hidden | They return with the feed (`reference.recovered`). |
| Hosted RPC providers down | Pool health | Nothing at the tip | History backfill and repairs beyond the node's history pause until they return. |
| Disk or SQLite error | Write fails | Totals stop moving; live quotes continue | The cursor holds (atomic commits); commits resume after repair. |
| Host lost | Uptime check | The dashboard is down | Restore the database on a new host from its copy in object storage, deploy, and point DNS at it; the service catches up from its cursor ([runbooks.md](runbooks.md) → *Host loss*). |

## Open questions and risks

Five decisions remain open; none blocks the service as it runs. The biggest risk is that one host serves everything.

### Decisions still open

- [ ] **A second host:** one host is a single point of failure (see Risks). Add a second, and when?
- [ ] **Edge relays:** add relays near viewers at all, and if so, Cloudflare (moving DNS from Namecheap) or a few small VMs?
- [ ] **Gas before cutover:** keep the sampled estimates for past days, or recount a window (for example the last 30 days) exactly from archive RPC?
- [ ] **Older trades:** re-index trades from before the migrated 31-day window from chain, with approximate, flagged markouts?
- [ ] **Quote history:** store a per-block quote series in SQLite, so charts and replays reach beyond the in-memory minutes?

### Risks

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Money-math regressions | Every venue's decode and quote math lives in its module | Fixture tests from real logs, `verify-venue`, gas recounts from receipts (`gas-check`, `gas-day`), and one trade hand-verified per change ([venues.md](venues.md)) |
| Venue authors need Rust | Outside contributors (such as Hanji's engineer) write venue modules | [venues.md](venues.md), fixture tests and the `verify-venue` command |
| Running a node is new work | Frequent releases (v0.16.0 to v0.16.7), resets, disk wear, on-call | Fallback mode and [runbooks.md](runbooks.md) |
| One host is a single point of failure | Losing it takes the dashboard down until a new host is restored | The database's copy in object storage; a second host later |
| Schema coupling | Every node upgrade needs a matching service build | Pin versions; upgrade together in fallback mode |
| Ring recovery relies on RPC | The docs say other recovery methods are "still in development" | Gap repair from local RPC, then the hosted archive |
| CPU contention | The node must keep pace; the service shares the host | The reader on a core of its own; separate core sets per cgroup |

## Sources

Monad docs, read 2026-11-24 to 2026-11-26:

- [Execution Events](https://docs.monad.xyz/execution-events/index.md), [overview](https://docs.monad.xyz/execution-events/overview.md), [event rings in detail](https://docs.monad.xyz/execution-events/event-ring.md), [advanced topics](https://docs.monad.xyz/execution-events/advanced.md) (publication timing, ordering, sequence numbers), [snapshot data](https://docs.monad.xyz/execution-events/getting-started/snapshot.md)
- [Consensus events](https://docs.monad.xyz/execution-events/consensus-events.md) and the [Rust API](https://docs.monad.xyz/execution-events/rust-api.md)
- [`exec_event_ctypes.h`](https://github.com/category-labs/monad/blob/v0.17.1/category/execution/ethereum/event/exec_event_ctypes.h), [`eth_ctypes.h`](https://github.com/category-labs/monad/blob/v0.17.1/category/execution/ethereum/core/eth_ctypes.h) and [`record_txn_events.cpp`](https://github.com/category-labs/monad/blob/v0.17.1/category/execution/ethereum/event/record_txn_events.cpp): event types, payload layouts and committed-diff semantics
- [`category-labs/monad-alloy-evm2`](https://github.com/category-labs/monad-alloy-evm2) and [`alloy-rs/evm2`](https://github.com/alloy-rs/evm2): `monad-evm2` in-process Monad EVM (`MonadEight`–`MonadNext`, MIP-8 storage pages, MIP-3 linear memory)
- [Speculative real-time data](https://docs.monad.xyz/monad-arch/realtime-data/spec-realtime.md) and [real-time data sources](https://docs.monad.xyz/monad-arch/realtime-data/data-sources.md)
- [Block states](https://docs.monad.xyz/monad-arch/consensus/block-states.md), [MonadBFT](https://docs.monad.xyz/monad-arch/consensus/monad-bft.md), [asynchronous execution](https://docs.monad.xyz/monad-arch/consensus/asynchronous-execution.md)
- [JSON-RPC overview](https://docs.monad.xyz/reference/json-rpc/overview.md): block tags, `eth_call` pools and gas caps, `monadNewHeads` / `monadLogs`
- [Best practices](https://docs.monad.xyz/developer-essentials/best-practices.md), [differences from Ethereum](https://docs.monad.xyz/developer-essentials/differences.md), [historical data](https://docs.monad.xyz/developer-essentials/historical-data.md), [network information](https://docs.monad.xyz/developer-essentials/network-information/index.md)
- [Hardware requirements](https://docs.monad.xyz/node-ops/hardware-requirements.md), [full-node installation](https://docs.monad.xyz/node-ops/full-node-installation.md), [how full nodes receive blocks](https://docs.monad.xyz/node-ops/full-node-block-delivery.md), [Execution Events and WebSocket setup](https://docs.monad.xyz/node-ops/events-and-websockets.md), [recovering a node](https://docs.monad.xyz/node-ops/node-recovery/index.md)
- [Release notes](https://docs.monad.xyz/developer-essentials/changelog/releases.md): MIP-12 (400 → 300 ms blocks), subscriptions moved to Proposed in v0.14.0

Measurements: quote-call gas via `eth_estimateGas` on the public RPC; stream encodings on 180 s of live traffic recorded 2026-11-26.
