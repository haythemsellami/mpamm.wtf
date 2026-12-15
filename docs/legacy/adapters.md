# Writing a venue adapter

> **Legacy.** This describes the TypeScript service (`server/`), which serves `mpamm.wtf` until the switch-over and then stays the Railway standby until it is retired. The current design is [architecture.md](../architecture.md); venues are in [venues.md](../venues.md).

The dashboard is **venue-agnostic**. Every venue — an on-chain AMM, a CLOB, a market-making vault — is a self-contained *adapter*. The indexer, database, API and frontend never mention a venue by name: they read everything (display name, color, per-day volume, fills, quotes, quote-update gas) from your adapter. **Adding a venue is one new file + one line in `registry.ts`. No core edits.**

Your data can be **fully on-chain**, from a **subgraph**, or a mix — the contract is only about the *shapes you return*, not where you get them.

The shipped adapters are the reference implementations (`server/src/venues/`):

- **`poe.ts`** / **`metric.ts`** — fully on-chain AMMs: discover pools via a factory/immutables read, quote via a view call, decode `Swap` logs. History seeded by the core's lifetime on-chain backfill (`backfillFromUtc`). `metric.ts` is also the reference for a protocol that **redeployed**: two contract generations behind one venue (see *Retiring contracts*).
- **`clober.ts`** — mixed-source: subgraph for vault-book *discovery* only (what to quote); quotes/fills/history all on-chain, and which books a fill counts on, and since when, is a chain read, so a subgraph outage never holds the tail. Shows router attribution, mid-run book discovery, and multi-book markets.
- **`hanji.ts`** — fully on-chain LOB: a static market table *verified against each CLOB's on-chain config at discovery* (token layout, scaling factors, fees — nothing assumed), quotes via a helper view, fills = `OrderPlaced` events with an aggressive portion (realized VWAP, never the event's limit-price field).
- **`uniswap.ts`** — a `role: 'baseline'` adapter: QUOTE-ONLY (`logSources → []`). Baselines are standard-DEX comparison bands on the Execution page — never in volume/markouts/leaderboard, default-off, never ★.

## Quick start

1. `cp server/src/venues/_template.ts server/src/venues/myvenue.ts` and fill in the TODOs.
2. Register it in `registry.ts` (the editable list is `ALL_ADAPTERS`; the exported `ADAPTERS` is the `VENUES`-filtered view of it):
   ```ts
   import { createMyVenueAdapter } from './myvenue.js';
   const ALL_ADAPTERS: VenueAdapter[] = [ /* …existing… */, createMyVenueAdapter() ];
   ```
3. `npm -w server run typecheck`, then run it against the chain (see **Developing locally** below).

## The interface (`adapter.ts`)

```ts
interface VenueAdapter {
  venues(): VenueMeta[];                              // your display venue(s)
  discover(ctx): Promise<void>;                       // find markets/pools; hold your own state
  backfill?(ctx, sinceUtc): Promise<AdapterBackfill>; // OPTIONAL closed-day seed (subgraph/REST)
  backfillFromUtc?: string;                           // venue deploy day → core replays your logs for lifetime volume
  historyRevisions?: HistoryRevision[];               // one-shot history repairs shipped with a decode change (see below)
  quote?(ctx, sizesUsd, blockNumber): Promise<QuoteRow[]>; // OPTIONAL live bid/ask (Execution tab)
  logSources(): LogSource[];                          // contracts/events the core getLogs's for you
  gasSources?(): GasSource[];                         // OPTIONAL: where your own quote-update txs live (QUOTE_UPDATE_BURN)
  gasRevisions?: GasRevision[];                       // one-shot gas-series rebuilds for burn accrued wrong (see below)
  decode(ctx, logs, tsOf, failed): Fill[] | Promise<Fill[]>; // your logs → normalized fills
}
```

Everything you need is on `ctx` (`AdapterContext`) — **use it instead of importing globals**: `ctx.client` (viem), `ctx.getLogs` (range-chunked), `ctx.pricer` (`usdPerToken`/`tokenForUsd` for USD sizing; **`pairMid(market)`** = the pair's CEX reference mid in the pair's own terms — use it as the bps anchor when quoting), `ctx.config`, `ctx.note`, and `ctx.state` (optional durable key/value, namespaced to your venue — see *Event-discovered contracts* below).

**Only quote/emit REGISTERED pairs** (`@shared` `PAIRS`; check a combo with `pairFor(baseKey, stableSym)`). An unregistered market has no reference rows and no markout routing — the core drops it. Adding a pair/asset is a `@shared` registry entry (see **Scope & limits**).

