#!/usr/bin/env bash
# Installs a release of the service on the node host and checks it, or puts
# the previous release back (docs/deploy.md → Deploy and roll back).
#
#   service/scripts/deploy.sh <node-host> v2.0.0      # the release with that tag
#   service/scripts/deploy.sh <node-host> --rollback  # the release before it
#
# The bundle is downloaded into a temporary directory here from the
# release's public URL, resuming after a stall or a dropped connection, then
# checked against the release's SHA256SUMS and its build provenance
# attestation (made by release.yml for that tag), streamed into
# /var/lib/mpamm as mpamm, where only mpamm and root can write, checked
# there against the digest checked here before anything unpacks it, then
# file by file, and deleted from both. It goes in as one unit, every file at
# the path mpamm.service and mpamm.toml name: RELEASE, the binaries, the
# tools, the reader, Litestream, both settings files and the dashboard. What
# each replaces stays beside it as the rollback slot (*.prev,
# web/dist.prev), and a file the previous set lacked has no slot, so a
# rollback puts back exactly the set that ran before. The dashboard's files
# get one new mtime as they go live: a browser revalidating a page newer than
# the restored one gets a 304 from the server otherwise, and keeps that page;
# and a file and its .br and .gz copies keep one Last-Modified.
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
# on /api/depth/stream, then for the local check to pass again: the depth
# stream gives a new viewer its last curve at once, which a release that
# lost the ring after one pass still has. If the gate never passes, the
# previous set goes back and is checked the same way, for its own version
# (`none` for the set from before the first release, whose build reports
# none). A restart resumes from the ring at the cursor + 1 and commits
# within seconds. History repairs a release brings (HistoryRevision,
# GasRevision) don't hold that back: they run beside the pipeline, read the
# archives off the one writer and write a venue-day per transaction, so the
# first commit waits for one such write at most. What can hold it is a
# venue's discovery, which comes first and is retried 1, 2, 4 … s apart:
# 120 s lets it fail six times.
#
# A deploy holds the host from its staging until its gate passes or the set
# before it is back: release.switching, created only where there is none,
# names the deploy and its phase, and every other deploy is refused while
# it is there, with that phase. A download that gives up has changed
# nothing on the host, and a deploy that fails before its switch lets go of
# it. --rollback lets go of one cut off before its switch, changing nothing
# live, and from the switch on puts back the set before it; one cut off
# once its switch finished (`checking`) can also be run again, which
# restarts and checks it again. A deploy is refused too while RELEASE names
# another version than the service runs: a rollback that stopped before its
# restart, whose set the next restart would start unchecked; --rollback
# then restarts that set, checked, as it does when the service doesn't
# answer. A deploy while the service doesn't answer at all goes ahead, so a
# release that fails at boot can be replaced by a fixed one.
#
# deploy.sh is for one operator, one invocation at a time. Each step on the
# host holds release.lock, so no two steps interleave, and the lock goes
# with the step, never left behind by a client cut off. A second deploy is
# refused by the marker; a --rollback during another invocation aborts that
# one, and at worst restarts the service once more. Neither loses or mixes
# files.
#
# Needs gh (signed in), jq, curl, shasum and ssh here; on the host, running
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
for c in gh jq curl ssh shasum; do
  command -v "$c" > /dev/null || { echo "deploy.sh needs $c" >&2; exit 1; }
done

# The files a release installs under /var/lib/mpamm, besides web/dist.
unit="RELEASE bin/mpamm bin/mpamm-tools bin/mpamm-reader bin/litestream mpamm.toml litestream.yml"

# ── On the host, as mpamm (host_run sends them) ────────────────────────────
#
# Beside each file of the live set, its .prev (web/dist.prev for the
# dashboard) is the rollback slot: the set the live one replaced, as hard
# links. A deploy holds the host from its staging until its gate passes or
# a rollback undoes it: release.switching names its phase and version,
# `staging` (the bundle arriving as release.upload, then unpacked into
# release.new), `staged` (release.new is checked), `linking` the slot to the
# live set, which changes no live file, `moving` the new set in, then
# `checking` it, with what the set before answered, for the gate. While a
# rollback is under way, release.restoring lists the files the set going
# back lacks. Every step is a link, a rename or a removal, so a rollback can
# finish from wherever either was cut off.

