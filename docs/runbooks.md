# Runbooks

Operations for the service on its node host ([architecture.md](architecture.md); the host's
setup, settings and deploys: [deploy.md](deploy.md)). Steps marked *(not yet run)* have not
been exercised on the host.

## Where things are

| What | Where |
| --- | --- |
| Binaries | `/var/lib/mpamm/bin/` (`mpamm`, `mpamm-reader`, `mpamm-tools`, `litestream`), from a release: GitHub Actions builds them, never the host. `/var/lib/mpamm/RELEASE` names the release installed (version, commit, node tag), as `/api/health` does (`version`, `commit`) |
| Settings | `/var/lib/mpamm/mpamm.toml` (`[service]`, from `service/deploy/mpamm.toml`, installed with each release); secrets only in the unit's environment files, never printed or copied: `mpamm.env` (root-only, DevOps': the archive URLs) and `mpamm.local.env` (owned by `mpamm`, ours: edit it with `sudo -u mpamm nano /var/lib/mpamm/mpamm.local.env`, so no secret lands in a shell history or a process list, then restart). The second is loaded last, so its value wins for a name in both. One `NAME=value` a line: no `export`, no `$VAR` expansion |
| Database | `/var/lib/mpamm/data/mpamm.db` (SQLite, WAL); its copy off the host in object storage (*Replication and restore*) |
| Health | `curl -s 127.0.0.1:8787/api/health`: `status`, `alerts`, ring, pipeline, feeds, per-venue quote timings in both phases (*Watched selections and the background*) |
| Notes | `curl -s '127.0.0.1:8787/api/markets?quotes=0&fills=0&volume=0' \| jq .state.notes`: every warning the service logged, URLs removed. `quotes=0` skips the quote snapshot, so it answers even before the first quote frame, when bare `/api/markets` is a 503 |
| Log | the unit's journal (`journalctl -u mpamm`); by hand, the file the process writes |

Access on the host is limited to running commands as `mpamm` and
`systemctl start|stop|restart mpamm.service`; anything else is DevOps'.

## Health and alerts

`status` (503 when it needs a human): `ok`; `starting` (no commit yet); `holding` (a
block is held, under 30 s); `held` (held 30 s or more: 503); `stalled` (no ring event
for `stall_secs`: 503); `no_ring` (the ring can't be opened: 503); `fallback` (the ring
is down or stalled but fallback mode does its work: a final block committed in the last
30 s; 200, so `deploy.sh` keeps a deploy made during a node outage, though quotes wait for
the ring). `deploy.sh`'s gate takes `ok`, `holding` only where the set it replaced was
holding too just before the restart, and `fallback` only where that set answered neither.

| Alert | Means | Do |
| --- | --- | --- |
| `node_behind` | No execution event for 2 s | Check the node (`monad-execution`, `monad-bft`). Quotes wait for its ring either way. With `MPAMM_HOT_RPC_URL` set, fallback mode counts trades from the hosted node after 5 s (see *Fallback mode*); without it, trades wait too |
| `ring_lag` | The reader trails the ring by 500k events (the ring holds ~2^21) | The reader's core is starved: check the CPU pin (`reader_cpu`) and what else runs there |
| `unrepaired_gap` | A block the ring lost can't be read over RPC | Read `pipeline.held`. A block older than the node's history (it starts at its last state sync) needs the archive URL (`archive_url_env`). The pipeline holds; it never skips |
| `no_final_commit` | Nothing committed for 3 s | With `node_behind`: the node. Alone: read `pipeline.held` and the notes (a venue `NotReady` asks for a rediscovery at once, then holds) |
| `venue_outage` | A venue published no quote in a minute, in either phase: its frame jobs and its background both missed (*Watched selections and the background*) | The message counts the minute's frame jobs, then its background jobs when any missed. `failed`: `quotes.<venue>.lastError` names the cause, from either phase (a revert names its reason; a `state mirror warming …` or `state mirror has no view …` reason means the mirror can't answer it yet, see *In-process quoting*). WOOFi's `OracleInfeasible()` isn't ours to fix: its oracle's price is zero (how its keeper switches a token off), stale or too far from Chainlink's, so its swaps revert too. It quotes again by itself once good prices return. Only `late` (past the deadline) or `busy` (its previous job still running): no error, its calls are too slow for the deadline. Time it alone in process with `mpamm-tools evm-parity --venues <id>`: `evmRunMs` is its batch on the threads the service runs it on (the shipped `evm_threads`; more than 64 calls on the bulk threads). Slower live than that is contention: `top -H` shows the EVM's threads by pool (`evm-fast-*`, `evm-bulk-*`, `evm-depth-*`), and they share the node's cores. Its trades still decode |
| `evm_mismatch` | The shadow check (`evm_shadow_sample`, off by default) saw a call or storage read answered in process differ from the local node's answer (`quote.evm.mismatch`) | Never a 503, and the venue keeps quoting in process, so its quotes may be wrong. Read `evm.mismatches` on health (block, read, both answers) and see *In-process quoting* |
| `replication_down` | The database isn't being copied off the host: replication off (no replica URL), the copier down for 30 s, a copier error in the last minute with no recovery since, or its position (or uploads) still for 2 min while the store commits | Read `replication` on health (`lastExit`, `lastError`) and the `replication.warn` notes. Never a 503: quotes and trades carry on. See *Replication and restore* |
| `aggregation_stale` | A window's leaderboard or markout curves haven't been rebuilt in three of its rolls (3 min; 6 min for the 30-day curves): its rebuilds keep failing, so its route answers from the last build, with a `generatedAt` that stops moving | The message names the window, and `aggregationAgeMs` on health gives every window's age (`null`: never built). The cause is in the `aggregation … over N day(s): …` warning, in the notes and the log. Never a 503: quotes and trades carry on |

