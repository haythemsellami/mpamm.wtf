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
# Then the unit restarts and the gate waits up to TIMEOUT (default 120 s)
# for the unit to be active and /api/health to answer 200 with the release's
# version and a committed block: `ok` or `holding`, or `fallback` when the
# set it replaces answered neither just before the restart. A deploy made
# during a node outage is kept on purpose, but a release that can't read the
# ring answers `fallback` too once the hosted node commits for it, and would
# keep production without quotes. Then the gate waits for PUBLIC (default
# https://mpamm.wtf; `none` skips it) to upgrade /stream to mpamm.v2.gzip and
# send depth curves on /api/depth/stream. If the gate never passes, the
# previous set goes back and is checked the same way. A restart
# resumes from the ring at the cursor + 1 and commits within seconds. History
# repairs a release brings (HistoryRevision, GasRevision) don't hold that
# back: they run beside the pipeline, read the archives off the one writer
# and write a venue-day per transaction, so the first commit waits for one
# such write at most. What can hold it is a venue's discovery, which comes
# first and is retried 1, 2, 4 … s apart: 120 s lets it fail six times.
#
# Needs gh (signed in), jq, ssh and scp here; on the host, running commands as
# mpamm and restarting mpamm.service. Never builds anything.
set -euo pipefail

usage='usage: deploy.sh <node-host> <vMAJOR.MINOR.PATCH | --rollback>'
host=${1:?$usage}
arg=${2:?$usage}
port=${PORT:-8787}
timeout=${TIMEOUT:-120}
public=${PUBLIC:-https://mpamm.wtf}
before=none
cd "$(dirname "$0")/../.."
for c in gh jq ssh scp shasum; do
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
  if [ -e bin/mpamm.prev ]; then echo slot=1; fi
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

restart() {
  ssh "$host" 'sudo systemctl restart mpamm.service'
}

# The service on the host: the unit active, and /api/health answering 200
# with a committed block and the version expected (when one is), in
# `fallback` only if the set before the restart was in neither `ok` nor
# `holding` (`before`). Sets `status` and `seen`, what the check found.
check_local() {
  local out code body version
  status=
  if ! out=$(ssh "$host" "systemctl is-active --quiet mpamm.service && curl -s --max-time 2 -w '\n%{http_code}' http://127.0.0.1:$port/api/health" 2> /dev/null); then
    seen="the unit is not active, or /api/health doesn't answer"
    return 1
  fi
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  status=$(jq -r '.status // "none"' <<< "$body" 2> /dev/null || echo none)
  version=$(jq -r '.version // "none"' <<< "$body" 2> /dev/null || echo none)
  seen="HTTP $code, status $status, version $version"
  [[ $code == 200 && $status != starting && (-z $1 || $version == "$1") ]] || return 1
  if [[ $status == fallback && ($before == ok || $before == holding) ]]; then
    seen="$seen ($before before the restart)"
    return 1
  fi
}

# Before a restart: what the running set answers (`none`: nothing), which
# says whether the set going in may pass in fallback. Sets `before`.
read_before() {
  before=none
  check_local "" || true
  before=${status:-none}
  echo "$host before the restart: $seen"
}

# Through the public name: the stream's upgrade, then the depth stream's
# curves (only its opening line in fallback mode, when quotes wait for the
# ring). Sets `seen`.
check_public() {
  local up sse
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

# Restarts the unit and waits for the set it runs (the version expected, or
# any for the set before the first release) to pass both checks.
restart_and_check() {
  restart
  local deadline=$((SECONDS + timeout))
  sleep 2
  until check_local "$1"; do
    ((SECONDS < deadline)) || { echo "not healthy after ${timeout}s: $seen" >&2; return 1; }
    sleep 2
  done
  echo "$host: $seen"
  [[ $status != fallback ]] || echo "warning: fallback mode, and $before before the restart: trades count from the hosted node; quotes wait for the ring" >&2
  [[ $public != none ]] || return 0
  until check_public; do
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
  host_run host_restore
  echo "rolled back from ${live:-?} to ${prev:-the set before the first release} on $host"
  read_before
  restart_and_check "$prev" || { echo "rolled back, but not healthy" >&2; exit 1; }
  exit 0
fi

version=$arg
semver='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
[[ $version =~ $semver ]] || { echo "$usage" >&2; exit 2; }
[[ $version != "$live" ]] || { echo "$version is live on $host already (--rollback goes to ${prev:-the set before it})" >&2; exit 1; }

repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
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
host_run host_switch
read_before
if restart_and_check "$version"; then
  echo "$version is live on $host"
  exit 0
fi
echo "rolling back to ${live:-the set before the first release}" >&2
host_run host_restore
if restart_and_check "$live"; then
  echo "${live:-the set before the first release} restored, and healthy" >&2
else
  echo "${live:-the set before the first release} restored, not healthy either" >&2
fi
exit 1
