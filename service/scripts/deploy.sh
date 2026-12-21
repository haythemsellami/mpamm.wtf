#!/usr/bin/env bash
# Installs a release of the service on the node host and checks it, or puts
# the previous release back (docs/deploy.md → Deploy and roll back).
#
#   service/scripts/deploy.sh <node-host> v2.0.0      # the release with that tag
#   service/scripts/deploy.sh <node-host> --rollback  # the release before it
#
# The bundle is downloaded into a temporary directory here, checked against
# the release's SHA256SUMS and its build provenance attestation (made by
# release.yml for that tag), copied to the host, checked there again file by
# file, and deleted from both. It goes in as one unit, every file at the path
# mpamm.service and mpamm.toml name: the binaries, the tools, the reader,
# Litestream, both settings files, the dashboard and RELEASE. What each
# replaces stays beside it as the rollback slot (*.prev, web/dist.prev), and
# a file the previous set lacked has no slot, so a rollback puts back exactly
# the set that ran before. The dashboard's files get one new mtime as they go
# live: a browser revalidating a page newer than the restored one gets a 304
# from the server otherwise, and keeps that page; and a file and its .br and
# .gz copies keep one Last-Modified.
#
# Then the unit restarts and the gate waits up to MPAMM_DEPLOY_TIMEOUT
# (default 120 s) for the unit to be active and /api/health to answer 200
# with the release's version and a committed block: `ok`; `holding` only
# when the set it replaces was holding too just before the restart, since a
# release that holds after its first commit answers `held` (503) 30 s later;
# `fallback` only when that set answered neither. A deploy made during a
# node outage is kept on purpose, but a release that can't read the ring
# answers `fallback` too once the hosted node commits for it, and would keep
# production without quotes. Then the gate waits for MPAMM_DEPLOY_PUBLIC
# (default https://mpamm.wtf; `none` skips it) to answer /api/health with the
# release's version, upgrade /stream to mpamm.v2.gzip and send depth curves
# on /api/depth/stream. If the gate never passes, the previous set goes back
# and is checked the same way, for its own version (`none` for the set from
# before the first release, whose build reports none). A restart
# resumes from the ring at the cursor + 1 and commits within seconds. History
# repairs a release brings (HistoryRevision, GasRevision) don't hold that
# back: they run beside the pipeline, read the archives off the one writer
# and write a venue-day per transaction, so the first commit waits for one
# such write at most. What can hold it is a venue's discovery, which comes
# first and is retried 1, 2, 4 … s apart: 120 s lets it fail six times.
#
# Needs gh (signed in), jq, curl, ssh and scp here; on the host, running
# commands as mpamm and restarting mpamm.service. Never builds anything.
set -euo pipefail