## Deploy and roll back

`mpamm.service` runs `/var/lib/mpamm/bin/mpamm`. A deploy installs a release that GitHub
Actions built and published ([deploy.md](deploy.md) → *Releases*):

```bash
service/scripts/release.sh v2.0.2                 # tags a pushed commit; prints the release's URL once published
service/scripts/deploy.sh <node-host> v2.0.2      # installs it, restarts, checks it; the previous release goes back if the check fails
service/scripts/deploy.sh <node-host> --rollback  # the release before it
```

What the check waits for and the script's settings (`MPAMM_DEPLOY_TIMEOUT`,
`MPAMM_DEPLOY_PORT`, `MPAMM_DEPLOY_PUBLIC`) are in [deploy.md](deploy.md) → *Deploy and
roll back*.

The check passes only when the unit is active and `/api/health` answers with the release's
version, so a hand-started run left on the port can't pass for a unit that failed: stop
any such run first. One deploy runs at a time: from its download until its check passes, a
deploy holds the host, and another is refused, naming it and its phase. After one cut off
part way (a dropped connection, a laptop gone to sleep), run the deploy again: it goes
ahead when the host isn't held, checks the release again when only its check was cut off,
and otherwise is refused with the `--rollback` command, which lets go of the host, or puts
back the release before it once the switch began. The host downloads the
bundle from GitHub itself, and a download that gives up has changed nothing live and let
go of the host: run the deploy again. If it keeps giving up, check that the host reaches
GitHub (`sudo -u mpamm curl -sSIL <the bundle's URL>`). A restart is down about 2 s, since
the files are in place before it, and resumes at the cursor + 1 from the ring (rehearsed
2026-12-01: a deploy, a rollback in 9 s and a deploy again).

Every venue must discover before the first block (fail-closed), so a protocol upgrade that
breaks a venue's discovery stays hidden while the service runs (rediscovery only merges)
and stops the next start. The journal shows it as `discover <venue>: …; retrying in Ns`,
backing off to a minute. Rolling back does not help: the previous build discovers the same
contract. Fix the venue module and release. On 2026-12-08, BTR's pool v14 upgrade (02:09Z)
failed the next deploy at 20:59Z: down 9½ minutes, then a fixed build resumed at the cursor
and was at the tip in seconds, trades and gas exact. A failed deploy puts the previous
release back and uses the rollback slot up: `--rollback` has nothing to go back to until
the next deploy.

A restart resumes at the cursor + 1: blocks still in the ring are replayed from it,
older ones are read over RPC. Run 2026-11-27 on the shadow run: a 1 s and a 20 s
outage, both resumed at the next block from the ring with 0 gaps. Run 2026-11-29: a
20-minute outage (the ring holds ~11 minutes) resumed at the next block, read 2,302 blocks
over RPC and 1,787 from the ring, and was at the tip within 25 s, its trades identical to
production's. A stop takes about 50 s at worst ([deploy.md](deploy.md) → *The host*): it
finishes the block in flight (a held block is abandoned, nothing of it written), then the
writer's last writes and Litestream's final sync.

## Node upgrade *(not yet run)*

