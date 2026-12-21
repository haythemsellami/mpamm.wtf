# Deploy

mpamm.wtf runs as one Rust binary, `mpamm.service`, on a bare-metal host beside its own
Monad node. nginx puts it on the internet over TLS, and Litestream copies its SQLite
database to object storage as it changes. This page is the host's setup: what runs where,
the proxy, the files and settings, and how a build gets there. Running it (health, alerts,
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
| TLS proxy | nginx on ports 80 and 443 (DevOps') | `beta.mpamm.wtf` since 2026-12-14; `mpamm.wtf` and `www.mpamm.wtf` at the cutover |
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
  `npm run build` writes beside them (`.br`, `.gz`), or at quality 4 for a text file
  without one, from 256 B. Images, video and audio are never compressed: they are
  compressed already, and a video keeps its `Accept-Ranges`. REST answers carry a weak
  `ETag` and, where a route needs one, their own `Cache-Control`. The dashboard's
  content-hashed files (`/assets/*`) carry `Cache-Control: public, max-age=31536000,
  immutable`, so browsers and any cache in front keep them for a year, and any other path
  under `/assets` is a `404`. Everything else of the dashboard (`index.html`, which also
  answers the app's own routes, and the root files such as `favicon.svg`, `og.png` and
  the tour's videos) carries `Cache-Control: no-cache` with its `Last-Modified`, so it is
  revalidated (a `304` while unchanged). The stream compresses its own frames, once per
  topic (`mpamm.v2.gzip`).
- **Add HSTS.** The service sends no `Strict-Transport-Security`; `mpamm.wtf` already sends
  `max-age=31536000; includeSubDomains`, so the proxy must send the same before the name
  moves.

A minimal nginx site that does this (the certificate lines are whatever its ACME client
writes):

```nginx
server {
    listen 80;
    server_name beta.mpamm.wtf;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name beta.mpamm.wtf;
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
  bin/litestream     the pinned copier (service/scripts/fetch-litestream.sh)
  bin/mpamm-reader   the ring reader for diagnostics, installed by hand
  mpamm.toml         settings, from service/deploy/mpamm.toml
  litestream.yml     the copier's settings, from service/deploy/litestream.yml
  mpamm.env          secrets: DevOps', root-only (the archive URLs)
  mpamm.local.env    secrets: ours, owned by mpamm, mode 600, loaded second
  data/mpamm.db      the database (SQLite, WAL), Litestream's lock and state beside it
  web/dist/          the dashboard the service serves
  archives/          the exchanges' archives, cached (~7 MB a day, pruned after 9 days)
  *.prev             the rollback slot: bin/mpamm, bin/mpamm-tools, mpamm.toml,
                     litestream.yml and web/dist as the last deploy found them
```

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
binary. `service/deploy/mpamm.toml` is the file deploys install; it holds no secrets.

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

## Build

Never build on the node host: a release build takes the node's cores. Releases are
`x86-64-v3` Linux builds of `mpamm`, `mpamm-tools` and `mpamm-reader`, made one of two ways:

- **CI.** `.github/workflows/service.yml` runs fmt, clippy, the tests and the release build
  on every push or pull request that touches `service/`, `web/` or `shared/`, and keeps the
  binaries for 30 days as the artifact `mpamm-service-<commit>-node-<tag>`. `<tag>` is the
  node release the event-ring SDK is pinned to (`service/Cargo.toml`): a build for another
  node release can't read the ring (`no_ring`). Artifacts lose the executable bit, which
  `deploy.sh` checks:

  ```bash
  gh run download <run-id> -n mpamm-service-<commit>-node-<tag> -D service/dist
  chmod +x service/dist/mpamm service/dist/mpamm-tools service/dist/mpamm-reader
  ```

- **Locally.** `service/scripts/build-linux.sh` builds the same three in the build container
  (Docker, Ubuntu 24.04) into `service/dist/`.

The dashboard ships with the binary: `npm run build` writes `web/dist`, from the same
commit, since the dashboard must match the API it talks to. `service/scripts/fetch-litestream.sh`
puts the pinned Litestream release (v0.5.18, checked against its SHA-256) in
`service/dist/litestream`.

## Deploy and roll back

```bash
service/scripts/deploy.sh <node-host>              # service/dist/mpamm, or the binary given second
service/scripts/deploy.sh <node-host> --rollback   # the previous set
```

A deploy copies the binary, `mpamm-tools` (when `service/dist/mpamm-tools` is built), both
settings files, the dashboard and, when its checksum differs from the host's, the Litestream
binary. It stages each as `.new`, copies what it replaces to `.prev`, moves the new set in
and restarts the unit: down about 2 s. Then it waits up to `TIMEOUT` for the unit to be
active and `GET /api/health` on `127.0.0.1:8787` to answer 200. `starting`, `holding` and
`fallback` pass; a 503 (`held`, `stalled`, `no_ring`) fails. If it never passes, the `.prev`
set goes back and is restarted. The set moves together because an older binary can refuse a
newer settings file and the dashboard must match its API. Litestream's binary is never
rolled back. The script needs only ssh and the two grants above.

| Variable | Effect |
| --- | --- |
| `WEB=none` | Leave the host's dashboard as it is |
| `WEB=<dir>` | Deploy that dashboard build instead of `web/dist` |
| `FORCE_WEB=1` | Deploy a `web/dist` older than `web/src`, `web/index.html`, `web/public` or `shared/src` (refused otherwise) |
| `TIMEOUT` | Seconds the new build has to become healthy (60) |
| `PORT` | The service's local port for the check (8787) |
| `HEALTH=reader` | Check `mpamm-reader`'s `health.json` instead |

Two things a rollback can't fix, both in [runbooks.md](runbooks.md) → *Deploy and roll
back*: a hand-started run left on the port (stop it first), and a venue whose discovery
broke on a protocol upgrade (the previous build fails the same way; fix the venue module).

After a deploy, check the service on the host, then through the proxy:

```bash
ssh <node-host> 'curl -s 127.0.0.1:8787/api/health | jq "{status, alerts, lagBlocks}"'
curl -sI https://beta.mpamm.wtf/ | head -1                  # HTTP/2 200
curl -s https://beta.mpamm.wtf/api/health | jq .status       # "ok"
curl -si --http1.1 --max-time 3 https://beta.mpamm.wtf/stream \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: mpamm.v2.gzip' | head -4
# 101 Switching Protocols, with sec-websocket-protocol: mpamm.v2.gzip
curl -sN --max-time 5 'https://beta.mpamm.wtf/api/depth/stream?market=MON%2FUSDC'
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

The host's database was migrated on 2026-11-27 from the previous (TypeScript) service's
16:09 UTC snapshot, with the service stopped:

```bash
ssh <node-host> 'sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools migrate --from /tmp/v1.db --to /var/lib/mpamm/data/mpamm.db'
```

`migrate` reads that service's schema 3, read-only, and refuses a target that already has a
cursor. It verifies every trade's id, USD, amounts and markouts and the daily tables row for
row. It keeps every meta key under `v1:`, so the history repairs that service applied are
adopted rather than run again, and its fills cursor becomes the commit cursor: the service
resumes at the block after it, from the ring or over RPC. Migrated gas days are marked
`estimate`, and the snapshot's own day becomes `mixed` as the service adds exact gas to it.
The service has costed every block since; migrating again would start a new file whose gas
is estimated up to the new snapshot.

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
npm -w web run dev                                      # http://localhost:5173
npm -w web run test:e2e                                 # the browser suite on a fake API of its own, as CI runs it
```

Building and testing the crates, and every `mpamm-tools` command: [service/README.md](../service/README.md).

## The cutover

`beta.mpamm.wtf` has been served by the host since 2026-12-14. `mpamm.wtf` and
`www.mpamm.wtf` are still the TypeScript app on Railway, deployed from `main`: two CNAME
records at Namecheap with a 30-minute TTL, both names answering 200 with HSTS. The cutover
serves both names from the host as the same site as `beta.mpamm.wtf`, then moves their
records. The Railway app keeps running untouched, so rolling back is moving the records
back. Until the move, `service/scripts/parity-loop.sh` diffs the service against
`mpamm.wtf`'s public API every 4 hours ([runbooks.md](runbooks.md) → *Parity before the
cutover*).

Take the steps in order, each with its check before the next.
`curl --connect-to <name>:443:beta.mpamm.wtf:443` sends a request for a name to the host
whatever its DNS says, so the proxy and the certificate are checked before the move, and the
`server` header names the side that answered (`nginx` is the host, `railway-hikari` is
Railway).

1. **Turn off Railway's auto-deploy of `main`.** Merging PR #176 makes `main` this service
   and deletes the `Dockerfile`, `.railway/` and `server/` that main's Railway build uses,
   so with auto-deploy on, the merge starts a Railway build of a tree without them, on the
   service that is the rollback. In the service's Settings on Railway, click **Disable**
   beside the trigger branch. Railway stages the change; apply it with Alt (Option) held on
   Deploy, which commits it without a redeploy (a redeploy would restart today's app for
   nothing). Railway doesn't promise that a setting committed without a redeploy governs
   the next push, so step 9 looks again.
   Check: the settings offer **Enable** beside the branch, and the deployments list shows
   nothing new.

2. **Copy the two records, then lower their TTL.** In Namecheap's Advanced DNS for
   `mpamm.wtf`, copy the values of the `@` and `www` records (Railway's targets: rolling
   back puts them back), then set both TTLs to 1 minute, at least 30 minutes (the old TTL)
   before step 7.

   ```bash
   dig +noall +answer mpamm.wtf www.mpamm.wtf
   # the mpamm.wtf. and www.mpamm.wtf. lines: TTL (second column) 60 or less
   ```

3. **HSTS on the beta site.** DevOps adds the `Strict-Transport-Security` header from *The
   public endpoint* to the site's `listen 443` block; `beta.mpamm.wtf` sends none yet.

   ```bash
   curl -sI https://beta.mpamm.wtf/ | grep -i strict-transport-security
   # strict-transport-security: max-age=31536000; includeSubDomains
   ```

4. **A certificate for the two names.** HTTP-01 validation reaches the host only once the
   names point at it, so DevOps either:
   - issues it with DNS-01 now, adding at Namecheap the `_acme-challenge` TXT records its
     ACME client asks for (with certbot, `certbot certonly --manual --preferred-challenges
     dns -d mpamm.wtf -d www.mpamm.wtf`). A manual certificate doesn't renew itself, so
     after step 7 DevOps issues it again over HTTP-01, as beta's renews;
   - or issues it over HTTP-01 right after the records move (step 7), and the viewers the
     new records reach first get about a minute of certificate errors. A browser that has
     been to `mpamm.wtf` holds its HSTS and offers no way past the error.

   Check (DNS-01): `openssl x509 -noout -ext subjectAltName -in <certificate>` lists
   `mpamm.wtf` and `www.mpamm.wtf`.

5. **The two names on the proxy.** DevOps adds `mpamm.wtf` and `www.mpamm.wtf` to both
   `server_name` lines of the beta site, so they get its proxying and its HSTS, with a
   certificate that covers the three names (or a copy of the site's `listen 443` block for
   the two, with their own). `www` is the same site, not a redirect: on Railway it answers
   200 too.

   ```bash
   for n in mpamm.wtf www.mpamm.wtf; do
     curl -sI --connect-to $n:80:beta.mpamm.wtf:80 http://$n/ | grep -i -E '^(http|location)'
     curl -sI --connect-to $n:443:beta.mpamm.wtf:443 https://$n/ | grep -i -E '^(http|server|strict)'
   done
   # each name: 301 to https://<name>/, then HTTP/2 200, server: nginx,
   # strict-transport-security: max-age=31536000; includeSubDomains
   ```

   With the HTTP-01 certificate the HTTPS half waits for step 7: until the certificate
   holds the name, curl refuses it.

6. **The last parity run and health.** By hand on the host, over the last 16 hours:

   ```bash
   ssh <node-host> 'sudo -u mpamm /var/lib/mpamm/bin/mpamm-tools parity --db /var/lib/mpamm/data/mpamm.db --hours 16 --margin 50'
   ssh <node-host> 'curl -s 127.0.0.1:8787/api/health | jq "{status, alerts, lagBlocks}"'
   ```

   The report shows no trade on one side only, no stable-quoted USD difference and
   `VOLUME IDENTICAL`; USD apart on crypto-quoted markets is the expected difference
   ([runbooks.md](runbooks.md) → *Parity before the cutover*). Health is `ok`.

7. **Move the records.** In Namecheap, replace the `@` and `www` records with A records
   holding the host's address, the one `beta.mpamm.wtf`'s A record holds, both at TTL
   1 minute. The host has no IPv6 address, so neither name gets an AAAA record. With the
   HTTP-01 certificate (step 4), DevOps issues it now.

   ```bash
   dig +short mpamm.wtf www.mpamm.wtf beta.mpamm.wtf     # one address, three times
   for n in mpamm.wtf www.mpamm.wtf; do curl -sI https://$n/ | grep -i -E '^(http|server|strict)'; done
   # each name: HTTP/2 200, server: nginx,
   # strict-transport-security: max-age=31536000; includeSubDomains
   ```

   Then the checks after a deploy (*Deploy and roll back*) with `mpamm.wtf` for
   `beta.mpamm.wtf`: the stream's upgrade and the depth stream through the new name. Tabs
   already open keep their stream to Railway until they reconnect.

8. **Stop the parity loop.** It reads `mpamm.wtf`'s API, which is now the service itself.

   ```bash
   ssh <node-host> 'sudo -u mpamm pkill -f "^bash /var/lib/mpamm/parity-loop.sh"'
   ssh <node-host> 'pgrep -f "^bash /var/lib/mpamm/parity-loop.sh" || echo stopped'   # stopped
   ```

9. **Merge PR #176** once the checks of step 7 pass. Merging deploys nothing: the host runs
   what `deploy.sh` put there, and Railway's auto-deploy is off (step 1).
   Check: Railway's deployments list shows nothing new, and `curl -sI https://mpamm.wtf/`
   still answers `server: nginx`. If a deployment of the merge appears anyway, keep the
   rollback intact: **Abort deployment** from its ⋯ menu while it builds, or **Rollback** on
   the deployment before it once it is live.

**Rolling back** is step 7 the other way: put back the `@` and `www` values copied in
step 2. At a 1-minute TTL, viewers are back on Railway within minutes (`server:
railway-hikari`), with current data, since the app kept indexing throughout. Restart the
parity loop before trying again. Keep the Railway app as it is (running, auto-deploy off,
both custom domains attached) until the owner retires it; its certificates for the two names
are valid until 2027-03-13 (`mpamm.wtf`) and 2027-03-15 (`www`). Once the host has served
a day without a rollback, set the two TTLs back to 30 minutes.