# What is live, and what holds the host: `restoring` (a rollback cut off
# part way), or a deploy's phase and version.
host_state() {
  cd /var/lib/mpamm
  sed -n 's/^version=/live=/p; s/^node=/node=/p' RELEASE 2> /dev/null || true
  if [ -e release.restoring ]; then
    echo held=restoring
  elif [ -e release.switching ]; then
    echo "held=$(cat release.switching)"
  fi
}

# Takes the host for the deploy of $1 when nothing holds it:
# release.switching, created only where there is none. Otherwise prints
# what holds it, as host_state does, and exits 5.
host_lock() {
  cd /var/lib/mpamm || return 1
  if [ ! -e release.restoring ] && (set -C && echo "staging $1" > release.switching) 2> /dev/null; then
    return 0
  fi
  if [ -e release.restoring ]; then echo restoring; else cat release.switching 2> /dev/null; fi
  return 5
}

# Unpacks the upload into release.new, beside what it replaces, and checks
# it: the upload against the digest deploy.sh verified ($1) before anything
# reads it, every file against its sums, the whole unit there, and its
# version ($2).
host_stage() {
  cd /var/lib/mpamm || return 1
  [ "$(cat release.switching 2> /dev/null)" = "staging $2" ] || { echo "the deploy of $2 doesn't hold the host" >&2; return 1; }
  if [ "$(sha256sum < release.upload | cut -d' ' -f1)" != "$1" ]; then
    echo "the upload isn't the bundle deploy.sh verified: refused before unpacking it" >&2
    return 1
  fi
  rm -rf release.new && mkdir release.new || return 1
  if tar -xzf release.upload -C release.new --strip-components=1 \
    && (cd release.new && sha256sum --quiet --strict -c SHA256SUMS) \
    && (cd release.new && for f in $unit web/dist/index.html; do [ -e "$f" ] || exit 1; done) \
    && grep -qx "version=$2" release.new/RELEASE; then
    rm -f release.upload
    echo "staged $2" > release.switching.new && mv -f release.switching.new release.switching
    return
  fi
  echo "the bundle isn't a whole $2 matching its SHA256SUMS" >&2
  return 1
}

# Puts the staged $1 live, keeping the set it replaces as the slot, and
# holds the host for its gate: `checking $1 $2`, $2 what the set before
# answered.
host_switch() {
  set -euo pipefail
  cd /var/lib/mpamm
  local f
  [ "$(cat release.switching 2> /dev/null)" = "staged $1" ] && [ -d release.new ] || { echo "nothing staged" >&2; exit 1; }
  echo "linking $1" > release.switching.new
  mv -f release.switching.new release.switching
  for f in $unit; do
    if [ -e "$f" ]; then ln -f "$f" "$f.prev"; else rm -f "$f.prev"; fi
  done
  rm -rf web/dist.prev
  echo "moving $1" > release.switching.new
  mv -f release.switching.new release.switching
  mkdir -p bin web
  for f in $unit; do mv -f "release.new/$f" "$f"; done
  if [ -d web/dist ]; then mv web/dist web/dist.prev; fi
  mv release.new/web/dist web/dist
  find web/dist -type f -exec touch -d "@$(date +%s)" {} +
  rm -rf release.new
  echo "checking $1 $2" > release.switching.new
  mv -f release.switching.new release.switching
}

# Lets go of the host where the deploy of $1 holds it in phase $2 (or $3),
# with what it uploaded and staged. Exits 6, changing nothing, when that
# deploy doesn't hold it there: something took the host from it, such as a
# --rollback, finished or part way.
host_unlock() {
  cd /var/lib/mpamm || return 1
  local phase='' v='' rest=''
  if [ -e release.switching ]; then read -r phase v rest < release.switching; fi
  if [ -e release.restoring ] || [ "$v" != "$1" ] || { [ "$phase" != "$2" ] && [ "$phase" != "${3:-}" ]; }; then
    return 6
  fi
  rm -rf release.upload release.new release.switching.new && rm -f release.switching
}

