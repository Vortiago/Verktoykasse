#!/usr/bin/env bash
# Use the worker image and its post-commit hook without writing to GitHub.
source "$(dirname "$0")/fixture.sh"
export XDG_CONFIG_HOME="$tmp/config"
export test_remote="$here/remote.ts" upstream="$tmp/upstream.git"
git clone --bare -q . "$upstream"
mkdir -p "$XDG_CONFIG_HOME/ocbox/projects"
jq -n --arg directory "$PWD" '{$directory,model:"openai/fixture#medium",repository:"example/project",draftPR:true}' \
  >"$XDG_CONFIG_HOME/ocbox/projects/backup.json"

# Advertise a local fixture model in the seed before copying it into the container.
podman() {
  if [[ $1 == cp && -f ${2:-}/opencode.json ]]; then
    local config="$2/opencode.json"
    jq '.providers.openai.models.fixture = {name:"Offline fixture",capabilities:{tools:true},variants:[{id:"medium"}]}' \
      "$config" >"$config.tmp"
    mv "$config.tmp" "$config"
  fi
  command podman "$@"
}
export -f podman

# The launcher calls this in a child shell instead of contacting the signed-in service.
# shellcheck disable=SC2329
opencode() {
  local location
  location=$(jq -rn --arg path "$record/relay" '$path | @uri')
  if [[ $1 == api && $2 == get && $3 == "/api/model?location%5Bdirectory%5D=$location" ]]; then
    echo '{"data":[{"providerID":"openai","id":"fixture","enabled":true,"capabilities":{"tools":true,"input":["text"]},
      "limit":{"context":16000,"output":2000},"variants":[{"id":"medium"}]}]}'
    return
  fi
  [[ $1 == api && $2 == get && $3 == "/api/plugin?location%5Bdirectory%5D=$location" ]] || return 1
  if [[ ! -s $XDG_STATE_HOME/remote.pid ]]; then
    node "$test_remote" "$record" "$upstream" "$branch" >"$XDG_STATE_HOME/remote.log" 2>&1 &
    echo "$!" >"$XDG_STATE_HOME/remote.pid"
  fi
  if [[ -f $record/unavailable ]]; then
    echo '{"data":[{"id":"ocfleet-worker-proxy","state":{"status":"failed"}}]}'
  elif [[ ! -s $record/relay.json || -f $record/cold ]]; then
    rm -f "$record/cold"
    echo '{"data":[]}'
  else
    echo '{"data":[{"id":"ocfleet-worker-proxy","state":{"status":"active"}}]}'
    echo ready >>"$record/activations"
  fi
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
session=$(jq -er .session <<<"$launch")
url=$(jq -er .endpoint <<<"$launch")
record="$XDG_STATE_HOME/ocbox/$worker"
jq -e '.allowWork == true' <<<"$launch" >/dev/null
jq -e '.draftPR == false' "$record/route.json" >/dev/null
worker_api() {
  curl -qfsS --noproxy '*' --max-time 5 --config - "$url/api/session/$session$1" "${@:2}" \
    <<<"user = opencode:$(<"$record/password")"
}
for action in skill shell edit read grep glob external_directory execute; do
  worker_api /permission --json "$(jq -cn --arg action "$action" '{$action,resources:["opencode"]}')" |
    jq -e '.data.effect == "allow"' >/dev/null || { echo "expected automatic approval for $action" >&2; exit 1; }
done
worker_api /permission --json '{"action":"read","resources":[".env.local"]}' | jq -e '.data.effect == "deny"' >/dev/null
for action in question webfetch websearch unapproved_tool; do
  worker_api /permission --json "$(jq -cn --arg action "$action" '{$action,resources:["*"]}')" |
    jq -e '.data.effect == "deny"' >/dev/null || { echo "expected an immediate refusal for $action" >&2; exit 1; }
done
ocbox requests "$worker" | jq -e 'length == 0' >/dev/null
original=$(worker_api '' | jq -ec '.data.permissions')
previous=$(jq -nc '{permissions:(
  [{action:"*",resource:"*",effect:"ask"},{action:"read",resource:"*",effect:"allow"},{action:"read",resource:"*.env*",effect:"ask"}]
  + (["glob","grep","edit","shell","external_directory"] | map({action:.,resource:"*",effect:"allow"}))
)}')
worker_api '' --request PATCH --json "$previous"
worker_api /permission --json '{"action":"skill","resources":["opencode"]}' | jq -e '.data.effect == "ask"' >/dev/null
pending=$(ocbox requests "$worker" | jq -er '.[0].id')
ocbox sync-work "$worker" | jq -e --arg id "$session" '.session == $id and .allowWork' >/dev/null
[[ $(worker_api '' | jq -ec '.data.permissions') == "$original" ]]
ocbox requests "$worker" | jq -e --arg id "$pending" '.[0].id == $id' >/dev/null
ocbox reply "$worker" "$pending" reject >/dev/null
ocbox sync-work "$worker" >/dev/null
worker_api '' --request PATCH --json '{"permissions":[{"action":"skill","resource":"*","effect":"deny"}]}'
if ocbox sync-work "$worker" >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'custom permissions' "$tmp/error"
worker_api '' | jq -e '.data.permissions == [{action:"skill",resource:"*",effect:"deny"}]' >/dev/null
echo 'ok: routine work runs unattended, unsupported tools do not wait and custom restrictions survive an upgrade'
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

# Eviction leaves the old port on disk. A failed activation must not submit the prompt.
touch "$record/unavailable"
if ocbox send "$worker" 'Do not submit' >"$tmp/out" 2>"$tmp/error"; then
  echo 'expected the unavailable proxy to block the follow-up' >&2
  exit 1
fi
grep -q 'proxy' "$tmp/error"
worker_api /message | jq -e '.data | all(.type != "user")' >/dev/null
echo 'ok: a failed proxy leaves the thread untouched'

worker_api '' --request PATCH --json '{"permissions":[{"action":"skill","resource":"*","effect":"ask"}]}' >/dev/null
worker_api /permission --json '{"action":"skill","resources":["opencode"]}' | jq -e '.data.effect == "ask"' >/dev/null
permission=$(ocbox requests "$worker" | jq -er '.[0].id')
if ocbox reply "$worker" "$permission" once >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'proxy' "$tmp/error"
ocbox requests "$worker" | jq -e --arg id "$permission" '.[0].id == $id' >/dev/null
ocbox reply "$worker" "$permission" reject >/dev/null
ocbox requests "$worker" | jq -e '. == []' >/dev/null
rm "$record/unavailable"
echo 'ok: approval needs a working proxy but rejection remains available'

touch "$record/cold"
: >"$record/activations"
ocbox send "$worker" 'Continue' | jq -e --arg session "$session" '.sessionID == $session' >/dev/null
[[ $(<"$record/activations") == ready ]]
echo 'ok: the launcher waits for the thread proxy after an idle period'
