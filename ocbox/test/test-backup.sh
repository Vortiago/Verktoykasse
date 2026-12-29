#!/usr/bin/env bash
# Use the worker image and its post-commit hook without writing to GitHub.
source "$(dirname "$0")/fixture.sh"
export XDG_CONFIG_HOME="$tmp/config"
export test_remote="$here/remote.ts" upstream="$tmp/upstream.git"
git clone --bare -q . "$upstream"
mkdir -p "$XDG_CONFIG_HOME/ocbox/projects"
jq -n --arg directory "$PWD" '{$directory,model:"openai/gpt-6.2-sol#medium",repository:"example/project"}' \
  >"$XDG_CONFIG_HOME/ocbox/projects/backup.json"

# The launcher calls this in a child shell instead of contacting the signed-in service.
# shellcheck disable=SC2329
opencode() {
  # shellcheck disable=SC2154
  node "$test_remote" "$record" "$upstream" "$branch" >"$XDG_STATE_HOME/remote.log" 2>&1 &
  echo "$!" >"$XDG_STATE_HOME/remote.pid"
}
export -f opencode
stop_remote() {
  if [[ -f $XDG_STATE_HOME/remote.pid ]]; then kill "$(<"$XDG_STATE_HOME/remote.pid")" || true; fi
  cleanup
}
trap stop_remote EXIT
launch=$(ocbox spawn --project backup) || { cat "$XDG_STATE_HOME/remote.log" >&2; exit 1; }
worker=$(jq -er .worker <<<"$launch")
branch=$(jq -er .branch <<<"$launch")
[[ $(podman exec "$worker" git rev-list --count HEAD) == 1 ]]
for change in first second; do
  podman exec "$worker" bash -ec 'echo "$1" >shared
    git commit -qam "test: $1 backup"' bash "$change"
  head=$(podman exec "$worker" git rev-parse HEAD)
  [[ $(git --git-dir="$upstream" rev-parse "$branch") == "$head" ]]
  [[ $(podman exec "$worker" git rev-parse '@{upstream}') == "$head" ]]
done
podman exec "$worker" git pull --quiet --ff-only
[[ $(git --git-dir="$upstream" rev-parse main) == "$(git rev-parse HEAD)" && $(cat shared) == original ]]
echo 'ok: each commit from the shallow worker reaches only its assigned upstream branch'
