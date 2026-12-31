#!/usr/bin/env bash
# shellcheck disable=SC2154
# Exercise the real launcher with disposable container and worker API fixtures.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
export XDG_STATE_HOME="$tmp/state" XDG_CONFIG_HOME="$tmp/config" OPENCODE_SESSION_ID=ses_owner
unset OCBOX_CONFIG OCBOX_SESSION
mkdir -p "$XDG_STATE_HOME" "$XDG_CONFIG_HOME/ocbox/projects" "$tmp/project/.opencode"
cd "$tmp/project"
git init -q
echo 'FROM scratch' >.opencode/Containerfile
git add .opencode/Containerfile
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
model=fixture-provider/fixture#medium
custom_model=fixture-provider/team/echo#high
jq -n --arg directory "$PWD" '{$directory,draftPR:true}' \
  >"$XDG_CONFIG_HOME/ocbox/projects/Demo.json"

podman() {
  case $1 in
    info) echo 'true false' ;;
    create)
      local mode=''
      for arg; do
        if [[ $arg == --network=* ]]; then mode=$arg; fi
      done
      if [[ -f $record/route.json ]]; then [[ $mode == *--splice-only* ]]; else [[ $mode != *--splice-only* ]]; fi
      printf '%s' "$worker" | sha256sum | cut -d' ' -f1 >"$record/container"
      echo "$worker" >>"$XDG_STATE_HOME/created"
      ;;
    port) echo 127.0.0.1:4097 ;;
    inspect) echo running ;;
    cp) cp "$2/opencode.json" "$record/worker-config.json" ;;
    start|image|rm) ;;
    *) return 1 ;;
  esac
}
opencode() {
  [[ $1 == api && $2 == get ]]
  [[ $3 == /api/plugin\?* ]]
  echo '{"port":49152,"token":"fixture"}' >"$record/relay.json"
  echo '{"data":[{"id":"ocfleet-worker-proxy","state":{"status":"active"}}]}'
}
curl() {
  local route='' body='' method=GET
  while (($#)); do
    case $1 in
      http://127.0.0.1:49152/v1/model) route=host-model ;;
      http://127.0.0.1:4097/api/*) route=${1#*/api/} ;;
      --json) body=$2; shift ;;
      --request) method=$2; shift ;;
    esac
    shift
  done
  case $route in
    host-model)
      [[ $(cat) == 'header = "Authorization: Bearer fixture"' ]] || return 1
      echo model >>"$record/model-reads"
      if [[ -e $XDG_STATE_HOME/empty-inventory && ! -e $record/cold-read ]]; then
        touch "$record/cold-read"
        echo '{"retry":true}'
        return
      fi
      case $(jq -r .model "$record/route.json") in
        fixture-provider/fixture#medium|fixture-provider/team/echo#high)
          echo '{"path":"/chat/completions","limit":{"context":16000,"output":2000},"capabilities":{"tools":true,"input":["text"],"output":["text"]}}' ;;
        *) echo '{"error":"host model does not offer the requested effort"}' ;;
      esac ;;
    info) echo '{"version":"fixture"}' ;;
    model)
      jq -c '.model | capture("^(?<providerID>[^/]+)/(?<id>[^#]+)#(?<effort>.+)$")
        | {data:[{id,providerID,capabilities:{tools:true},variants:[{id:.effort}]}]}' "$record/worker-config.json" ;;
    session) jq -c '{data:(. + {id:"ses_worker"})}' <<<"$body" | tee "$record/native.json" ;;
    session/ses_worker)
      if [[ $method == PATCH ]]; then
        jq -c --argjson body "$body" '.data += $body' "$record/native.json" >"$record/native.tmp"
        mv "$record/native.tmp" "$record/native.json"
      fi
      cat "$record/native.json"
      ;;
    session/ses_worker/prompt)
      case $(jq -r .text <<<"$body") in
        'Coordinator follow-up') echo '{"data":{"sessionID":"ses_worker","id":"msg_coordinated"}}' ;;
        'Rejected follow-up') return 1 ;;
        *) echo '{"data":{"sessionID":"ses_worker","id":"msg_admitted"}}' ;;
      esac ;;
    *) return 1 ;;
  esac
}
flock() {
  # BusyBox exposes the inherited descriptor but lacks a timed wait.
  if [[ $1 == -w ]]; then shift 2; fi
  command flock "$@"
}
export -f podman opencode curl flock
launch() { bash "$here/ocbox.sh" "$@"; }
reject() {
  local reason=$1; shift
  if "$@" >"$tmp/out" 2>"$tmp/error"; then
    echo "unexpected success: $*" >&2
    exit 1
  fi
  grep -q "$reason" "$tmp/error"
}

