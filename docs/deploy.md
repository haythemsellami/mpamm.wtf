# Deploy

mpamm.wtf runs as one Rust binary, `mpamm.service`, on a bare-metal host beside its own
Monad node. nginx puts it on the internet over TLS, and Litestream copies its SQLite
database to object storage as it changes. This page is the host's setup: what runs where,
the proxy, the files and settings, and how a release is cut and installed. Running it (health, alerts,
history repairs, restores) is in [runbooks.md](runbooks.md), the design in
[architecture.md](architecture.md).

The repo is public: the host's name and addresses, and every RPC URL and key, stay out of
it. Commands write the host as `<node-host>`, an entry in the operator's ssh config.

## What runs where

| Part | Runs | Owns |
| --- | --- | --- |
| Monad full node | `monad-bft`, `monad-execution`, `monad-rpc` (DevOps' units) | Execution publishes the Execution Events ring (`--exec-event-ring`, on hugetlbfs); the service reads it at `/var/lib/hugetlbfs/user/monad/pagesize-2MB/event-rings/monad-exec-events` by default. JSON-RPC on `127.0.0.1:8080` serves discovery, the state mirror's reads and gap repairs, and keeps about 17 hours of blocks. Setup: [architecture.md](architecture.md) → *Node configuration* |
| `mpamm.service` | `/var/lib/mpamm/bin/mpamm`, as `mpamm` | Everything else in one process: the ring reader on its own core, the commit pipeline, in-process quoting on `monad-evm2`, one SQLite writer, and on `127.0.0.1:8787` the REST API, the `/stream` WebSocket, `/api/depth/stream` (server-sent events) and the dashboard (`web/dist`) |
| Litestream | `/var/lib/mpamm/bin/litestream`, the service's child | The database's write-ahead log copied to an S3-compatible bucket about once a second; its metrics on `127.0.0.1:9091` |
| TLS proxy | nginx on ports 80 and 443 (DevOps') | `mpamm.wtf`, `www.mpamm.wtf` and `beta.mpamm.wtf`, one site (since 2026-12-21; `beta` since 2026-12-14) |
| Hosted RPC | Providers | The archive pool (history repairs, a catch-up past the node's history) and the hot node (fallback mode). Their URLs carry keys and exist only in the unit's environment |

The host's firewall opens only the proxy's ports, the node's P2P ports and ssh. Everything
else listens on loopback, the service included.

## The public endpoint

The proxy terminates TLS and forwards everything to `http://127.0.0.1:8787`. The dashboard
and its API share that origin, so the app's relative `/api` and `/stream` URLs need no
setting. What the proxy must do:

- **TLS with HTTP/2**, a publicly trusted certificate, and a `301` from plain HTTP.
- **Pass the `/stream` WebSocket upgrade.** The upgrade is HTTP/1.1 (`101 Switching
  Protocols`), so the proxy forwards `Upgrade` and `Connection`, and `Sec-WebSocket-Protocol`
  untouched: a client must offer `mpamm.v2.gzip` or `mpamm.v2.json`, or the service answers
  400. The service pings each viewer every 30 s and cuts one that misses a ping, so the
  proxy's read and send timeouts must sit well above 30 s (3,600 s was asked for).
- **Never buffer or compress `/api/depth/stream`.** It is server-sent events: the curves
  of the `depth` topic on `/stream`, which the dashboard uses, for clients that read them
  over plain HTTP. The service sends `X-Accel-Buffering: no` and `Cache-Control: no-cache,
  no-transform`, and a `: keepalive` comment every 15 s.
- **Leave REST and the dashboard's files as the service sends them.** The service
  compresses them itself: REST answers from 1 KB with Brotli or gzip at quality 4 (never
  the SSE route), and the dashboard's files from the Brotli 11 and gzip 9 copies that
  `bun run build` writes beside them (`.br`, `.gz`), or at quality 4 for a text file
  without one, from 256 B. Images, video and audio are never compressed: they are
  compressed already, and a video keeps its `Accept-Ranges`. REST answers carry a weak
  `ETag` and, where a route needs one, their own `Cache-Control`. The dashboard's
  content-hashed files (`/assets/*`) carry `Cache-Control: public, max-age=31536000,
  immutable`, so browsers and any cache in front keep them for a year, and any other path
  under `/assets` is a `404`. Everything else of the dashboard (`index.html`, which also
  answers the app's own routes, and the root files such as `favicon.svg` and
  `og.png`) carries `Cache-Control: no-cache` with its `Last-Modified`, so it is
  revalidated (a `304` while unchanged). The stream compresses its own frames, once per
  topic (`mpamm.v2.gzip`).
- **Add HSTS.** The service sends no `Strict-Transport-Security`, so the proxy sends
  `max-age=31536000; includeSubDomains`.

A minimal nginx site that does this (the certificate lines are whatever its ACME client
writes):

```nginx
server {
    listen 80;
    server_name mpamm.wtf www.mpamm.wtf beta.mpamm.wtf;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name mpamm.wtf www.mpamm.wtf beta.mpamm.wtf;
    # ssl_certificate, ssl_certificate_key: from the ACME client
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    location / {
        proxy_pass http://127.0.0.1:8787;
    }
    location = /stream {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
    location = /api/depth/stream {
        proxy_pass http://127.0.0.1:8787;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

With Caddy, `reverse_proxy 127.0.0.1:8787` plus the HSTS header is the whole site: it passes
WebSocket upgrades and flushes `text/event-stream` on its own. A Caddy config reload closes
every open stream unless `stream_close_delay` is set, and every open tab then reconnects at
once.

## The host

Everything the service owns is under `/var/lib/mpamm`, owned by `mpamm`:

```text
/var/lib/mpamm/
  bin/mpamm          the service: what mpamm.service runs
  bin/mpamm-tools    the operator tools (service/README.md lists them)
  bin/mpamm-reader   the ring reader, a diagnostic (service/README.md)
  bin/litestream     the pinned copier (service/scripts/fetch-litestream.sh)
  mpamm.toml         settings, from service/deploy/mpamm.toml
  litestream.yml     the copier's settings, from service/deploy/litestream.yml
  RELEASE            the release installed: its version, commit and node tag
  mpamm.env          secrets: DevOps', root-only (the archive URLs)
  mpamm.local.env    secrets: ours, owned by mpamm, mode 600, loaded second
  data/mpamm.db      the database (SQLite, WAL), Litestream's lock and state beside it
  web/dist/          the dashboard the service serves
  archives/          the exchanges' archives, cached (~7 MB a day, pruned after 9 days)
  *.prev             the rollback slot: the release before, every file of it
                     (web/dist.prev for the dashboard)
  release.*          a deploy or rollback under way or cut off, deploy.sh's alone
                     (Deploy and roll back)
```

A deploy installs a release's files (the binaries, the settings, `RELEASE` and the
dashboard) and never touches the rest: the environment files, the database and the
archives' cache.

DevOps owns the node's units and the unit file of `mpamm.service`. The unit runs
`bin/mpamm` with no arguments as `mpamm` in `/var/lib/mpamm`, starts at boot, restarts on
failure and stops with SIGTERM. It reads `mpamm.env`, then `mpamm.local.env` if present,
so ours wins for a name in both. The log is the unit's journal (`journalctl -u mpamm`).
On the host we may only run commands as `mpamm` and `systemctl start|stop|restart
mpamm.service`; anything else is DevOps'.

A stop takes about 50 s at worst: the block in flight (up to 10 s), the writer's last
writes (up to 5 s), then Litestream's final sync (up to 35 s). So the unit's stop timeout
must stay above a minute; systemd's default, 90 s, is.

The environment files take one `NAME=value` a line, with no `export` and no `$VAR`
expansion. Never print or copy either. Edit ours as `mpamm`, so no secret lands in a shell
history or a process list, then restart:

```bash
ssh -t <node-host> 'sudo -u mpamm nano /var/lib/mpamm/mpamm.local.env'
ssh <node-host> 'sudo systemctl restart mpamm.service'
```

## Configuration

`mpamm` takes each setting from its flag, then from the environment for the three that read
one (`MPAMM_CONFIG`, `MPAMM_HISTORY_RESET`, `WEB_DIST`), then from the `[service]` table of
`--config` (default `/var/lib/mpamm/mpamm.toml`), then its default. A flag is the key with
dashes: `reader_cpu` is `--reader-cpu`. A missing file counts as empty, but an unknown key
in `[service]` stops the boot, which is why a rollback restores the settings with the
binary. `service/deploy/mpamm.toml` is the file every release carries; it holds no secrets.

| `[service]` key | Default | Shipped | What it sets |
| --- | --- | --- | --- |
| `db` | `/var/lib/mpamm/data/mpamm.db` | | The database |
| `ring` | the node's default ring path (above) | | The Execution Events ring |
| `rpc_url` | `http://127.0.0.1:8080` | | The local node: discovery, the state mirror's reads, gap repairs |
| `reader_cpu` | unpinned | `0` | The core the ring reader thread pins itself to |
| `http` | `127.0.0.1:8787` | | Where REST, `/stream`, `/api/depth/stream`, `/api/health` and the dashboard listen |
| `web_dist` | none: the API alone | `/var/lib/mpamm/web/dist` | The dashboard, served for every path the API doesn't own |
| `finalize_wait_ms` | 2000 | | How long a finalized height waits for its block on the ring before it is read over RPC |
| `stall_secs` | 5 | | No ring event for this long: `stalled` on health (503) |
| `quote_deadline_ms` | 150 | | Each venue's quote deadline per job: a block's watched selections, then its background share |
| `depth_min_interval_ms` | 0: every block | `500` | The interval each depth pass starts: a block executed inside it waits, and past it a pass waits for the next block and starts as it executes. If none executes before a second after the pass before, the newest block from inside the interval goes out then, and the next block passes as it executes (from a second up, the interval's end is that deadline, and its pass starts the next interval, as a timer's did). On MON/USDC's ~300 ms blocks, 500 passes about every other block (1.57 times a second; 2 at most on average, up to 3 within one second). Values between 500 and 1,000 don't lower the rate much, because a held block that goes out at the deadline frees the next: on the recording 600 passed 1.33 times a second, 700 1.25, 800 1.30 and 900 1.52. 1,000 does: it passes exactly as a 1 s timer did, once a second. Every viewer of a market gets each of its passes, so this sets a viewer's depth bytes: with bps to a hundredth, a 6-curve MON/USDC market costs 0.85 times what one full-precision pass a second did ([architecture.md](architecture.md) → *Depth curves*) |
| `evm_threads` | 4 | `6` | The in-process EVM's threads, all of them, shared by every venue: half run the calls of background batches longer than 64 (bulk), a sixth (one at least) run depth passes, and the rest start every batch and run the short ones and the watched selections' whole (fast), so 6 runs 2 fast, 3 bulk and 1 depth. Below 3, one pool runs everything. The service has no cores of its own: its threads share the node's, so raising this takes CPU from the node |
| `evm_shadow_sample` | 0 | `0.0` | The fraction (0 to 1) of in-process batches the node also answers, compared read by read. A diagnostic: 0 sends no `eth_call` to the node |
| `taker_fees_bps` | `{ bybit = 4.5, binance = 2.25, kraken = 2.5 }` | the same | The taker fee in bps added to each exchange's book, which the dashboard names and every venue is compared with. One left out keeps its default; the file alone sets it, with no flag. For a new fee, change the shipped file and `Fees::default`, which the tools price with; an edit on the host and a restart cover the time until that release |
| `archive_url_env` | `MPAMM_ARCHIVE_RPC_URL` | `MPAMM_ARCHIVE_RPC_BACKUP_URL` | The variable holding the first-choice archive URL |
| `archive_backup_url_env` | `MPAMM_ARCHIVE_RPC_BACKUP_URL` | `MPAMM_ARCHIVE_RPC_URL` | The variable holding the backup archive URL |
| `archive_concurrency` | 4 | | Archive requests in flight |
| `archive_chunk` | 1000 | | Blocks per archive `eth_getLogs`, at most the archives' limit |
| `hot_url_env` | `MPAMM_HOT_RPC_URL` | | The variable holding the hosted hot node (fallback mode; unset, none) |
| `history_reset` | empty | | Operator replays, `venue[:from][@nonce]`, each run once ([runbooks.md](runbooks.md) → *History repairs*) |
| `archive_cache` | `/var/lib/mpamm/archives` | | The exchanges' archives cache (markouts after the fact) |
| `litestream` | none: no replication | `/var/lib/mpamm/bin/litestream` | The copier the service runs |
| `litestream_config` | `/var/lib/mpamm/litestream.yml` | | Its settings |
| `litestream_addr` | `127.0.0.1:9091` | | Its metrics listener, read for `/api/health` |
| `replica_url_env` | `MPAMM_REPLICA_URL` | | The variable holding the replica URL |

The two archive variables are swapped on purpose: DevOps' file names the two hosted
archives the other way round from the order chosen on 2026-11-28, and `mpamm.toml` maps
them back. The `[reader]` table is read only by `mpamm-reader` (`mpamm` ignores it); the
shipped file pins it to core 0 (`cpu`), and its other keys are `ring`, `out_dir`, `rpc_url`,
`archive_url_env`, `summary_secs`, `stall_secs`, `keep_days` and `finalize_wait_ms`.

Secrets come only from the environment, by name. Never write their values anywhere else:

| Variable | File | For |
| --- | --- | --- |
| `MPAMM_ARCHIVE_RPC_URL`, `MPAMM_ARCHIVE_RPC_BACKUP_URL` | `mpamm.env` | The hosted archive nodes |
| `MPAMM_HOT_RPC_URL` | `mpamm.local.env` | The hosted hot node; set, fallback mode is armed |
| `MPAMM_REPLICA_URL` | `mpamm.local.env` | The replica, `s3://<bucket>/mpamm?endpoint=<endpoint>` |
| `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY` | `mpamm.local.env` | The bucket's keys, read by Litestream itself |
| `MPAMM_HISTORY_RESET` | `mpamm.local.env`, when needed | Operator replays; it beats `history_reset` in the file |

`RUST_LOG` sets the log filter (default `info`). The service hands Litestream `MPAMM_DB` and
`MPAMM_LITESTREAM_ADDR` itself.

## Releases

Deploys install only releases: a tagged commit that GitHub Actions built, checked and
published. Nothing is built on the node host (a build takes the node's cores) or on the
operator's machine.

```bash
service/scripts/release.sh v2.0.2             # HEAD, pushed and not behind its upstream
service/scripts/release.sh v2.0.2 <commit>    # another pushed commit
```

`release.sh` checks that the commit is on a branch of origin and has the release workflow,
tags it (`vMAJOR.MINOR.PATCH`, annotated; a pre-release suffix would publish as the latest
release, so none is taken), pushes the tag, waits for the run that push starts and prints
the release's URL. It needs git that can push tags and `gh` signed in; only admins can
create, move or delete `v*` tags. A tag deleted and pushed again keeps its earlier runs,
and the script waits for the new push's own. Run it again with the same version to wait for
a run it lost track of: it waits for the tag's newest run. If a run fails after the release
was published, it says so and prints the release's URL.

The tag push runs `.github/workflows/release.yml` as the tagged commit has it (a dispatched
workflow would have to be on the default branch):

1. The tag, checked before anything else: `vMAJOR.MINOR.PATCH` only.
2. CI's checks, whatever paths the commit touched: `ci.yml` (the dashboard's format,
   typecheck, unit tests and build) and `service.yml` (fmt, clippy, the Rust tests, the `x86-64-v3`
   release build of `mpamm`, `mpamm-tools` and `mpamm-reader`, and the dashboard's browser
   suite against the API).
3. The bundle, `mpamm-<version>-node-<tag>.tar.gz`, made of what those checks built: the
   three binaries, the dashboard the browser suite ran against, the pinned Litestream
   (`service/scripts/fetch-litestream.sh`: v0.5.18, checked against its SHA-256) and both
   settings files (`service/deploy/`), laid out as they go under `/var/lib/mpamm`, with
   `RELEASE` (the version, the commit and the node tag) and `SHA256SUMS` (every other
   file's). `<tag>` is the node release the event-ring SDK is pinned to
   (`service/Cargo.toml`): a build for another node release can't read the ring
   (`no_ring`). Beside the bundle goes `SHA256SUMS` (the tarball's). A build provenance
   attestation covers both files, so verifying the 99 bytes of `SHA256SUMS` vouches for
   the bundle too, wherever it is downloaded. v2.0.0 and v2.0.1 attest the bundle alone.
4. The GitHub Release, created as a draft with both files and notes (the commits since
   the previous tag), checked, then published. A published release is immutable: a run
   that fails publishes nothing. Rerun it when a step flaked (`gh run rerun <run> --failed`
   within 7 days, while the run's intermediate artifacts last; then `release.sh` with the
   same version waits for it); otherwise the fix ships as the next version.

A push to a branch that changes `release.yml`, `ci.yml`, `service.yml`, `package.sh` or
`fetch-litestream.sh` runs the same jobs as a dry run: the bundle
(`mpamm-dry-run-node-<tag>.tar.gz`) and its `SHA256SUMS`, attested as the branch's, are
kept as the run's artifact for 7 days, and nothing is released.

The binaries report what they are: `/api/health` has `version` (the tag; `dev` for a build
outside a release) and `commit`, and `mpamm --version` prints both. To check a download by
hand, as a deploy does:

```bash
gh release download v2.0.2 -p 'mpamm-*' -p SHA256SUMS
gh attestation verify SHA256SUMS --repo haythemsellami/mpamm.wtf --source-ref refs/tags/v2.0.2
shasum -a 256 -c SHA256SUMS
```

For v2.0.0 and v2.0.1, verify the bundle's attestation instead of `SHA256SUMS`'.

## Deploy and roll back

```bash
service/scripts/deploy.sh <node-host> v2.0.2      # that release
service/scripts/deploy.sh <node-host> --rollback  # the release before it
```

The operator's machine runs it, with `gh` (signed in), `jq`, `curl` and `ssh`. The bundle
goes straight from GitHub to the host, so a slow connection on that machine doesn't slow a
deploy: only small files and the steps' scripts cross it.

A deploy refuses a release that is still a draft, then downloads the release's
`SHA256SUMS` and verifies its attestation (from `release.yml`, on that tag, on a GitHub
runner). That happens on the operator's machine because the host has no `gh`. The host
then downloads the bundle as `mpamm` from the release's public URL (`github.com`, which
redirects to `release-assets.githubusercontent.com`) into `/var/lib/mpamm`, where only
`mpamm` and root can write. Each attempt resumes where the one before stopped, an attempt
that stalls under 1 KB/s for a minute is cut, and five in a row that get nothing give up,
having changed nothing live. The host checks the bundle against the digest in the verified
`SHA256SUMS` before unpacking it, then every file against its sums, and deletes it.

v2.0.0 and v2.0.1 were published without an attestation of their `SHA256SUMS`, so
`deploy.sh` refuses to install them (`--rollback` to one still works). Deploy one with the
script of its own tag, which sends the bundle through the operator's machine:

```bash
git fetch origin tag v2.0.1
git show v2.0.1:service/scripts/deploy.sh > deploy-v2.0.1.sh
bash deploy-v2.0.1.sh <node-host> v2.0.1
```

A deploy installs the whole set at the paths the unit and `mpamm.toml` name, so neither
changes: the three binaries, Litestream, both settings files, the dashboard and
`RELEASE`. What each file replaces becomes the rollback slot (`*.prev`, `web/dist.prev`),
and a file the previous set lacked has none, so a rollback puts back exactly the set that
ran before. The set moves together because an older binary can refuse a newer settings
file (an unknown key stops the boot) and the dashboard must match its API. The
dashboard's files get one new modification time as they go live, so after a rollback a
browser holding the newer page gets the restored one, not a 304.

Then the unit restarts (down about 2 s) and the gate waits up to `MPAMM_DEPLOY_TIMEOUT`
for:

1. the unit active, and `GET /api/health` on `127.0.0.1:8787` answering 200 with the
   release's `version` and a committed block: `ok`; `holding` only when the set it
   replaces was holding too just before the restart, since a release that holds after
   its first commit answers `held` (503) 30 s later; `fallback` only when that set
   answered neither;
2. the public origin (`MPAMM_DEPLOY_PUBLIC`) answering `/api/health` with the release's
   `version`, upgrading `/stream` to `mpamm.v2.gzip`, and sending depth curves on
   `/api/depth/stream` (only its opening line in fallback mode, when quotes wait for the
   ring);
3. the first check passing again: the depth stream gives a new viewer its last curve at
   once, which a release that lost the ring after one pass still has.

If it never passes, the previous set goes back, restarts and is checked the same way, and
the slot is used up. A deploy made during a node outage passes in `fallback`, on purpose
([runbooks.md](runbooks.md) → *Health and alerts*), but only then: with the hosted node
configured, a release that can't read the ring answers `fallback` with 200 too, once the
hosted node commits for it, and production would keep it without quotes. So the gate reads
the live set's status before the switch, and when that was `ok` or `holding`, waits for
`ok` (or `holding` again) and rolls back if it never comes. A restart resumes from the
ring at the cursor + 1 and commits within seconds. History repairs a release brings (a
`HistoryRevision` or `GasRevision`) don't hold that back: they run beside the pipeline,
read the archives off the one writer and write a venue-day per transaction, so the first
commit waits for one such write at most. What can hold it is discovery, which every venue
must pass before the first block, retried 1, 2, 4 … s apart: the default
`MPAMM_DEPLOY_TIMEOUT` lets a venue fail six times.

`--rollback` restores the slot the same way, checks the restored release (version `none`
for the set from before the first release, whose build reports none) and uses the slot up.
A second one has nothing to put back: it is refused while the service answers with the
version on disk, and otherwise restarts that set and checks it, which finishes a rollback
cut off before its restart. A release built for another node tag than the live one's gets
a warning: deploy it once the node runs that version ([runbooks.md](runbooks.md) → *Node
upgrade*).

One deploy runs at a time. From its download until its gate passes or the set before
it is back, a deploy holds the host: `release.switching`, created only where there is
none, names the release and its phase (`staging`, `staged`, `linking` the slot, `moving`
the new set in, then `checking` it). Every other deploy is refused while it is there,
with that release and phase, whether the deploy holding it still runs or was cut off by
a dropped connection or a laptop gone to sleep. A deploy that fails before its switch lets
go itself. When it can't reach the host to do that, run it again: it is refused only while
the host is held, and says how to let go. Don't start with `--rollback`, which on a host
that isn't held puts back the release before the live one. On a host held before the
switch, `--rollback` only lets go, restarts nothing and says so. From the switch on, which
only links, renames and removes files, it puts back exactly the set that ran before from
any step, and a deploy cut off there prints the `--rollback` command. A deploy
cut off once its switch finished (`checking`) can also be run again, which restarts and
checks it again, against what the set before it answered. A rollback cut off itself is
finished by running it again (`release.restoring` lists what it removes). A deploy is
also refused while the service runs another version than the files on disk name: a
rollback that stopped before its restart, whose set the next restart would start
unchecked. One whose service doesn't answer at all goes ahead, so a release that fails at
boot can be replaced by a fixed one.

`deploy.sh` is for one operator, one invocation at a time. Each of its steps on the host
holds `release.lock` (`flock`), so no two steps interleave, and the lock goes with the
step: a client cut off never leaves it behind. The download lets go of the lock once it
has created its file, so `--rollback` never waits for one. When the operator's connection
drops, the host's download can run on by itself. It writes only to the file it created, so
once `--rollback` has deleted that file, the download can't bring it back or write into a
later deploy's, and it stops at its next attempt. A second deploy is refused by the hold
above; a `--rollback` run during another invocation aborts that one, and at worst restarts
the service once more. Neither loses or mixes files.

| Variable | Effect |
| --- | --- |
| `MPAMM_DEPLOY_TIMEOUT` | Seconds the gate waits (120) |
| `MPAMM_DEPLOY_PORT` | The service's local port for the check (8787) |
| `MPAMM_DEPLOY_PUBLIC` | The public origin for its checks (`https://mpamm.wtf`); `none` skips them |

Two things a rollback can't fix, both in [runbooks.md](runbooks.md) → *Deploy and roll
back*: a hand-started run left on the port (stop it first), and a venue whose discovery
broke on a protocol upgrade (the previous release fails the same way; fix the venue module
and release).

The gate's checks, by hand:

```bash
ssh <node-host> 'curl -s 127.0.0.1:8787/api/health | jq "{status, version, commit, alerts, lagBlocks}"'
curl -s https://mpamm.wtf/api/health | jq '{status, version}'
curl -si --http1.1 --max-time 3 https://mpamm.wtf/stream \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: mpamm.v2.gzip' | head -4
# 101 Switching Protocols, with sec-websocket-protocol: mpamm.v2.gzip
curl -sN --max-time 5 'https://mpamm.wtf/api/depth/stream?market=MON%2FUSDC'
# retry: 1000, then a data: line per depth pass (about every other block, 638 ms apart on average, as shipped)
```

`status` is `ok` once the first final block commits with nothing held. Every alert and what
to do about it is in [runbooks.md](runbooks.md) → *Health and alerts*; with replication
configured, `alerts` is empty (`replication_down` appears only when `MPAMM_REPLICA_URL` is
unset or uploads stall).

## The database

**Never start the service on an empty database.** A service that finds no file creates an
empty one, starts at the newest block and replays every venue's lifetime from the archives,
which brings back trades and volume but not the gas, live markouts and markout curves the
stored history holds. So on a new host the database goes in place before the first deploy
(which starts the unit), restored from the replica (below).

The host's database began on 2026-11-27 as a copy of the previous (TypeScript) service's,
from its 16:09 UTC snapshot, checked against it row for row. That service's meta keys are
kept under `v1:`, so the history repairs it applied are adopted rather than run again. Its
gas days are marked `estimate`, and the snapshot's own day `mixed`. The service has costed
every block since, so no other file holds that history: a lost database is restored from
its replica (below), never started anew.

To replace a database, move the old one aside with its `-wal` and `-shm` (never delete it),
and point `MPAMM_REPLICA_URL` at a new path before starting: a replaced database must not
continue the old replica.

Replication is on once `mpamm.local.env` holds `MPAMM_REPLICA_URL` and the bucket's keys
(`mpamm.toml` already names the binary): restart, then check that health's `replication`
shows `state` running with `txidAgeMs` and `putsAgeMs` a few seconds at most. Litestream
takes a full snapshot daily and keeps it a week, so any second of the last 7 days can be
restored. It never stops quotes or trades: a broken copier raises `replication_down`, never
a 503. Turning it on, the one-copier rule and the restore itself (service stopped,
`litestream restore -integrity-check full`, then a new replica path) are in
[runbooks.md](runbooks.md) → *Replication and restore*.

## Developing without a node

`mpamm` runs only on Linux, beside a node that publishes Execution Events. For the dashboard,
the API crate's fake example serves synthetic live data on `127.0.0.1:8787` on any OS, and
Vite proxies `/api` and `/stream` to it (`BACKEND_URL` to point it elsewhere):

```bash
(cd service && cargo run -p mpamm-api --example fake)   # API on :8787
bun run --cwd web dev                                   # http://localhost:5173
bun run --cwd web test:e2e                              # the browser suite on a fake API of its own, as CI runs it
```

Building and testing the crates, and every `mpamm-tools` command: [service/README.md](../service/README.md).