# Finishes a rollback that was cut off, undoes a deploy that holds the host,
# or puts the slot back, and uses the slot up. Prints the version then on
# disk (nothing: the set from before the first release), also when it exits
# 3: nothing to roll back to, letting go of the host. Exits 4 when the
# deploy it undoes changed no live file (a slot it linked part way mixes two
# sets, so it goes).
host_restore() {
  set -euo pipefail
  cd /var/lib/mpamm
  local f phase='' v='' rest=''
  if [ ! -e release.restoring ]; then
    if [ -e release.switching ]; then read -r phase v rest < release.switching; fi
    # `moving` with nothing moved yet changed no live file either.
    if [ "$phase" = moving ] && [ ! -e web/dist.prev ]; then
      phase=linking
      for f in $unit web/dist; do [ -e "release.new/$f" ] || phase=moving; done
    fi
    case $phase in
      staging | staged | linking)
        if [ "$phase" = linking ]; then
          for f in $unit; do rm -f "$f.prev"; done
          rm -rf web/dist.prev
        fi
        rm -rf release.upload release.new release.switching.new
        rm -f release.switching
        echo "the deploy of $v stopped before it changed a live file: nothing to put back" >&2
        exit 4
        ;;
    esac
    # A finished switch (`checking`) goes back from the slot as any live set
    # does; with no slot, it lets go of the host, having nothing to put back.
    if [ "$phase" != moving ] && { [ ! -e RELEASE ] || [ ! -e bin/mpamm.prev ]; }; then
      rm -f release.switching
      sed -n 's/^version=//p' RELEASE 2> /dev/null || true
      exit 3
    fi
    # What goes when the set going back lacked it: files with no slot, and
    # the dashboard when it had none.
    {
      for f in $unit; do [ -e "$f.prev" ] || echo "$f"; done
      if [ ! -e web/dist.prev ] && [ ! -e release.new/web/dist ]; then echo web/dist; fi
    } > release.restoring.new
    mv -f release.restoring.new release.restoring
  fi
  for f in $unit; do
    if grep -qxF "$f" release.restoring; then
      rm -f "$f"
    elif [ "$f" -ef "$f.prev" ]; then
      rm -f "$f.prev"
    elif [ -e "$f.prev" ]; then
      mv -f "$f.prev" "$f"
    fi
  done
  if grep -qxF web/dist release.restoring; then
    rm -rf web/dist
  elif [ -d web/dist.prev ]; then
    rm -rf web/dist
    mv web/dist.prev web/dist
  fi
  if [ -d web/dist ]; then find web/dist -type f -exec touch -d "@$(date +%s)" {} +; fi
  rm -rf release.new release.switching.new
  # The phase goes first: the list alone only finishes this rollback, but a
  # phase alone would start another from the slot this one used up.
  rm -f release.switching
  rm -f release.restoring
  sed -n 's/^version=//p' RELEASE 2> /dev/null || true
}

# ── Here ───────────────────────────────────────────────────────────────────

