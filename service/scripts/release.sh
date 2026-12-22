#!/usr/bin/env bash
# Cuts a release of the service (docs/deploy.md → Releases): tags a pushed
# commit and pushes the tag, which starts .github/workflows/release.yml (CI's
# checks, the bundle, its sums and attestation, the GitHub Release), waits for
# that run, and prints the release's URL. Nothing is built here.
#
#   service/scripts/release.sh v2.0.0             # HEAD: pushed, and not behind its upstream
#   service/scripts/release.sh v2.0.0 <commit>    # another pushed commit
#
# Needs git that can push tags to origin and gh signed in to the repository.
# Run it again with the same version to wait for a run it lost track of: a
# tag already on that commit is kept. Only vMAJOR.MINOR.PATCH: a pre-release
# suffix would publish as the latest release.
set -euo pipefail

usage='usage: release.sh vMAJOR.MINOR.PATCH [commit]'
version=${1:?$usage}
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "$version is not a release version ($usage)" >&2; exit 2; }
cd "$(dirname "$0")/../.."

git fetch --quiet origin
commit=$(git rev-parse --verify "${2:-HEAD}^{commit}")
# A tag push publishes the commit it names: only one already on origin
# (a commit on another remote alone would go up with the tag).
on=$(git branch -r --contains "$commit" --list 'origin/*' | sed 's/^ *//' | grep -v ' -> ' | tr '\n' ' ' || true)
[[ -n $on ]] || { echo "$commit is on no branch of origin: push it first" >&2; exit 1; }
if [[ -z ${2:-} ]] && upstream=$(git rev-parse --verify --quiet '@{upstream}'); then
  behind=$(git rev-list --count "HEAD..$upstream")
  ((behind == 0)) || { echo "HEAD is $behind commit(s) behind $(git rev-parse --abbrev-ref '@{upstream}'): pull first" >&2; exit 1; }
fi
git cat-file -e "$commit:.github/workflows/release.yml" 2>/dev/null \
  || { echo "$commit has no .github/workflows/release.yml: nothing would build it" >&2; exit 1; }
node=$(git show "$commit:service/Cargo.toml" | sed -n 's/^monad-event-ring = .*tag = "\([^"]*\)".*/\1/p')

# The release runs tag pushes started on the commit, newest first: their
# head branch is the tag's name.
runs() {
  gh run list --workflow release.yml --branch "$version" --commit "$commit" --event push \
    --json databaseId --jq '.[].databaseId'
}

# The commit an existing tag names (an annotated tag's peeled line first).
tagged=$(git ls-remote origin "refs/tags/$version" "refs/tags/$version^{}" | awk -v t="refs/tags/$version" '
  $2 == t "^{}" { peeled = $1 } $2 == t { plain = $1 } END { print peeled ? peeled : plain }')
known=
if [[ -n $tagged ]]; then
  [[ $tagged == "$commit" ]] || { echo "$version is on origin already, at $tagged" >&2; exit 1; }
  echo "$version is on origin already, at $commit: waiting for its run"
else
  echo "releasing $version: $(git log -1 --format='%h %s' "$commit")"
  echo "  on ${on% }; for node $node"
  if git rev-parse --verify --quiet "refs/tags/$version" > /dev/null; then
    [[ $(git rev-parse "refs/tags/$version^{commit}") == "$commit" ]] \
      || { echo "a local tag $version names another commit: delete it (git tag -d $version)" >&2; exit 1; }
  else
    git tag -a "$version" -m "mpamm $version" "$commit"
  fi
  # A tag deleted and pushed again keeps its earlier runs, which GitHub lists
  # until the push's own run appears: that one is waited for.
  known=$(runs | tr '\n' ' ')
  git push --quiet origin "refs/tags/$version"
fi

run=
for _ in $(seq 60); do
  for id in $(runs); do
    [[ " $known " == *" $id "* ]] || { run=$id; break; }
  done
  [[ -n $run ]] && break
  sleep 5
done
[[ -n $run ]] || { echo "no release run started for $version in 5 minutes: see the repository's Actions tab" >&2; exit 1; }
url=$(gh run view "$run" --json url --jq .url)
echo "building: $url"
if ! gh run watch "$run" --exit-status --compact --interval 30; then
  if [[ $(gh release view "$version" --json isDraft --jq .isDraft 2> /dev/null || true) == false ]]; then
    echo "the release run failed after it published $version: $url" >&2
    gh release view "$version" --json url --jq .url
    exit 0
  fi
  echo "the release run failed, so nothing was published: $url" >&2
  echo "a step that flaked: gh run rerun $run --failed, then run this again to wait for it" >&2
  echo "otherwise fix it and release the next version (or, as an admin, delete the tag and run this again)" >&2
  exit 1
fi
[[ $(gh release view "$version" --json isDraft --jq .isDraft) == false ]] \
  || { echo "the run passed but $version is still a draft: $url" >&2; exit 1; }
gh release view "$version" --json url --jq .url