default=$(OCBOX_TOOL_ADMISSION=1 launch spawn --project Demo --model "$model" --request-id default -- 'Work on the task')
worker=$(jq -r .worker <<<"$default")
dir="$XDG_STATE_HOME/ocbox/$worker"
jq -e '.allowWork' <<<"$default" >/dev/null
jq -e --arg worker "$worker" '
  .binding | .owner == "ses_owner" and .worker == $worker and .session == "ses_worker" and (.container | length == 64)
' "$dir/exchange.json" >/dev/null
jq -e '.assignment | .kind == "Assignment" and .text == "Work on the task" and .promptID == "msg_admitted"' \
  "$dir/exchange.json" >/dev/null
jq -e '.draftPR == false' "$dir/route.json" >/dev/null
jq -e '.data.permissions | any(.[]; .action == "skill" and .effect == "allow")' "$dir/native.json" >/dev/null
launch spawn --project Demo --model "$model" --allow-work --request-id default -- 'Work on the task' |
  jq -e --arg worker "$worker" '.reused and .worker == $worker' >/dev/null

ask=$(launch spawn --project Demo --model "$model" --ask-work --request-id ask -- 'Review the task')
worker=$(jq -r .worker <<<"$ask")
dir="$XDG_STATE_HOME/ocbox/$worker"
jq -e '.allowWork == false' <<<"$ask" >/dev/null
jq -e '.data.permissions[0].effect == "ask"' "$dir/native.json" >/dev/null
reject 'different work policy' launch spawn --project Demo --model "$model" --request-id ask -- 'Review the task'
[[ $(wc -l <"$XDG_STATE_HOME/created") == 2 ]]
reject 'owning OPENCODE_SESSION_ID' launch allow-work "$worker"
OCBOX_SESSION=ses_worker OPENCODE_SESSION_ID=ses_other reject 'different coordinator' launch allow-work "$worker"
OCBOX_SESSION=ses_other reject 'worker session' launch allow-work "$worker"
OCBOX_SESSION=ses_worker reject 'human-approved allow-work' launch sync-work "$worker"
cp "$dir/native.json" "$tmp/standard"
jq '.data.permissions += [{action:"skill",resource:"*",effect:"deny"}]' "$tmp/standard" >"$dir/native.json"
OCBOX_SESSION=ses_worker reject 'custom permissions' launch allow-work "$worker"
cp "$tmp/standard" "$dir/native.json"
OCBOX_SESSION=ses_worker launch allow-work "$worker" | jq -e '.session == "ses_worker" and .allowWork' >/dev/null
jq -e '.allowWork' "$dir/metadata.json" >/dev/null
jq -e '.draftPR == false' "$dir/route.json" >/dev/null
jq -e '.data.permissions | any(.[]; .action == "execute" and .effect == "allow") and
  any(.[]; .action == "ask_question" and .effect == "allow")' "$dir/native.json" >/dev/null
launch spawn --project Demo --model "$model" --ask-work --request-id ask -- 'Review the task' |
  jq -e --arg worker "$worker" '.reused and .worker == $worker and .allowWork and (.launchAllowWork == false)' >/dev/null
[[ $(wc -l <"$XDG_STATE_HOME/created") == 2 ]]