## What to return

- **`VenueMeta`** — `{ id, name, color: { light, dark }, kind: 'amm'|'clob'|'vault', role: 'venue', sinceUtc }`. `id` is the stable key used as `Fill.venueId`/`QuoteRow.venueId` — lowercase kebab-case, unique across all adapters (validated at boot, fail-loud). `sinceUtc` = the venue's on-chain deploy / first-activity day: per-day UI views omit your venue before that date, and it anchors the gas-burn history.
- **Colors**: `color` is the single source of truth for your venue's lines/bars/swatches, per theme. Requirements: clearly distinct from every existing venue color **in both themes**, legible on both surfaces (light `#FCFBF8`, dark `#0A0C10`, ≥3:1 contrast), and distinguishable under color-vision deficiency simulation against its co-plotted neighbors (the venue palette + Binance gold). Expect reviewers to check this — propose a color and we'll validate.
- **`Fill`** — `{ id, venueId, market, side, category, usd, baseAmount, execPx, txHash, to, pool, blockNumber, ts, markoutsBps: [null×5] }`. Give `id` a **deterministic** value (`` `${venue}-${txHash}-${logIndex}` ``) so re-tails/gap-fills/restarts dedupe instead of double-counting. Leave `markoutsBps` null — the core ages them vs the reference. Set `pxApprox: true` if `execPx` isn't a real realized price (excluded from markout stats rather than fabricating ~0 edge).
- **`QuoteRow`** — bid/ask in **bps vs `ctx.pricer.pairMid(market)`**; px is quote-per-base. Set `oneSided: true` when only one side is executable at that size, `filledFull: false` when the book/pool exhausts before the full notional.
- **`gasSources()`** — declare WHERE your own keeper pays gas to keep quotes fresh; the tracker (`server/src/gas.ts`) owns cursors, venue-lifetime history and forward accrual. **Destination-keyed** (the contract that *receives* the update), so keeper/sender rotation never breaks tracking. Modes: `'logs'` when updates emit an event (`events` ABI or a raw `topic0` for an unverified contract — counts exact, cost receipt-sampled) and `'blocks'` when they don't (sampled block receipts — counts and cost estimated; only sound for a near-constant keeper cadence). If some updates reach your contract THROUGH a shared forwarder (e.g. an MEV auction handler — tx.to is the handler, not you), declare it as a blocks-mode `relays` entry (`{ address, selector, targetWord }`): the tracker matches those txs on calldata (the head word naming your contract), never on tx.to, since other searchers share the relay. A blocks-mode destination that also takes non-update txs (a proxy's swaps and admin calls) takes a `selector` (the update function's 4-byte selector): only direct txs whose calldata opens with it count, and the source's own addresses share that filter, so keep it in a source of its own. Scope it to the contracts that can actually be targeted — adding a relay rebuilds history from its targets' creation day (see Hanji's FastLane route). The MON figure is rendered with ≈ in both modes — it is a sample either way. Throw while discovery hasn't resolved the destination. Find the destination by TRACING a quote (`debug_traceCall` with `callTracer`) to the contract its price is read from: it can sit one hop behind an engine/registry that itself receives no txs (Capricorn's push feed was missed that way). **Omit the hook entirely if your venue doesn't self-fund updates** (external oracle, taker-paid JIT) — absence is the honest value.

## How the core uses you

- **Boot:** `discover()` once; `backfill()` (if present) seeds closed days; the background lifetime replay covers `backfillFromUtc → now` for volume + swap counts, then re-reads the deploy day's hours before your deploy; the markout onboarding scans your last ~30 days of fills and marks them against archived CEX prices — you implement nothing for either.
- **Each block:** the core passes one explicit `blockNumber` to every `quote()` and publishes the matrix under that same block. Every adapter chain read in `quote()` must pass that block to viem (`multicall` / `readContract` / storage reads); an implicit `latest` read mixes adjacent states into one frame. Separately, the fill tail fetches every `logSources()` entry over the new finalized range and calls `decode()`; fills are deduped, bucketed into daily volume, and joined to the reference mid for markouts.
- **Frontend:** `venues()` is served in `state.venues`; the UI renders your venue with zero client-side knowledge of it.

## Correctness rules (the ones that bite)