The ring's schema hash ties a build to the node versions that share it. v0.16.5 and
v0.17.1 do: on 2026-12-28 the node already ran v0.17.1 and a build for v0.16.5 read its
ring without a gap. Bump the tag even so: it names the release's bundle, and the new
node's quotes need the check in *In-process quoting* (`evm-parity`) either way.

1. DevOps announces the node release tag.
2. Bump `monad-event-ring` / `monad-exec-events` in `service/Cargo.toml` to that tag;
   run the ring snapshot test (`crates/ring/tests/snapshot.rs`) and the full suite in the
   container (`service/scripts/cargo-linux.sh`); cut a release, whose bundle is named for
   the new tag.
3. Deploy it right after the node restarts on the new version (`deploy.sh` warns that its
   node tag differs from the live release's). Until then the old build reports `no_ring`
   (the reader refuses a ring whose schema it doesn't know).
4. Check `/api/health`: `ok`, `ring.reopens`, no `unrepaired_gap`.

## Node reset or resync *(not yet run)*

The ring file is recreated: the reader reopens it (`ring.reopens`) and resumes from the
committed cursor. Blocks the new ring doesn't hold are read over RPC from the local
node, or from the archive when the node's history no longer reaches them. The pipeline
holds until every block is read; nothing is skipped. A resync from a node snapshot
whose history starts after the cursor needs the archive URL.

## Fallback mode

With `MPAMM_HOT_RPC_URL` in `mpamm.local.env`, the service switches to the hosted hot node by
itself when the local node goes quiet for 5 s, its ring can't be read (a node upgrade this
build doesn't know), or it trails the hosted head by more than 10 blocks for 30 s: final
blocks are read over RPC (gas stays exact; at most 400 heights queued ahead of the commit
cursor, and an empty database starts at the hosted node's finalized block), so are the
wrapper rates, and discovery asks it. Quotes and depth curves never switch: every venue
runs in process on the ring's blocks, so they pause with the ring, and `StateMirror` is
invalidated on entry. They resume with the ring's first fresh blocks, once a final block
seeds the mirror again, and the service switches the rest back after 10 healthy seconds on
the ring. `/api/health` → `fallback` (and the `fallback_mode` alert) while it's on, and
`status: fallback` with 200 while it commits; notes `fallback.enter` / `fallback.exit`.
Armed on the host since 2026-12-02: `fallback` on health is present (null means no URL), and
`hotHead` follows the hosted node's head, a block or so behind the local ring's.

- Nothing to do while it runs; fix the node. Viewers see the stall banner and no new
  quotes, while trades keep counting at the hosted node's finality.
- Node upgrades: upgrade the node, let the service run in fallback until the matching
  release is deployed, then deploy it (the ring is read again; fallback ends on its own).
  Quotes pause for the window.
- Without the variable there is no fallback: a node outage stalls trades too until it's
  back (the pipeline holds; nothing is lost).

## In-process quoting

Every venue reads its quotes and depth curves in process: `monad-evm2` runs its quoters'
calls over the state mirror, which follows what those calls read from the ring
([architecture.md](architecture.md) → *State mirror and `monad-evm2`*). Nothing answers
them over RPC. A batch the mirror can't answer whole fails `NotReady` (a `state mirror …`
reason in `quotes.<venue>.lastError`) and the venue misses that block: while a call
reads something new (for a block or two, while the ring starts copying it: after a start,
for a new market), after the mirror lost events (until the next final block), or when a
read of the node fails. The node is read only to fill the mirror: the base at a final
block's hash, state not followed yet at the quoted block's hash, each key at most once per
pass and EVM thread.

```bash
curl -s 127.0.0.1:8787/api/health | jq '.evm | {shadowSample, pools, mirror: (.mirror | {baseBlock, proposals, invalidations, lastInvalidation, baseReads, unfollowedReads, codeRereads}), venues, mismatches}'
```

- Once warm, `venues[].unserved` stops growing, and `mirror.baseReads` (keys read into the
  base) and `mirror.unfollowedReads` (keys read for calls still warming) grow only when a
  quote reads state it never read before (a price moving into new ticks or levels) or after
  an invalidation: steady quoting reads nothing from the node. `unserved` counts reads left
  without an answer, `cold` the calls that found state the mirror doesn't follow yet. A venue
  whose `unserved` keeps growing while the rest are warm says why in its `lastError`.
- `evm.mirror.invalidations` and `lastInvalidation` count and name what the mirror lost (a
  ring gap, a record error, a final block the ring couldn't deliver, fallback mode).
  Nothing to do: quotes resume once the next final block seeds it.
- `evm_threads` (4 by default, 6 in `service/deploy/mpamm.toml`) is every EVM thread, in
  three pools: the fast pool starts every batch and runs those with 64 calls or fewer to
  run, and the watched selections' batches whole, the bulk pool (half the threads) runs the
  calls of longer background ones, so one venue's long batch never holds up the rest, and
  the depth pool (a sixth, one at least) runs depth passes. 6 runs 2 fast, 3 bulk and 1
  depth; below 3, one pool runs everything. `evm.pools` gives each pool's `threads` and
  `calls` run. The threads share the node's cores, so raising `evm_threads` takes CPU from
  the node. A pass past its deadline stops at its next read, and one pass per venue at a
  time reads state the mirror doesn't follow yet (another job's calls that need it count in
  `unserved` and `cold`), so warming never stacks reads of the node on the threads.

To check venues against the node (a new venue, an engine or node upgrade, a quote that
looks wrong), quote them at the newest final block both ways. `evm-parity` compares every
call (return and revert bytes, errors as worded) and every row, and exits non-zero on any
difference or a venue that never warms:

```bash
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools capture-prices --out /tmp/prices.json
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools evm-parity --venues thogamm --prices /tmp/prices.json
```

`evm_shadow_sample` (0 by default) is a diagnostic: the node answers that fraction of the
batches answered in process too, off the quote's path, one check per venue at a time, and
every call and storage read is compared. Each sample is `eth_call`s on `monad-rpc`, so set
it in `/var/lib/mpamm/mpamm.toml` (as `mpamm`; 1.0 samples every batch) and restart while
you watch, then back to 0: the next deploy puts the shipped 0 back either way.

- **A difference is reported, never rerouted**: the `evm_mismatch` alert (with the venue),
  a `quote.evm.mismatch` note for the venue's first, and the latest 20 reads that differed
  (block, contract, call selector or storage slot, both answers) in `evm.mismatches`. The
  venue keeps quoting in process. Running out of gas on one side only is a difference; the
  node's other errors (a failed read, a revert it words its own way) aren't compared.
  Reproduce with `evm-parity --block <n>` at the block named while the node still holds it,
  fix the mirror or the engine, and release.

## Watched selections and the background

Each block, every venue first quotes the selections someone watches (every subscribed
quote topic's market and size, and MON/USDC at $1,000 always), and the block's frame goes
out once those answer. Then each venue quotes its share of the rest, 1/k of its markets at
every size, into the full matrix (`/api/quotes`), the history and the snapshot a newly
subscribed quote topic opens with, never a frame ([architecture.md](architecture.md) →
*Quote engine*).

```bash
curl -s 127.0.0.1:8787/api/health | jq '{quoteFrame: (.quoteFrame | {block, durationMs, adapterMs, missingVenues}), quotes: (.quotes | map_values({p50Ms, published, late, busy, failed, background: (.background | {p50Ms, p90Ms, published, late, busy, failed, k, oldestLegMs})}))}'
```

- `quoteFrame.durationMs` and `adapterMs` time the newest frame's watched jobs, and
  `quotes.<venue>`'s `p50Ms`, `p90Ms`, `p99Ms`, `published`, `late`, `busy` and `failed`
  count the venue's watched jobs over the last minute. `background` counts its background
  jobs the same way, with `k` (each job quotes 1/k of its markets) and `oldestLegMs` (how
  long since the background last quoted the market it quoted longest ago).
- k starts at 1, every market every block. A background job that ends late or busy doubles
  it, up to 16, and 50 in a row published within half the deadline halve it; each change
  is a `quote_rotation` note for the venue (a warning when k rises, info when it falls).
  The frame doesn't wait for the background, so a k above 1 costs only unwatched
  selections: the venue's chart point and statistics there every k blocks, its LAG there
  only after about 15 s of watching, and its row in `/api/quotes` up to k blocks old.
- A k that stays above 1 means the venue's background batches don't fit the bulk threads
  within the deadline beside the other venues'. Time the venue alone with `evm-parity`
  (*In-process quoting*) and see where the threads go (`evm.pools`, `top -H`). Raising
  `evm_threads` takes CPU from the node.
- Late or busy watched jobs (`quotes.<venue>.late`, `busy`) are a slow frame for every
  viewer: the watched batches run whole on the fast threads, so look at what else runs
  there (each batch's first steps, and every batch of 64 calls or fewer).

## History repairs

A build that changes what a venue decodes ships a dated revision; a new venue brings its
lifetime. On boot the service plans them (`history: b0 …; N repair(s) to run` in the
log), adopts what a migrated database already applied, and runs the rest one at a time from
the archive pool, a day per transaction. Progress is on `/api/health` → `history` (the
job, its day and cursor, each archive node); notes `history.start`, `history.done`,
`history.held` (a job waiting: an archive down, prices not published), `history.invalid`.

- **Rehearse first**, on a copy, with the build that ships it:
  `mpamm-tools repair --db <copy> [--reset venue:from@n] [--plan-only]`. Days the node
  still holds can use it as the archive (`--archive-url http://127.0.0.1:8080`).
- **An operator replay** (a gap no code change describes): add
  `history_reset = "venue:YYYY-MM-DD@1"` to `[service]` in `/var/lib/mpamm/mpamm.toml`
  (as `mpamm`, or `MPAMM_HISTORY_RESET` in `mpamm.local.env`) and restart. Each entry runs once; bump `@n` to
  run it again. The next deploy replaces the file, and the replay's marker keeps it from
  running twice. `archive_chunk` sets the blocks per archive `eth_getLogs` (1,000 by
  default, at most the archives' limit). Run 2026-12-01: Capricorn from 11-27, five days
  in 52 s, every trade identical to what was stored.
- **A held job** retries at its cursor with a growing pause (30 s to 10 min); nothing is
  written for the day it holds on. Fix the cause (usually the archive URL or an archive
  not yet published for a closed day); no restart is needed.
- The current day's blocks in a repair are priced with the service's prices at their time;
  a closed day waits for the exchanges' archives (published the next day).
- **Gas revisions** (a venue's gas rules changed) run after the history repairs. They
  re-cost the venue's days, one whole UTC day per transaction, and the last day waits until
  the service has committed it through (`history.waiting`, info: not a fault).
  The log prints each day's row before and after. A new database, or a venue with no
  stored gas, has nothing to re-cost; that revision is marked applied without running.
  To rehearse on a copy: `mpamm-tools repair --db <copy> --gas <venue>:<day>`, which stops
  at the copy's last whole day.

## Replication and restore

The service runs Litestream (`/var/lib/mpamm/bin/litestream`, the release pinned and
checksummed by `service/scripts/fetch-litestream.sh`) as its child, with
`/var/lib/mpamm/litestream.yml` (`service/deploy/litestream.yml`; `deploy.sh` installs
both). The write-ahead log reaches object storage about once a second; a full snapshot is
taken daily and kept a week, so any second of the last 7 days can be restored. The copier
is fail-open: it never stops quotes or trades, the service restarts it with a back-off,
and health reports it (`replication`: `state`, `metrics.txid`, `txidAgeMs`, `putsAgeMs`,
`lastError`).

- **Turning it on:** `mpamm.local.env` gets `MPAMM_REPLICA_URL`
  (`s3://<bucket>/mpamm?endpoint=<endpoint>`, adding `&region=auto&forcePathStyle=false&signPayload=true&requireContentMD5=false`
  for Tigris-backed S3 buckets that use virtual-hosted style) and the bucket's keys,
  `LITESTREAM_ACCESS_KEY_ID` and `LITESTREAM_SECRET_ACCESS_KEY` (the operator adds them;
  never in the repo or a chat). `mpamm.toml` already names the binary. Restart, then
  check that `replication.state` is `running` and `txidAgeMs` and `putsAgeMs` stay under a
  few seconds. Note: systemd reads unquoted `&` in `mpamm.local.env` verbatim, while a
  manual shell restore must quote the URL rather than running bare `source mpamm.local.env`.
- **One copier per replica, ever.** The copier holds `.mpamm.db-litestream.lock` beside the
  database for its life, and a restarted service waits for the previous copier's final
  sync. Never run `litestream replicate` by hand against the service's database.
- **What a restore loses:** the last second or so of writes. Trades in it come back from
  the chain, because the block cursor commits with its trades and a restored database
  resumes where its data stops; quote history in that window is gone.

**Restore** (a new host, or a point in time), with the service stopped:

```bash
export LITESTREAM_ACCESS_KEY_ID=… LITESTREAM_SECRET_ACCESS_KEY=…    # from mpamm.local.env
sudo -u mpamm -E /var/lib/mpamm/bin/litestream restore -integrity-check full \
  -o /var/lib/mpamm/data/mpamm.db 's3://<bucket>/mpamm?endpoint=<endpoint>'
# a point in time instead of the latest: add -timestamp 2026-11-28T10:00:00Z
```

Then point `MPAMM_REPLICA_URL` at a **new** path (`…/mpamm-<date>`) before starting: a
replaced database must not continue the old replica's sequence. Start the service; it
resumes at the restored cursor + 1, reading older blocks from the ring or the archive.
Keep the old path until the new one has its first snapshot.

Drilled 2026-11-28 with a file replica: a 349 MB database restored in 5–7 s on the host
and on a laptop, every table identical to the source, and the service booted on the copy
resumed at its cursor + 1 with trades matching the shadow run's. A fresh replica starts at
about five times the compressed database (the first image in L0, L1–L3 and the snapshot);
L0's copy is pruned after 5 minutes.

## Host loss *(not yet run)*

1. A new host: DevOps provisions the node, the `mpamm` user, the unit and its environment
   file, and the TLS proxy ([deploy.md](deploy.md) → *The public endpoint*). Nothing of
   ours is installed yet, and the service must not start on an empty database.
2. Litestream for the restore comes from the release you will deploy: its bundle carries
   the pinned binary at `bin/litestream`. The operator's machine verifies the release's
   `SHA256SUMS`, and the new host downloads the bundle itself and checks it against them.

   ```bash
   # on the operator's machine
   gh release download v2.0.2 -R haythemsellami/mpamm.wtf -p SHA256SUMS
   gh attestation verify SHA256SUMS --repo haythemsellami/mpamm.wtf --source-ref refs/tags/v2.0.2
   ssh <new-host> "sudo -u mpamm sh -c 'umask 077 && mkdir -p /var/lib/mpamm/restore && cat > /var/lib/mpamm/restore/SHA256SUMS'" < SHA256SUMS
   # on the new host, as mpamm (sudo -u mpamm bash): only Litestream out of the bundle
   cd /var/lib/mpamm/restore
   curl -fLO https://github.com/haythemsellami/mpamm.wtf/releases/download/v2.0.2/mpamm-v2.0.2-node-<tag>.tar.gz
   sha256sum -c SHA256SUMS && tar -xzf mpamm-v2.0.2-node-<tag>.tar.gz --strip-components=2 mpamm-v2.0.2-node-<tag>/bin/litestream
   mkdir -p /var/lib/mpamm/data
   ```

   Run the restore in *Replication and restore* with `/var/lib/mpamm/restore/litestream`
   in place of `/var/lib/mpamm/bin/litestream`, and point `MPAMM_REPLICA_URL` at a new
   path, as it says. Then delete the download (`sudo -u mpamm rm -r /var/lib/mpamm/restore`).
3. Deploy the release without the public checks, since the public names point at the lost
   host until DNS moves:

   ```bash
   MPAMM_DEPLOY_PUBLIC=none service/scripts/deploy.sh <new-host> v2.0.2
   ```

   With nothing installed before it, it has no rollback slot. The service catches up from
   the restored cursor over RPC/archive.
4. Check the new host's TLS proxy through the public name pinned to its address: it
   answers with the release's `version`. The stream and depth checks in
   [deploy.md](deploy.md) → *Deploy and roll back* take the same `--resolve`.

   ```bash
   curl -sS --resolve mpamm.wtf:443:<new-ip> https://mpamm.wtf/api/health | jq '{status, version}'
   ```
5. Move the public names' DNS to the new host. Once they resolve to it, the public name
   serves that version: `curl -sS https://mpamm.wtf/api/health | jq '{status, version}'`.

## Checks

```bash
# after an attribution change, stored UNKNOWN trades decoded before it, labelled again
# (only category/router/to change; --dry-run lists them first)
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools relabel --db /var/lib/mpamm/data/mpamm.db --from <a> --to <b> --dry-run
# a load test of the stream: N viewers as Execution tabs, beside the service
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools stream-load --clients 1000 --secs 60
# the history repairs a database would run (records adopted markers; run on a copy)
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools repair --db <copy> --plan-only
# a closed UTC day's gas for every venue, recounted from receipts, against its stored rows (~20 min)
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools gas-day --day <YYYY-MM-DD> --db /var/lib/mpamm/data/mpamm.db
# one venue's gas over a block range, recounted from receipts independently of its rules
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools gas-check --venue hanji --from <a> --to <b>
# venues quoted at one final block in process and on the node, call by call and row by row
# (prices from capture-prices; no --venues: every venue; no --block: the newest final block)
sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools evm-parity --venues thogamm,uniswap-v4 --prices /tmp/prices.json
```
