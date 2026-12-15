# Venue modules

How to add or change a venue in the service (`service/`). Most rules carry over from the
TypeScript adapters it replaced ([legacy/adapters.md](legacy/adapters.md)), which stay in
`server/` while that service is the standby. The design is in
[architecture.md](architecture.md); how the ports were proven, in
[history/rebuild-plan.md](history/rebuild-plan.md).

## The shape

One file (or directory) under `service/crates/venues/src/`, implementing
`mpamm_core::Venue`, plus one line in `all()` in `service/crates/venues/src/lib.rs`
(today's registry order). The core never names a venue.

| Method | What it does | Rules |
| --- | --- | --- |
| `id`, `meta` | The venue id its trades carry, and its registry entry (name, colours, kind, role, `since_utc`) | A protocol that redeploys keeps its id (renaming deletes its history on boot) |
| `discover` | Reads the chain (`ChainCx`: the local node, the registry) | Runs at boot (retried until it succeeds) and every 10 min, and at once when a block holds on `NotReady` (5 s debounce). It MERGES into the venue's state, never replaces it |
| `watch` | What the reader copies out of each block: log addresses with topic filters, and addresses whose calldata is kept | Must cover every log `decode` and the gas rules read. `NotReady` while discovery hasn't resolved it |
| `decode` | One final block → trades (`DecodeCx`: registry, a pricer as of the block's time, the venue's durable state) | Pure: no chain reads. Emit only registered pairs (`registry.pair_of`). Ids `venue-txHash-logIndex` with the block-level log index. Skip one malformed log; return `Err` only when the block as a whole can't be decoded |
| `quote` | One proposed block → quote rows (`QuoteCx`: `exec` [`CallExecutor`], registry, a frozen reference, the block) | Every read goes through `cx.exec` at `cx.block`: `chain::quote_many()` for calls of one kind, or `chain::spec()` → `cx.exec.call_batch()` → `CallOutcome::into_result()` → `chain::returns()` for a mixed batch (raw storage words: `cx.exec.storage_batch()`), each call with the explicit `CALL_GAS` (8M). `QuoteCx` has no node client (`call()` / `call_many()` on `Rpc` are discovery's). Live, the reads run in process (`monad-evm2` over `StateMirror`, M17) and never over RPC; `RpcExecutor` runs them for the CLI tools. Every leg failing is `Err` (`quote_health::check_outage`) |
| `markets` | Markets it quotes | Merge-only like discovery |
| `entry_points` | Contracts takers enter through (attribution) | `router: None` = the venue itself |
| `gas_sources` | Which transactions are its quote updates | See *Gas* |
| `history_revisions`, `gas_revisions`, `history_from_utc` | Dated history and gas repairs shipped with a decode or gas-rule change, and the first day of history | See *Redeploys and history* |

## Errors are load-bearing

- `VenueError::NotReady`: the venue can't say yet (a pool it hasn't discovered, a
  Take no seen event or discovery answer settles). The block HOLDS (nothing of it is
  written), rediscovery runs, and the block is read again.
- `NotReady` from `cx.exec` in `quote()` means the state mirror can't answer that batch
  yet (warming, or it lost events): the venue misses the block and nothing holds.
  Propagate it before anything cools a leg or trips an outage latch; no call failed.
- `VenueError::Decode`: the block as a whole failed; it holds and is retried.
- Never swallow an error that would silently undercount trades; never fail a block
  for one malformed log.

## State

- Small durable facts (a pool a factory announced, an oracle that rotated in) go in
  `cx.state` (`VenueState::set`). They are committed with the block, so the cursor
  never passes state that wasn't stored, and a restart reloads them.
- A source learned while decoding (a pool created in this very block) is admitted
  before the block's swaps; the pipeline sees the watch set grow and reads the block
  (and the next few) again with it.
- In-process quoting (`monad-evm2` over `StateMirror`, M17) discovers storage slots
  automatically via a tracing host DB; venues do not hand-maintain storage layouts. If a
  venue's quoter inspects `block.timestamp` or `block.number` (e.g. staleness checks or
  age spreads), mark it `time_sensitive` so the dirty-slot cache only skips re-execution
  when the block timestamp is unchanged. High-traffic shared contracts (ERC-20 tokens,
  Uniswap v4 `PoolManager`) use `StateFilter::Slots` rather than `AllSlots`.

## Prices

- Stable-quoted markets: USD is the quote amount. That includes the stable/stable
  crosses (USDC/AUSD): their legs are token keys, not assets, so map a pair to its
  tokens with `util::token_keys_for_pair` rather than through `registry.asset_of`.
