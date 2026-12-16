#!/usr/bin/env bash
set -euo pipefail

revision=${1:?Expected the verified main revision}
[[ "$revision" =~ ^[0-9a-f]{64}$ && $(git rev-parse HEAD) == "$revision" ]]
test -s dist/catalog.json

index_dir=$(mktemp -d)
trap 'rm -f -- "$index_dir/index" "$index_dir/index.lock"; rmdir -- "$index_dir"' EXIT
export GIT_INDEX_FILE="$index_dir/index"

dist_ref=$(git ls-remote --heads origin refs/heads/dist)
parents=()
if [[ -n "$dist_ref" ]]; then
  parent=${dist_ref%%$'\t'*}
  git fetch --no-tags --depth=1 origin "$parent"
  git read-tree "$parent"
  parents=(-p "$parent")
else
  git read-tree --empty
fi

blob=$(git hash-object -w -- dist/catalog.json)
git update-index --add --cacheinfo "100644,$blob,catalog.json"
tree=$(git write-tree)

if [[ -n "$dist_ref" && $(git rev-parse "$parent^{tree}") == "$tree" && \
      $(git show -s --format='%(trailers:key=Source-Revision,valueonly,unfold)' "$parent") == "$revision" ]]; then
  published=$parent
else
  published=$(printf 'Publish verified catalog\n\nSource-Revision: %s\n' "$revision" | \
    git -c 'user.name=github-actions[bot]' -c 'user.email=41898282+github-actions[bot]@users.noreply.github.com' \
    commit-tree "$tree" "${parents[@]}")
fi

main_ref=$(git ls-remote --exit-code --heads origin refs/heads/main)
if [[ ${main_ref%%$'\t'*} != "$revision" ]]; then
  printf 'Verified revision %s is stale. Current origin/main is %s.\n' "$revision" "${main_ref%%$'\t'*}" >&2
  exit 1
fi

git -c credential.helper= \
  -c 'credential.helper=!f() { if test "$1" = get; then printf "username=x-access-token\npassword=%s\n" "$GH_TOKEN"; fi; }; f' \
  push --porcelain origin "$published:refs/heads/dist"
printf 'Published catalog.json blob %s to origin/dist commit %s from main revision %s.\n' "$blob" "$published" "$revision"