# Runs one of the host_* functions on the host as mpamm, with its arguments,
# holding release.lock: no two steps interleave, and the lock dies with the
# step.
host_run() {
  { declare -p unit; declare -f "$1"; printf '%q ' "$@"; echo; } \
    | ssh "$host" 'sudo -u mpamm flock -w 60 /var/lib/mpamm/release.lock bash -s'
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

# Downloads release asset $1 into $tmp from its public URL. Each attempt
# resumes where the one before stopped (curl's own --retry starts over), an
# attempt that stalls under 1 KB/s for a minute is cut, and five in a row
# that get nothing give up.
fetch() {
  local url size have=0 got stuck=0 meter=-sS
  url=$(jq -r --arg f "$1" '.assets[] | select(.name == $f) | .url' <<< "$rel")
  size=$(jq -r --arg f "$1" '.assets[] | select(.name == $f) | .size' <<< "$rel")
  [[ -n $url ]] || { echo "$version has no $1" >&2; return 1; }
  [[ ! -t 2 ]] || meter=-#
  while ((have < size)); do
    ((have == 0)) || echo "$1: $((have * 100 / size))% so far, resuming" >&2
    curl "$meter" -fL -C - --connect-timeout 30 --speed-limit 1024 --speed-time 60 -o "$tmp/$1" "$url" || true
    got=$(wc -c 2> /dev/null < "$tmp/$1" || echo 0)
    if ((got > have)); then
      have=$got stuck=0
    elif ((++stuck < 5)); then
      sleep $((stuck * 5))
    else
      return 1
    fi
  done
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
  # The depth stream gives a new viewer the last curve at once, so the
  # public checks can pass a release that lost the ring after one pass: it
  # must still pass here.
  until check_local "$1"; do
    ((SECONDS < deadline)) || { echo "not healthy after ${timeout}s, after its public checks: $seen" >&2; return 1; }
    sleep 2
  done
  echo "$host, after them: $seen"
}

# Restarts the unit and gates $version: lets go of the host once it passes,
# or puts the set before it back and checks that.
finish() {
  local rc=0 restored
  if restart_and_check "$version"; then
    mine=''
    host_run host_unlock "$version" checking || rc=$?
    if ((rc == 6)); then
      echo "$version passed its checks, but something took $host from this deploy before it let go (most likely a --rollback), so $version may not be live" >&2
      exit 1
    fi
    ((rc == 0)) || { echo "$version passed its checks on $host but still holds it: run this again, which checks it again" >&2; exit 1; }
    echo "$version is live on $host"
    exit 0
  fi
  echo "$version failed its checks: putting back the set before it" >&2
  restored=$(host_run host_restore) || rc=$?
  if ((rc == 3)); then
    mine=''
    echo "nothing to roll back to: nothing ran on $host before $version" >&2
    exit 1
  fi
  ((rc == 0)) || exit 1
  mine=''
  if restart_and_check "${restored:-none}"; then
    echo "${restored:-the set from before the first release} restored, and healthy" >&2
  else
    echo "${restored:-the set from before the first release} restored, not healthy either" >&2
  fi
  exit 1
}

# Refuses the deploy while something holds the host: $1, as host_state or
# host_lock reports it.
refuse_held() {
  local p v
  read -r p v _ <<< "$1"
  case $p in
    restoring) echo "a rollback on $host stopped part way: finish it with $rollback" ;;
    staging | staged) echo "a deploy of $v holds $host ($p, no live file changed): if it stopped, let go of it with $rollback" ;;
    checking) echo "a deploy of $v holds $host (checking): if it stopped, check it again with service/scripts/deploy.sh $host $v, or put back the set before it with $rollback" ;;
    *) echo "a deploy of ${v:-another release} holds $host${p:+ ($p)}: if it stopped, put back the set before it with $rollback" ;;
  esac >&2
  exit 1
}

state=$(host_run host_state)
live=$(sed -n 's/^live=//p' <<< "$state")
live_node=$(sed -n 's/^node=//p' <<< "$state")
held=$(sed -n 's/^held=//p' <<< "$state")
rollback="service/scripts/deploy.sh $host --rollback"

if [[ $arg == --rollback ]]; then
  rc=0
  restored=$(host_run host_restore) || rc=$?
  ((rc != 4)) || exit 0
  read_before
  if ((rc == 3)); then
    # Nothing to put back, but a rollback that never restarted left the set
    # it put back on disk (host_restore names it, as it is now) while the
    # one it replaced runs, or the unit down.
    if [[ -n $code && $ran == "${restored:-none}" ]]; then
      echo "nothing to roll back to on $host: a rollback used the slot, or no release deploy ran there" >&2
      exit 1
    fi
    if [[ -n $code ]]; then
      echo "$host runs $ran, but ${restored:-the set from before the first release} is on disk: restarting it" >&2
    else
      echo "$host doesn't answer, and ${restored:-the set from before the first release} is on disk: restarting it" >&2
    fi
  elif ((rc != 0)); then
    echo "the rollback on $host failed, perhaps part way: run $rollback again" >&2
    exit 1
  else
    echo "rolled back to ${restored:-the set from before the first release} on $host"
  fi
  restart_and_check "${restored:-none}" || { echo "rolled back, but not healthy" >&2; exit 1; }
  exit 0