- **Log-source `kind` (failure handling):** `'fills'` (default) and `'state'` (decoding state, e.g. pool/book `Open`s) both **hold the block cursor** on a fetch failure — the tail cycle skips atomically and retries. `'attribution'` (labels only, e.g. router tags) is tolerated — the cursor advances and the fill carries degraded attribution. Don't mislabel state as attribution.
- **Discovery readiness:** if `discover()` must enumerate your fill/state contracts, `logSources()` must **throw** while that state is unavailable. Returning `[]` means "genuinely nothing to tail", never "discovery failed".
- **Decode is cursor-critical:** if `decode()` throws, the core holds the cursor and retries the whole range — use that for genuinely unsafe states. For one malformed log, catch locally and skip it so the indexer doesn't wedge.
- **Never hold the tail on a service outside the chain:** the live fills tail is ONE cursor for every venue, so a `decode()` that throws until a subgraph or REST API answers freezes fills and volume for all of them for as long as that service is down. Resolve the state decoding needs from the chain (a view call, pinned at a block at or after the logs it decides), and keep off-chain sources for what can degrade quietly: what you quote, labels. Clober held every venue on 2026-10-31 this way (its subgraph down, a Take on a book it does not track); it now asks `LiquidityVault.bookPair`.
- **"Is the venue's" is not "always was":** if a contract or book can join the venue after it already existed, count its logs only from when it joined, never over its whole life. Clober's `LiquidityVault.open()` adopts already-open books, and both of its pairs were adopted. A book-level "is a vault book" flag (the subgraph's `pool`, `bookPair` read now) counted 14 of their earlier Takes ($1.64, 2025-11-06..24) as vault flow. Pin each join to its log (`CLOBER_VAULT_ADOPTIONS`), or bound it with a state read at the block before the log you are deciding.
- **Attribution is the core's job — emit `UNKNOWN`, never guess:** set `category: 'UNKNOWN'` unless you have log-level evidence (Clober's router-gateway events). The core attributor (`server/src/attribution.ts`) looks at what the tx entered through (`tx.to`) and upgrades UNKNOWN fills to `DIRECT` (tx.to is the venue itself), `Router - <venue>` (your own periphery), `Router - <brand>` (the verified aggregator registry — extend it there) or `MEV - <brand>` (auction/bundle infrastructure, e.g. FastLane). Declare your venue's taker entry contracts via the optional `entryPoints()` hook: addresses with no `router` name are the venue itself (DIRECT); with a name they're your periphery. Private/unidentified intermediaries stay UNKNOWN — that's the honest label.
- **Merge-safe discovery:** `discover()` re-runs periodically; make it **merge** into your cache, never replace, so a transient failure can't shrink the tailed set.
- **Event-discovered contracts must be persisted:** the fills tail reads each log once and never re-reads anything behind its cursor, so a contract you learn about from an event (a factory's `PoolCreated`) and keep only in memory is **lost on the next restart**. Write it to `ctx.state` and `await` the write *before* `decode()` returns (a throw holds the cursor), and reload it in `discover()`. Metric lost a funded pool this way on 2026-08-23 (~$916k of swaps uncounted). `ctx.state` is absent outside the live indexer — treat it as optional.
- **A contract discovered mid-range means the range must be re-read:** the core snapshots `logSources()` *before* it fetches a range, so that range's queries cannot contain an address admitted after the snapshot — one the range itself announces, one a concurrent rediscovery admitted, or an older candidate that only now resolved. If it traded within the range, those logs were never fetched; admitting it in `decode()` only fixes the next range. Throw so the cursor holds; the retry re-snapshots `logSources()` with the address included. Metric names each swap-source snapshot (`swap@<n>`) and re-reads whenever an admitted pool is missing from the bundle's snapshot. (A factory that can *enumerate* its pools — Metric v1's `idxToPool` — needs no persisted list: the pool is re-found at every boot.)
- **Retiring contracts (a protocol that redeploys):** keep the **same venue id** — history is keyed by it, and a renamed id is a new venue whose old rows the boot reconcile **deletes** (`reconcileVenues`). Split the code by contract generation instead: one module per deployment, composed behind one `VenueMeta` with `composeGenerations` (`server/src/venues/generations.ts`, the reference is `metric.ts`). The retired generation stays **decode-only** — a lifetime replay (`BACKFILL_RESET=<venue>`, a fresh DB) must still decode its history — and costs **no live RPC**: no discovery or quoting, and its log source declares `untilBlock` = its last on-chain activity, so the tail, the volume backfill and the markout onboarding never fetch it past that block (`sourceSpan` in `adapter.ts`). Give the new generation's sources `fromBlock` = its factory's creation block so the lifetime replay skips them before it. A span is a **promise, not a filter**: logs outside it are never fetched, so set one only where you have proven the contract inert (Metric v0: a topic-only scan found no v0 Swap after the declared block). Keep a retired *gas* destination listed: removing one reads as a changed set and rebuilds the venue's whole gas series, while an inert `'blocks'`-mode destination costs nothing. Recover the new generation's history behind the tail's cursor in the SAME PR: add a `historyRevisions` entry from the new generation's first day (`{ id: 'v1', from: '<first-day>' }`). The deploy applies it once — closed days replayed, today re-read from midnight — with no host setting; `BACKFILL_RESET` stays as the operator override.
- **Multiple venues from one adapter** are fine (return several `VenueMeta`, tag each fill/quote with the right id) — the core validates that every emitted `venueId` was declared.
- **Fixing a decode that already shipped** (units, a missed event): history decoded by the old build stays wrong until replayed. Declare a `historyRevisions` entry `{ id, from }` with `from` = the first wrong day (omit for the lifetime); the first boot of the new build replays closed days from there and re-reads today. If the fills were right and only their UTC day was wrong, declare `{ id, source: 'fills', from, until }` instead. That re-derives just `[from, until)` from the retained fills, without a replay that would re-value later cross-pair days from archived prices and drop their markout curves ([deploy.md](deploy.md) → *Re-deriving history*). Ids are one-shot markers per database: never edit an applied one, add another.
- **Listing a market the venue was already trading** (it was missing from your adapter, not mis-decoded): a replay would rewrite every day, and drop every closed-day markout curve, to add it. Declare `{ id, source: 'markets', from, markets: ['<symbol>'] }` instead, with `from` = the market's first on-chain day. It adds only that market's fills from the blocks older builds decoded (up to where this build's tail began) and leaves every other row as stored ([deploy.md](deploy.md) → *When a venue lists a market it had been missing*).
- **Fixing a gas series that already accrued wrong** under an unchanged destination set (a scan that skipped chunks it could not price, a cost bug): a destination-set change rebuilds itself, but nothing else does. Declare a `gasRevisions` entry `{ id, from }` (`from` omitted = the venue lifetime); the first boot of the new build wipes the series from there with its cursor and re-scans it. Same one-shot id rule as `historyRevisions`, which never touches gas.
- **`backfill().fills`** are persisted and tape-visible; their **volume** must come from `backfill().days` (fills are not re-aggregated). Historical fills with null markouts stay excluded from markout stats — never fabricated from a much-later mid.

## Developing locally

```bash
npm install
# fastest adapter iteration loop: ONLY your venue, no heavy history jobs, scratch DB
VENUES=myvenue BACKFILL=off MARKOUT_BACKFILL=off GAS_METRIC=off \
DB_PATH=./data/scratch.db npm run dev
```

- `VENUES=<id,id>` filters the adapter registry — run just your venue against the chain (references stay on; the Execution comparison works).
- Every server script auto-loads a repo-root **`.env`** (`--env-file-if-exists=../.env`, already gitignored) — copy `.env.example` and put `RPC_HTTP_URL` there instead of exporting it per command.
- The default public RPC works for quotes + live fill tailing but caps `getLogs` ranges — set `RPC_HTTP_URL` to a higher-limit/archive node to exercise the lifetime backfill (`BACKFILL=on`, the default). Monad's docs list providers: https://docs.monad.xyz/tooling-and-infra/rpc-providers.
- `DATA_SOURCE=sim npm run dev` runs the offline simulator — your venue appears automatically (the sim is registry-driven). Good for UI wiring; **useless for decode correctness** — verify against the real chain.
- Watch `state.notes` on `/api/markets` (the same lines go to the service log): adapter errors, discovery failures and degradations surface there. Raise your own with `ctx.note(code, msg)`, picking the code that matches the event (`venue.discovery`, `venue.market.unlisted`, `venue.quote.unavailable`, `venue.upgraded`, `venue.quarantined`, ...). The code decides the note's level and is what a consumer filters on, so it belongs at the call site rather than in the wording. An adapter can only append, never retract, so a degradation that heals must be **announced** (`venue.quote.recovered` after `venue.quote.unavailable`) — otherwise the warning stands until the window rolls it off.

**A venue that goes dark must say why.** Returning `[]` from `quote()` is how a venue leaves the grid, and on its own it is indistinguishable from an adapter you have broken — a renamed function, a drifted ABI after a proxy upgrade. The core notices the silence on its own (`checkQuoteOutage` in [`live.ts`](../../server/src/datasource/live.ts): no rows for 20 consecutive cycles ⇒ `venue.quote.unavailable`), so you cannot leave a venue unexplained by forgetting. What the core cannot know is the **reason** — `allowFailure` multicalls swallow the per-leg revert that carries it. Dig it out with [`quote-health.ts`](../../server/src/venues/quote-health.ts):

```ts
const reportOutage = createQuoteOutageReporter(MY_VENUE.name);   // in the factory closure
…
const res = await ctx.client.multicall({ contracts: calls, allowFailure: true });
if (reportOutage(ctx, res)) return [];                            // notes: all N legs failed with "maker: paused"
```

The core stands down once your note is on the record, so the venue is explained exactly once. Recovery is **announced**, never retracted — an adapter can only append, so a heal that said nothing would leave the warning standing until the served window rolled it off.

If your venue can go dark **without** a revert — a book that answers every leg but is too thin or too far from mid to fill any size — no leg failed, so the reporter stays quiet. Hand the adapter's own verdict to `createQuoteOutageLatch` instead (Clober does: `cloberOutage` in [`clober.ts`](../../server/src/venues/clober.ts)). If you latch a transition yourself, raise it with `ctx.note(code, msg, { repeatable: true })`: `ctx.note` otherwise drops a verbatim repeat of any note still in the window, which swallows the same outage coming back after a recovery, and the core then lists the venue as MISSING.

## Verifying your adapter (what review checks)

Run the live checklist — it exercises discovery, quoting, log decoding and unit math against the real chain and prints a report:

```bash
npm -w server run verify-adapter -- myvenue
```

Then hand-verify, once, on real data:

1. **Units**: pick a live fill, recompute `usd` / `baseAmount` / `execPx` by hand from the raw log (decimals and scaling are where every adapter bug lives — 8-decimal WBTC, share units, tick math).
2. **Cross-check vs the explorer**: the same tx on monadscan should show the same amounts.
3. **Quotes vs reality**: your bid/ask bps should bracket the pair's CEX mid sanely (a venue quoting ±2000bps off mid is a decode/scaling bug, not alpha).
4. **Fees**: read them from the chain (a config/view), don't hardcode a docs number.
5. **Fixtures**: record 2–3 real logs and add a decode test (see below) so the math is locked forever.

## Tests (required for new adapters)

Fixture-based decode tests run in CI (`npm -w server run test`, vitest). Record real logs from the chain (the verify script prints ready-to-paste fixtures) and assert the decoded `Fill` fields — `usd`, `baseAmount`, `execPx`, `side`, deterministic `id`. See `server/src/venues/__tests__/` for the pattern. No network in tests — fixtures only.

## PR checklist

(The PR template pre-fills this — [.github/PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md).)

- [ ] One adapter file + one `registry.ts` line (+ `@shared` pair/token entries if you add markets); no core edits.
- [ ] `venues()` meta: unique kebab-case `id`, both theme colors, `sinceUtc` = real first-activity day, `backfillFromUtc` set.
- [ ] Only registered pairs emitted; deterministic fill ids; `pxApprox` where realized price isn't real.
- [ ] Log sources classified (`fills`/`state`/`attribution`); `logSources()` throws pre-discovery if needed; discovery merges.
- [ ] `gasSources()` declared (or explicitly omitted with a comment saying who pays for quote updates and why it's not you).
- [ ] Fees read on-chain. Units hand-verified against a real fill + the explorer.
- [ ] Fixture decode tests added; `npm run typecheck` + `npm -w server run test` green.
- [ ] `npm -w server run verify-adapter -- <id>` output pasted into the PR.

Tell us in the PR: what kind of venue (AMM/CLOB/vault), how quoting works, who runs the quoting keeper, and links to docs/audits. If you'd rather send that brief and have us build the adapter — that works too (Hanji shipped that way).

## Scope & limits

Both **venues** and the **pair/asset universe** are registry-driven (`@shared`):

- A new **venue** on existing pairs = one adapter file + one `registry.ts` line.
- A new **pair** on an existing base/quote = one `PAIRS` entry (adapters pick it up at the next discovery).
- A new **base asset** = an `ASSETS` entry (CEX routing + symbols, optional wrap-basis symbol) + its wrapper in `TOKENS` + `PAIRS` entries. A new **quote stable** = a `TOKENS` entry (+ `usdtCross` where the CEX lists it).
- The CEX references live in the `ReferenceRegistry` (`reference.ts`, `role: 'reference'`) — one per base asset, converted into each pair's own terms ([architecture.md](architecture.md#the-reference-is-in-the-pairs-own-terms)). Venue adapters never talk to a CEX.
