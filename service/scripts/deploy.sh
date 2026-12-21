#!/usr/bin/env bash
# Deploys a built binary to the node host as the one thing mpamm.service runs
# (/var/lib/mpamm/bin/mpamm), with its settings (service/deploy/mpamm.toml and
# litestream.yml), the dashboard it serves (web/dist) and the operator tools
# (dist/mpamm-tools), restarts the unit, waits for the service to report
# healthy, and puts the previous set back if it doesn't. They go back together:
# an older binary can refuse a newer settings file (unknown keys stop it at
# boot), and the dashboard must match the API it talks to.
#
#   npm run build && service/scripts/build-linux.sh
#   service/scripts/deploy.sh <ssh-host> [binary]          # default binary: dist/mpamm
#   service/scripts/deploy.sh <ssh-host> --rollback        # back to the previous set
#
# WEB=none deploys without touching the dashboard. A web/dist older than the
# web or shared sources is refused (rebuild it, or FORCE_WEB=1).
#
# HEALTH picks the check: `service` (the default: the unit active and GET
# /api/health answering on the service's local port, PORT, default 8787) or
# `reader` (mpamm-reader's health.json). TIMEOUT is how long the new
# binary has to become healthy (default 60 s).
#
# Needs only what the host grants the deploying user: running commands as
# `mpamm`, and start/stop/restart of mpamm.service. Never builds on the host.
set -euo pipefail

host=${1:?usage: deploy.sh <ssh-host> [binary|--rollback]}
arg=${2:-}
health=${HEALTH:-service}
port=${PORT:-8787}
timeout=${TIMEOUT:-60}
bin=/var/lib/mpamm/bin/mpamm

check_health() {
  case "$health" in
    reader)
      # health.json is rewritten every second while the reader runs.
      ssh "$host" "sudo -u mpamm python3 -c '
