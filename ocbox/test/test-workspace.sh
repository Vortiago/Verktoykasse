#!/usr/bin/env bash
# Two workers can change the same paths without sharing files or Git state.
source "$(dirname "$0")/fixture.sh"

head=$(git rev-parse HEAD)
old=$(git rev-parse HEAD^:removed-from-history)
echo staged > shared
git add shared
echo uncommitted > shared
echo private > untracked
before=$(git status --porcelain)

first=$(ocbox spawn 2>"$tmp/warning") || { cat "$tmp/warning" >&2; exit 1; }
grep -qi 'uncommitted' "$tmp/warning"
second=$(ocbox spawn)
a=$(jq -er .worker <<<"$first")
b=$(jq -er .worker <<<"$second")
[[ $a != "$b" ]]
for name in "$a" "$b"; do
  [[ $(podman exec "$name" git branch --show-current) == "ocfleet/${name#ocbox-}" ]]
done
ocbox list | jq -es --arg a "$a" --arg b "$b" 'map(.worker) | sort == ([$a,$b] | sort)' >/dev/null
ocbox list --threads | jq -es 'length == 2 and all(has("coordinator") and .coordinator == null)' >/dev/null

podman inspect "$a" | jq -e '.[0] | .Mounts == [] and .HostConfig.Privileged == false
  and .HostConfig.NetworkMode == "pasta" and .HostConfig.PidsLimit > 0' >/dev/null
podman exec "$a" bash -ec '
  [[ $PWD == /workspace && $(git rev-parse HEAD) == "$1" ]]
  [[ $(git rev-list --count HEAD) == 1 && -z $(git remote) ]]
  if git cat-file -e "$2" 2>/dev/null; then exit 1; fi
  [[ $(cat shared) == original && ! -e untracked && -z $(git status --porcelain) ]]
  echo changed > shared
  rm other
  git add -A
  git commit -qm "test: change the worker"
  touch "$HOME/worker-a" /tmp/opencode/worker-a
' bash "$head" "$old"
podman exec "$b" bash -ec '
  [[ $(git rev-parse HEAD) == "$1" && $(cat shared) == original && -e other ]]
  [[ -w /tmp/opencode && ! -e /tmp/opencode/worker-a ]]
  [[ ! -e $HOME/worker-a && -z $(git status --porcelain) ]]
' bash "$head"
[[ $(git rev-parse HEAD) == "$head" && $(git status --porcelain) == "$before" ]]
[[ $(cat shared) == uncommitted && $(git show :shared) == staged && -e other ]]

ocbox destroy "$a"
[[ ! -e $XDG_STATE_HOME/ocbox/$a ]]
if podman container exists "$a"; then exit 1; fi
podman exec "$b" test -f other
echo 'ok: two workers have private copies of committed HEAD and independent lifetimes'