- A crypto-quoted leg: `cx.pricer.usd_for_token`, never a reference directly. The
  pricer is as of the block's proposal time (from the exchange history), so a block
  decoded late is priced at its own time.
- The bps anchor for quotes is the pair's own reference: `pricer.pair_mid(market)`.

## Gas

With the ring every transaction is seen, so the cost of each is exact (gas limit ×
price paid; Monad charges the limit, reverts included). `GasSources` only says which
transactions count; one counts once even when several rules match:

- `destinations`: sent straight to one of these.
- `calls`: sent straight to this contract with calldata opening with this 4-byte
  selector, for a contract that also takes other transactions (BTR's pool proxy: its
  keeper's `publishMarks`, never its swaps). The watch set must copy the contract's
  calldata (`txn_input`).
- `relays`: through a shared forwarder (`to`, the 4-byte selector, and the calldata
  word that names one of the relay's `targets`).
- `logs`: emitted a log from this address with this topic0 (the watch set must copy it).

A venue whose gas source isn't resolved returns `NotReady`: the block holds rather
than undercount. The rules are read after the block's decode, so a source loaded in
decode counts in that block.

Decode must never read a gas-event log (`logs` above): history repairs skip blocks that
hold only those, which is what keeps a replay of a busy keeper venue fast.

## Redeploys and history

- A redeploy keeps the venue id: write a generation for the new contracts and
  compose them (`generations.rs`; Metric is the reference). The retired generation
  is decode-only up to its last block.
- A change to what a venue decodes ships its own repair: a `HistoryRevision` with
  `id`, `from` and its `source`: `Replay` (re-decode from `from`), `Fills { until }`
  (re-sum stored trades over a window; nothing re-priced) or `Markets(&[..])` (a newly
  listed market's history only). The service applies it once per database
  (`mpamm-history`): the venue's days from `from` up to the last block the previous
  build committed are decoded again from the archive pool, on an instance of the
  module of its own, a day per transaction. `history_from_utc` is where a new venue's
  lifetime replay starts.
- The definition text is the applied marker, exactly as today's TypeScript writes it: add
  the revision on both sides until the switch-over and run `npm -w server run
  history:specs` (the parity test `crates/history/tests/ts_specs.rs` fails otherwise).
  Rehearse it with `mpamm-tools repair --db <copy>` before it ships.
- A change to `gas_sources` ships a `GasRevision` (`id`, `from`; `None` = from
  `history_from_utc`): history repairs never touch gas. The service re-costs the venue's
  days from `from` with this build's rules, a whole UTC day at a time from the archive
  pool, through the last day the previous build committed blocks of, and replaces each
  row as exact. That last day waits until it's committed through, since the pipeline
  adds each block's gas to its day as it commits. Rules on `to` read every block of a day;
  log rules read only the blocks holding their logs. Until the switch-over, add it on both
  sides: today's marker (`gas_rev_<venue>_<id>`) is adopted by id. Rehearse with
  `mpamm-tools repair --db <copy> --gas <venue>:<day>`; re-costing a day that's already
  exact must change nothing.

## Verifying (required before a venue is done)

- Fixture tests in `service/crates/venues/tests/<venue>.rs`: today's TS fixtures with
  the same expected numbers, real recorded logs, no network. Stub chain reads for
  discovery and quotes (`tests/rpc_stub/` answers exact recorded arguments).
- Decode parity on the live chain: `mpamm-tools decode-range --venue <id> --from A
  --to B` against `server/scripts/decode-range.ts` over the same blocks, diffed by
  `service/tools/compare-fills.py`. Run both at the same time (crypto-quoted USD is
  priced when each tool runs). `--skip-gas-only` keeps busy keeper venues fast.
- Quote parity at one block: `mpamm-tools capture-prices`, then `mpamm-tools quote-at`
  against `server/scripts/quote-at.ts` with the same prices file, diffed by
  `service/tools/compare-quotes.py`.
- Gas: `mpamm-tools gas-check --venue <id> --from A --to B` recounts the range from
  receipts, independently of the rules, and must match to the wei.
- `mpamm-tools verify-venue --venue <id>` runs the live checklist (registry entry,
  discovery, quotes, watch set, a recent window decoded, gas rules) and prints a
  paste-ready fixture; hand-verify that trade's `usd`, `baseAmount` and `execPx` from
  its raw log.
- `cargo test --workspace`, and fmt and clippy through `service/scripts/cargo-linux.sh`
  (`fmt --all`, `clippy --workspace --all-targets -- -D warnings`).
- While the TypeScript service still serves production, `mpamm-tools parity` on the node
  host (the parity loop, docs/runbooks.md → *Parity while both run*) must stay identical
  for the venue against it.