import json, time, sys
h = json.load(open(\"/var/lib/mpamm/reader/health.json\"))
fresh = time.time() - h[\"at_unix\"] < 5
sys.exit(0 if fresh and h[\"status\"] in (\"ok\", \"repairing\") else 1)
'" 2>/dev/null
      ;;
    service)
      # The unit must be the one answering: another process on the port
      # (a hand-started run) would pass the check for a unit that failed.
      ssh "$host" "systemctl is-active --quiet mpamm.service && curl -fsS --max-time 2 http://127.0.0.1:$port/api/health >/dev/null" 2>/dev/null
      ;;
    *) echo "unknown HEALTH=$health" >&2; exit 2 ;;
  esac
}

wait_healthy() {
  local deadline=$((SECONDS + timeout))
  sleep 3
  until check_health; do
    if ((SECONDS >= deadline)); then return 1; fi
    sleep 2
  done
}

restart() {
  ssh "$host" 'sudo systemctl restart mpamm.service'
}

# The files a deploy replaces, relative to /var/lib/mpamm; each keeps a .prev.
# The dashboard (web/dist, a directory) keeps web/dist.prev the same way.
files="bin/mpamm mpamm.toml litestream.yml"
tools_src=$(dirname "$0")/../dist/mpamm-tools
[[ -x "$tools_src" ]] && files="$files bin/mpamm-tools"

# Puts the previous binary back, with the settings, tools and dashboard
# deployed with it.
restore_prev() {
  ssh "$host" "cd /var/lib/mpamm && for f in bin/mpamm mpamm.toml litestream.yml bin/mpamm-tools; do \
    if sudo -u mpamm test -e \$f.prev; then sudo -u mpamm mv -f \$f.prev \$f; fi; done \
    && if sudo -u mpamm test -d web/dist.prev; then sudo -u mpamm rm -rf web/dist && sudo -u mpamm mv web/dist.prev web/dist; fi"
}

if [[ "$arg" == "--rollback" ]]; then
  ssh "$host" "sudo -u mpamm test -x $bin.prev" || { echo "no previous binary on $host" >&2; exit 1; }
  restore_prev
  restart
  wait_healthy && echo "rolled back; healthy" || { echo "rolled back, but not healthy after ${timeout}s" >&2; exit 1; }
  exit 0
fi

src=${arg:-$(dirname "$0")/../dist/mpamm}
[[ -x "$src" ]] || { echo "no executable at $src (build with service/scripts/build-linux.sh)" >&2; exit 1; }
sum=$(shasum -a 256 "$src" | cut -c1-12)
tmp=/tmp/mpamm-deploy-$sum

root=$(cd "$(dirname "$0")/../.." && pwd)
web=${WEB:-$root/web/dist}
if [[ "$web" != none ]]; then
  [[ -f "$web/index.html" ]] || { echo "no dashboard build at $web (npm run build, or WEB=none)" >&2; exit 1; }
  # -quit, not `| head -1`: a find that head stops reading dies of SIGPIPE,
  # and under pipefail that ends this script with 141 and no message.
  newer=$(find "$root/web/src" "$root/web/index.html" "$root/web/public" "$root/shared/src" -type f -newer "$web/index.html" -print -quit 2>/dev/null)
  if [[ -n "$newer" && -z "${FORCE_WEB:-}" ]]; then
    echo "web/dist is older than ${newer#"$root"/} (npm run build, or FORCE_WEB=1)" >&2; exit 1
  fi
fi

echo "deploying $(basename "$src") ($sum) to $host"
scp -q "$src" "$host:$tmp"
[[ -x "$tools_src" ]] && scp -q "$tools_src" "$host:$tmp.tools"
if [[ "$web" != none ]]; then
  # No macOS metadata: AppleDouble `._*` files would be served as pages.
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --exclude='._*' --exclude=.DS_Store \
    -C "$web" -czf - . | ssh "$host" "cat > $tmp.web.tgz"
fi
# Settings travel with the binary (no secrets): Litestream's config always.
scp -q "$(dirname "$0")/../deploy/mpamm.toml" "$host:$tmp.toml"
scp -q "$(dirname "$0")/../deploy/litestream.yml" "$host:$tmp.litestream.yml"
# Litestream's pinned binary (scripts/fetch-litestream.sh) when fetched and not
# already on the host; it isn't rolled back (the config names no version).
ls_bin=$(dirname "$0")/../dist/litestream
if [[ -x "$ls_bin" ]]; then
  want=$(shasum -a 256 "$ls_bin" | cut -d' ' -f1)
  have=$(ssh "$host" "sudo -u mpamm sha256sum /var/lib/mpamm/bin/litestream 2>/dev/null | cut -d' ' -f1" || true)
  if [[ "$want" != "$have" ]]; then
    scp -q "$ls_bin" "$host:$tmp.litestream"
    ssh "$host" "sudo -u mpamm install -D -m 0755 $tmp.litestream /var/lib/mpamm/bin/litestream && rm -f $tmp.litestream"
  fi
fi
# Staged as .new, the current files copied to .prev, then each moved in place.
ssh "$host" "cd /var/lib/mpamm \
  && sudo -u mpamm install -D -m 0755 $tmp bin/mpamm.new \
  && sudo -u mpamm install -m 0644 $tmp.toml mpamm.toml.new \
  && sudo -u mpamm install -m 0644 $tmp.litestream.yml litestream.yml.new \
  && { test ! -e $tmp.tools || sudo -u mpamm install -m 0755 $tmp.tools bin/mpamm-tools.new; } \
  && { test ! -e $tmp.web.tgz || { sudo -u mpamm rm -rf web/dist.new && sudo -u mpamm mkdir -p web/dist.new \
       && sudo -u mpamm tar --warning=no-unknown-keyword -xzf $tmp.web.tgz -C web/dist.new; }; } \
  && rm -f $tmp $tmp.toml $tmp.litestream.yml $tmp.tools $tmp.web.tgz \
  && for f in $files; do if sudo -u mpamm test -e \$f; then sudo -u mpamm cp -f \$f \$f.prev; fi; done \
  && for f in $files; do sudo -u mpamm mv -f \$f.new \$f; done \
  && if sudo -u mpamm test -d web/dist.new; then sudo -u mpamm rm -rf web/dist.prev \
       && { ! sudo -u mpamm test -d web/dist || sudo -u mpamm mv web/dist web/dist.prev; } \
       && sudo -u mpamm mv web/dist.new web/dist; fi"
restart
if wait_healthy; then
  echo "healthy on $host"
else
  echo "not healthy after ${timeout}s; rolling back" >&2
  if ssh "$host" "sudo -u mpamm test -x $bin.prev"; then
    restore_prev
    restart
    wait_healthy && echo "previous binary restored and healthy" >&2 || echo "previous binary restored, not healthy either" >&2
  fi
  exit 1
fi