reject 'require --model' launch spawn --project Demo
draft=$(launch spawn --project Demo --model "$model" --allow-draft-pr)
jq -e '.draftPR == true' "$XDG_STATE_HOME/ocbox/$(jq -r .worker <<<"$draft")/route.json" >/dev/null
reject 'requires unattended work' launch spawn --project Demo --model "$model" --ask-work --allow-draft-pr
reject 'unknown project' launch spawn --project Unknown
reject 'requested effort' launch spawn --project Demo --model fixture-provider/team/echo#low
launch overview | jq -e '.projects == [{project:"Demo"}]' >/dev/null
[[ $(wc -l <"$XDG_STATE_HOME/created") == 3 ]]
touch "$XDG_STATE_HOME/empty-inventory"
custom=$(launch spawn --project Demo --model "$custom_model" --ask-work --request-id custom -- 'Check the custom model')
rm "$XDG_STATE_HOME/empty-inventory"
worker=$(jq -r .worker <<<"$custom")
dir="$XDG_STATE_HOME/ocbox/$worker"
[[ $(wc -l <"$dir/model-reads") == 2 ]]
jq -e --arg model "$custom_model" '.model == $model and (.allowWork == false)' <<<"$custom" >/dev/null
jq -e '.data.model == {providerID:"fixture-provider",id:"team/echo",variant:"high"}' "$dir/native.json" >/dev/null
jq -e '.providers["fixture-provider"] | .package == "@opencode/ai/providers/openai-compatible" and
  .settings == {apiKey:"fixture",baseURL:"http://127.0.0.1:49152/v1",transport:"http",encoding:"none"} and
  .models["team/echo"].variants == [{id:"high"}]' "$dir/worker-config.json" >/dev/null
jq -e '[.plugins[] | select(type=="object") | .options] | length == 2 and
  all(.[]; . == {model:"fixture-provider/team/echo",effort:"high"})' "$dir/worker-config.json" >/dev/null
OCBOX_SESSION=ses_worker launch allow-work "$worker" | jq -e '.allowWork' >/dev/null
launch spawn --project Demo --model "$custom_model" --ask-work --request-id custom -- 'Check the custom model' |
  jq -e --arg worker "$worker" '.reused and .worker == $worker and .allowWork' >/dev/null
OCBOX_SESSION=ses_worker launch send "$worker" 'Continue on the same model' |
  jq -e '.sessionID == "ses_worker" and .id == "msg_admitted"' >/dev/null
jq -e '.assignment.kind == "Recorded assignment" and .followUps == []' "$dir/exchange.json" >/dev/null
OCBOX_SESSION=ses_worker OCBOX_TOOL_ADMISSION=1 launch send "$worker" 'Coordinator follow-up' |
  jq -e '.sessionID == "ses_worker" and .id == "msg_coordinated"' >/dev/null
OCBOX_SESSION=ses_worker OCBOX_TOOL_ADMISSION=1 reject 'could not confirm follow-up admission' launch send "$worker" 'Rejected follow-up'
jq -e '.followUps | length == 1 and (.[0] | .text == "Coordinator follow-up" and .promptID == "msg_coordinated")' \
  "$dir/exchange.json" >/dev/null
jq -e --arg model "$custom_model" '.model == $model' "$dir/route.json" >/dev/null
profile="$XDG_CONFIG_HOME/ocbox/projects/Demo.json"
jq '.model = "legacy/ignored#low"' "$profile" >"$tmp/legacy"
mv "$tmp/legacy" "$profile"
launch spawn --project Demo --model "$model" | jq -e --arg model "$model" '.model == $model' >/dev/null
launch spawn --project Demo --model "$model" --request-id default -- 'Work on the task' | jq -e '.reused' >/dev/null
reject 'request ID already used' launch spawn --project Demo --model "$custom_model" --request-id default -- 'Work on the task'
export OCBOX_CONFIG="$tmp/provider.json"
echo '{"model":"openai/fixture#medium"}' >"$OCBOX_CONFIG"
dedicated=$(launch spawn)
jq -e '.allowWork == false' <<<"$dedicated" >/dev/null
OCBOX_SESSION=ses_worker reject 'restricted worker' launch allow-work "$(jq -r .worker <<<"$dedicated")"
reject 'restricted --project' launch spawn --allow-work
echo 'ok: two models on one profile, legacy model ignored, bounded readiness, immutable retries, work policy and draft approval'