fi

version=$arg
tmp='' mine=''
# A deploy that stops lets go of the host before its switch (mine=staging),
# and from the switch on (mine=switch) leaves it to --rollback.
cleanup() {
  local rc=$?
  if [[ -n $tmp ]]; then rm -rf "$tmp"; fi
  ((rc != 0)) || return 0
  if [[ $mine == staging ]]; then
    # 6: a --rollback let go of it already, which changes nothing live either
    if host_run host_unlock "$version" staging staged || (($? == 6)); then
      echo "nothing on $host changed" >&2
    else
      echo "$host may still be held for $version: let go of it with $rollback, which changes nothing live" >&2
    fi
  elif [[ $mine == switch ]]; then
    echo "$host may hold $version, whole or in part, unchecked: put back the set before it with $rollback" >&2
  fi
}
trap cleanup EXIT
case $held in
  '') ;;
  "checking $version "*)
    mine=switch before=${held##* }
    echo "$version is in place on $host, but its checks never passed: checking it again"
    finish
    ;;
  *) refuse_held "$held" ;;
esac
# A service that doesn't answer is no reason to wait: a release that fails
# at boot must stay replaceable.
if probe && [[ $ran != "${live:-none}" ]]; then
  echo "$host runs $ran, but ${live:-the set from before the first release} is on disk: a rollback stopped before its restart. Finish it with $rollback" >&2
  exit 1
fi
[[ $version != "$live" ]] || { echo "$version is live on $host already" >&2; exit 1; }
rel=$(gh release view "$version" -R "$repo" --json isDraft,assets)
[[ $(jq -r .isDraft <<< "$rel") == false ]] || { echo "$version is a draft: release.sh waits for its run to publish it" >&2; exit 1; }
bundle=$(jq -r --arg p "mpamm-$version-node-" '.assets[].name | select(startswith($p) and endswith(".tar.gz"))' <<< "$rel")
[[ -n $bundle && $bundle != *$'\n'* ]] || { echo "$version has no bundle to deploy" >&2; exit 1; }

tmp=$(mktemp -d)
for f in SHA256SUMS "$bundle"; do
  fetch "$f" || { echo "downloading $f stopped getting anywhere: nothing on $host changed; run this again" >&2; exit 1; }
done
(cd "$tmp" && shasum -a 256 -c SHA256SUMS > /dev/null) \
  || { echo "$bundle doesn't match SHA256SUMS: nothing on $host changed" >&2; exit 1; }
gh attestation verify "$tmp/$bundle" -R "$repo" --signer-workflow "$repo/.github/workflows/release.yml" \
  --source-ref "refs/tags/$version" --deny-self-hosted-runners > /dev/null \
  || { echo "$bundle has no attestation from release.yml on $version: nothing on $host changed" >&2; exit 1; }
node=${bundle#mpamm-"$version"-node-}
node=${node%.tar.gz}
echo "deploying $version ($bundle, verified) to $host; live: ${live:-the set from before the first release}"
if [[ -n $live_node && $node != "$live_node" ]]; then
  echo "warning: built for node $node, the live release for $live_node: deploy it once the node runs $node (docs/runbooks.md → Node upgrade)" >&2
fi

sum=$(shasum -a 256 < "$tmp/$bundle")
rc=0
holder=$(host_run host_lock "$version") || rc=$?
((rc != 5)) || refuse_held "$holder"
((rc == 0)) || exit 1
mine=staging
ssh "$host" "sudo -u mpamm sh -c 'umask 077 && cat > /var/lib/mpamm/release.upload'" < "$tmp/$bundle" \
  || { echo "the upload to $host failed" >&2; exit 1; }
host_run host_stage "${sum%% *}" "$version"
read_before
mine=switch
host_run host_switch "$version" "$before"
finish