usage='usage: deploy.sh <node-host> <vMAJOR.MINOR.PATCH | --rollback>'
host=${1:?$usage}
arg=${2:?$usage}
[[ $arg == --rollback || $arg =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "$usage" >&2; exit 2; }
repo=haythemsellami/mpamm.wtf
port=${MPAMM_DEPLOY_PORT:-8787}
timeout=${MPAMM_DEPLOY_TIMEOUT:-120}
public=${MPAMM_DEPLOY_PUBLIC:-https://mpamm.wtf}
before=none
for c in gh jq curl ssh scp shasum; do
  command -v "$c" > /dev/null || { echo "deploy.sh needs $c" >&2; exit 1; }
done

# The files a release installs under /var/lib/mpamm, besides web/dist.
unit="bin/mpamm bin/mpamm-tools bin/mpamm-reader bin/litestream mpamm.toml litestream.yml RELEASE"

# ── On the host, as mpamm (host_run sends them) ────────────────────────────

# What is live and what the rollback slot holds.
host_state() {
  cd /var/lib/mpamm
  sed -n 's/^version=/live=/p; s/^node=/node=/p' RELEASE 2> /dev/null || true
  sed -n 's/^version=/prev=/p' RELEASE.prev 2> /dev/null || true
}

# Unpacks a bundle into release.new, beside what it replaces, and checks it:
# every file against its sums, the whole unit there, and its version.
host_stage() {
  cd /var/lib/mpamm || return 1
  rm -rf release.new && mkdir release.new || return 1
  if tar -xzf "$1" -C release.new --strip-components=1 \
    && (cd release.new && sha256sum --quiet --strict -c SHA256SUMS) \
    && (cd release.new && for f in $unit web/dist/index.html; do [ -e "$f" ] || exit 1; done) \
    && grep -qx "version=$2" release.new/RELEASE; then
    return 0
  fi
  echo "the bundle isn't a whole $2 matching its SHA256SUMS" >&2
  rm -rf release.new
  return 1
}

# Puts release.new live, keeping what it replaces as the rollback slot.
host_switch() {
  set -euo pipefail
  cd /var/lib/mpamm
  [ -d release.new ] || { echo "nothing staged" >&2; exit 1; }
  for f in $unit; do
    if [ -e "$f" ]; then ln -f "$f" "$f.prev"; else rm -f "$f.prev"; fi
  done
  rm -rf web/dist.prev
  mkdir -p bin web
  for f in $unit; do mv -f "release.new/$f" "$f"; done
  if [ -d web/dist ]; then mv web/dist web/dist.prev; fi
  mv release.new/web/dist web/dist
  rm -rf release.new
  find web/dist -type f -exec touch -d "@$(date +%s)" {} +
}

# Puts the rollback slot live, and uses it up. Only a set a release deploy
# installed has one: the older per-file slot never comes back.
host_restore() {
  set -euo pipefail
  cd /var/lib/mpamm
  [ -e RELEASE ] || { echo "no release deploy to undo on this host" >&2; exit 1; }
  [ -e bin/mpamm.prev ] || { echo "nothing to roll back to: a rollback used the slot, or nothing ran before" >&2; exit 1; }
  for f in $unit; do
    if [ -e "$f.prev" ]; then mv -f "$f.prev" "$f"; else rm -f "$f"; fi
  done
  if [ -d web/dist.prev ]; then
    rm -rf web/dist
    mv web/dist.prev web/dist
  fi
  find web/dist -type f -exec touch -d "@$(date +%s)" {} +
}

# ── Here ───────────────────────────────────────────────────────────────────

# Runs one of the host_* functions on the host as mpamm, with its arguments.
host_run() {
  { declare -p unit; declare -f "$1"; printf '%q ' "$@"; echo; } | ssh "$host" 'sudo -u mpamm bash -s'
}

# What the service on the host answers: sets `code`, `status` and `ran` (the
# version; `none` when it reports none, as builds from before releases do)
# and `seen`. Fails when the unit isn't active or /api/health doesn't answer.
probe() {
  local out body
  code='' status=none ran=none
  if ! out=$(ssh "$host" "systemctl is-active --quiet mpamm.service && curl -s --max-time 2 -w '\n%{http_code}' http://127.0.0.1:$port/api/health" 2> /dev/null); then
    seen="the unit is not active, or /api/health doesn't answer"
    return 1
  fi
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  status=$(jq -r '.status // "none"' <<< "$body" 2> /dev/null || echo none)
  ran=$(jq -r '.version // "none"' <<< "$body" 2> /dev/null || echo none)
  seen="HTTP $code, status $status, version $ran"
}

# The gate on the host: the unit active, /api/health answering 200 with
# version $1 and a committed block: `ok`; `holding` only where the set before
# the restart was holding (`before`); `fallback` only where it answered
# neither.
check_local() {
  probe && [[ $code == 200 && $ran == "$1" ]] || return 1
  case $status/$before in
    ok/* | holding/holding) ;;
    holding/* | fallback/ok | fallback/holding) seen="$seen ($before before the restart)"; return 1 ;;
    fallback/*) ;;
    *) return 1 ;;
  esac
}

# Before a restart: what the running set answers (`none`: nothing), which
# says what the set going in may pass in. Sets `before`.
read_before() {
  if probe; then before=$status; else before=none; fi
  echo "$host before the restart: $seen"
}

# Through the public name: /api/health with version $1, the stream's
# upgrade, then the depth stream's curves (only its opening line in fallback
# mode, when quotes wait for the ring). Sets `seen`.
check_public() {
  local v up sse
  v=$(curl -sf --max-time 3 "$public/api/health" 2> /dev/null | jq -r '.version // "none"' 2> /dev/null) || v=
  if [[ $v != "$1" ]]; then
    seen="$public/api/health: ${v:+version }${v:-no answer} (want $1)"
    return 1
  fi
  up=$(curl -si --http1.1 --max-time 3 "$public/stream" -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    -H 'Sec-WebSocket-Protocol: mpamm.v2.gzip' 2> /dev/null || true)
  if ! grep -q '^HTTP/1.1 101' <<< "$up" || ! grep -qi '^sec-websocket-protocol: mpamm.v2.gzip' <<< "$up"; then
    seen="$public/stream: no upgrade to mpamm.v2.gzip ($(head -1 <<< "$up" | tr -d '\r'))"
    return 1
  fi
  sse=$(curl -sN --max-time 5 "$public/api/depth/stream?market=MON%2FUSDC" 2> /dev/null || true)
  if ! grep -q '^retry: 1000' <<< "$sse"; then
    seen="$public/api/depth/stream: no event stream"
    return 1
  fi
  if [[ $status != fallback ]] && ! grep -q '^data: ' <<< "$sse"; then
    seen="$public/api/depth/stream: no depth curves in 5 s"
    return 1
  fi
  if [[ $status == fallback ]]; then
    seen="$public: the stream upgrades; the depth stream opens, its curves wait for the ring"
  else
    seen="$public: the stream upgrades, depth curves arrive"
  fi
}

# Restarts the unit and waits for the set it runs to pass both checks with
# version $1.
restart_and_check() {
  ssh "$host" 'sudo systemctl restart mpamm.service' || { echo "the restart failed" >&2; return 1; }
  local deadline=$((SECONDS + timeout))
  sleep 2
  until check_local "$1"; do
    ((SECONDS < deadline)) || { echo "not healthy after ${timeout}s: $seen" >&2; return 1; }
    sleep 2
  done
  echo "$host: $seen"
  [[ $status != fallback ]] || echo "warning: fallback mode, and $before before the restart: trades count from the hosted node; quotes wait for the ring" >&2
  [[ $public != none ]] || return 0
  until check_public "$1"; do
    ((SECONDS < deadline)) || { echo "not healthy after ${timeout}s: $seen" >&2; return 1; }
    sleep 2
  done
  echo "$seen"
}

state=$(host_run host_state)
live=$(sed -n 's/^live=//p' <<< "$state")
live_node=$(sed -n 's/^node=//p' <<< "$state")
prev=$(sed -n 's/^prev=//p' <<< "$state")

if [[ $arg == --rollback ]]; then
  read_before
  host_run host_restore
  echo "rolled back from ${live:-?} to ${prev:-the set before the first release} on $host"
  restart_and_check "${prev:-none}" || { echo "rolled back, but not healthy" >&2; exit 1; }
  exit 0
fi

version=$arg
[[ $version != "$live" ]] || { echo "$version is live on $host already" >&2; exit 1; }
draft=$(gh release view "$version" -R "$repo" --json isDraft --jq .isDraft)
[[ $draft == false ]] || { echo "$version is a draft: release.sh waits for its run to publish it" >&2; exit 1; }

tmp=$(mktemp -d)
remote=
cleanup() {
  rm -rf "$tmp"
  if [[ -n $remote ]]; then ssh "$host" "rm -f '$remote'" || true; fi
}
trap cleanup EXIT
gh release download "$version" -R "$repo" -D "$tmp" -p 'mpamm-*.tar.gz' -p SHA256SUMS
bundle=$(cd "$tmp" && ls mpamm-"$version"-node-*.tar.gz)
(cd "$tmp" && shasum -a 256 -c SHA256SUMS > /dev/null) || { echo "$bundle doesn't match SHA256SUMS" >&2; exit 1; }
gh attestation verify "$tmp/$bundle" -R "$repo" --signer-workflow "$repo/.github/workflows/release.yml" \
  --source-ref "refs/tags/$version" --deny-self-hosted-runners > /dev/null \
  || { echo "$bundle has no attestation from release.yml on $version" >&2; exit 1; }
node=${bundle#mpamm-"$version"-node-}
node=${node%.tar.gz}
echo "deploying $version ($bundle, verified) to $host; live: ${live:-the set before the first release}"
if [[ -n $live_node && $node != "$live_node" ]]; then
  echo "warning: built for node $node, the live release for $live_node: deploy it once the node runs $node (docs/runbooks.md → Node upgrade)" >&2
fi

remote=/tmp/$bundle
scp -q "$tmp/$bundle" "$host:$remote"
host_run host_stage "$remote" "$version"
ssh "$host" "rm -f '$remote'"
remote=
read_before
host_run host_switch
if restart_and_check "$version"; then
  echo "$version is live on $host"
  exit 0
fi
echo "rolling back to ${live:-the set before the first release}" >&2
host_run host_restore
if restart_and_check "${live:-none}"; then
  echo "${live:-the set before the first release} restored, and healthy" >&2
else
  echo "${live:-the set before the first release} restored, not healthy either" >&2
fi
exit 1
