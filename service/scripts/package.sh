#!/usr/bin/env bash
# Packs a release bundle from what the release workflow built and checked
# (.github/workflows/release.yml): the three binaries (service/dist), the
# pinned Litestream (fetch-litestream.sh puts it there too), the dashboard
# (web/dist) and both settings files (service/deploy), laid out as they go
# under /var/lib/mpamm, with RELEASE (the version, the commit and the node
# release the SDK is pinned to) and SHA256SUMS (every other file's). Builds
# nothing.
#
#   service/scripts/package.sh <version> <out-dir>
#
# Writes <out-dir>/mpamm-<version>-node-<tag>.tar.gz and <out-dir>/SHA256SUMS
# (the tarball's), and prints the tarball's name. deploy.sh installs it.
set -euo pipefail

version=${1:?usage: package.sh <version> <out-dir>}
out=${2:?usage: package.sh <version> <out-dir>}
root=$(cd "$(dirname "$0")/../.." && pwd)
node=$(sed -n 's/^monad-event-ring = .*tag = "\([^"]*\)".*/\1/p' "$root/service/Cargo.toml")
[[ -n $node ]] || { echo "no monad-event-ring tag in service/Cargo.toml" >&2; exit 1; }
commit=${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}
name=mpamm-$version-node-$node

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
b=$work/$name
mkdir -p "$b/bin" "$b/web"
for f in mpamm mpamm-tools mpamm-reader litestream; do
  [[ -f $root/service/dist/$f ]] || { echo "no service/dist/$f" >&2; exit 1; }
  install -m 0755 "$root/service/dist/$f" "$b/bin/$f"
done
install -m 0644 "$root/service/deploy/mpamm.toml" "$root/service/deploy/litestream.yml" "$b/"
[[ -f $root/web/dist/index.html ]] || { echo "no dashboard build in web/dist" >&2; exit 1; }
cp -R "$root/web/dist" "$b/web/dist"
printf 'version=%s\ncommit=%s\nnode=%s\n' "$version" "$commit" "$node" > "$b/RELEASE"
(cd "$b" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sed 's|  \./|  |' > "$work/sums" \
  && mv "$work/sums" SHA256SUMS)

mkdir -p "$out"
tar --sort=name --owner=0 --group=0 --numeric-owner -C "$work" -czf "$out/$name.tar.gz" "$name"
(cd "$out" && sha256sum "$name.tar.gz" > SHA256SUMS)
echo "$name.tar.gz"
