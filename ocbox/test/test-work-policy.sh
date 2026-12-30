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
model=openai/fixture#medium
jq -n --arg directory "$PWD" --arg model "$model" '{$directory,$model,draftPR:true}' \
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
  if [[ $3 == /api/model\?* ]]; then
    local path=${3#*=}
    printf -v path '%b' "${path//%/\\x}"
    local record=${path%/relay}
    echo model >>"$record/model-reads"
    if [[ -e $XDG_STATE_HOME/empty-inventory && ! -e $record/cold-read ]]; then
      touch "$record/cold-read"
      echo '{"data":[]}'
      return
    fi
    local package=@opencode/ai/providers/openai-compatible
    if [[ -e $XDG_STATE_HOME/unsupported-package ]]; then package=@opencode/ai/providers/anthropic-compatible; fi
    jq -c --arg package "$package" '.model | capture("^(?<providerID>[^/]+)/(?<id>[^#]+)#(?<effort>.+)$")
      | {data:[{id,providerID,enabled:true,limit:{context:16000,output:2000},
          $package,capabilities:{tools:true,input:["text"]},variants:[{id:.effort}]}]}' "$record/route.json"
    return
  fi
  echo '{"port":49152,"token":"fixture"}' >"$record/relay.json"
  echo '{"data":[{"id":"ocfleet-worker-proxy","state":{"status":"active"}}]}'
}
curl() {
  local route='' body='' method=GET
  while (($#)); do
    case $1 in
      http://127.0.0.1:4097/api/*) route=${1#*/api/} ;;
      --json) body=$2; shift ;;
      --request) method=$2; shift ;;
    esac
    shift
  done
  case $route in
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
    session/ses_worker/prompt) echo '{"data":{"sessionID":"ses_worker","id":"msg_admitted"}}' ;;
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

default=$(launch spawn --project Demo --model "$model" --request-id default -- 'Work on the task')
worker=$(jq -r .worker <<<"$default")
dir="$XDG_STATE_HOME/ocbox/$worker"
jq -e '.allowWork' <<<"$default" >/dev/null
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

draft=$(launch spawn --project Demo --allow-draft-pr)
jq -e '.draftPR == true' "$XDG_STATE_HOME/ocbox/$(jq -r .worker <<<"$draft")/route.json" >/dev/null
reject 'requires unattended work' launch spawn --project Demo --ask-work --allow-draft-pr
reject 'unknown project' launch spawn --project Unknown
custom_model=fixture-provider/team/echo#high
jq -n --arg directory "$PWD" --arg model "$custom_model" '{$directory,$model}' \
  >"$XDG_CONFIG_HOME/ocbox/projects/Custom.json"
reject 'approved model and effort' launch spawn --project Custom --model fixture-provider/team/echo#low
reject 'approved model and effort' launch spawn --project Custom --model openai/fixture#medium
launch overview | jq -e --arg model "$custom_model" '.projects | any(.project == "Custom" and .model == $model)' >/dev/null
touch "$XDG_STATE_HOME/unsupported-package"
reject 'supported protocol' launch spawn --project Custom --model "$custom_model"
[[ $(wc -l <"$XDG_STATE_HOME/created") == 3 ]]
rm "$XDG_STATE_HOME/unsupported-package"
touch "$XDG_STATE_HOME/empty-inventory"
custom=$(launch spawn --project Custom --model "$custom_model" --ask-work --request-id custom -- 'Check the custom model')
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
launch spawn --project Custom --model "$custom_model" --ask-work --request-id custom -- 'Check the custom model' |
  jq -e --arg worker "$worker" '.reused and .worker == $worker and .allowWork' >/dev/null
OCBOX_SESSION=ses_worker launch send "$worker" 'Continue on the same model' |
  jq -e '.sessionID == "ses_worker" and .id == "msg_admitted"' >/dev/null
jq -e --arg model "$custom_model" '.model == $model' "$dir/route.json" >/dev/null
export OCBOX_CONFIG="$tmp/provider.json"
echo '{"model":"openai/fixture#medium"}' >"$OCBOX_CONFIG"
dedicated=$(launch spawn)
jq -e '.allowWork == false' <<<"$dedicated" >/dev/null
OCBOX_SESSION=ses_worker reject 'restricted worker' launch allow-work "$(jq -r .worker <<<"$dedicated")"
reject 'restricted --project' launch spawn --allow-work
echo 'ok: restricted work defaults, opt-out, immutable retries, host upgrades, and separate draft approval'
