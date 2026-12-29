#!/usr/bin/env bash
# Run a project-specific OpenCode session in a fresh rootless Podman container.
set -euo pipefail
umask 077
here=$(dirname "$(readlink -f "$0")")
state=${XDG_STATE_HOME:-$HOME/.local/state}/ocbox

usage() {
  cat <<'USAGE'
Usage: bash ocbox.sh build | spawn [TASK] | list [--threads]
       bash ocbox.sh monitor COORDINATOR_SESSION
       bash ocbox.sh messages WORKER COORDINATOR_SESSION WORKER_SESSION [CURSOR]
       bash ocbox.sh send WORKER TASK | result WORKER | destroy WORKER

Run build and spawn in a Git project with a reviewed .opencode/Containerfile.
Set OCBOX_CONFIG to a dedicated OpenCode JSON file with a model before
spawning a worker that needs to receive prompts.
Every worker loads the task and summary sidecars. Both use the selected model.
USAGE
}

fail() {
  echo "ocbox: $*" >&2
  exit 1
}

require_rootless() {
  [[ $(podman info --format '{{.Host.Security.Rootless}} {{.Host.ServiceIsRemote}}') == 'true false' ]] ||
    fail 'expected local rootless Podman'
}

select_project() {
  local hash trees
  project=$(git rev-parse --show-toplevel)
  recipe="$project/.opencode/Containerfile"
  [[ -f $recipe && ! -L $recipe ]] || fail "expected a project Containerfile at $recipe"
  toolbox=$(git -C "$here/.." rev-parse --verify HEAD)
  trees=$(git -C "$here/.." rev-parse "$toolbox:tasklist-sidecar" "$toolbox:summary-sidecar")
  hash=$({ echo "$trees"; cat "$here/image/Containerfile" "$here/image/ocbox-start" "$recipe"; } | sha256sum)
  image="localhost/ocbox-project:${hash%% *}"
}

build() (
  local context
  context=$(mktemp -d)
  trap 'rm -r -- "$context"' EXIT
  mkdir "$context/base" "$context/empty"
  # Only the committed sidecars enter the base image. The project recipe still gets an empty context.
  git -C "$here/.." archive "$toolbox" tasklist-sidecar summary-sidecar | tar -xf - -C "$context/base"
  cp "$here/image/"{Containerfile,ocbox-start} "$context/base/"
  podman build -q --http-proxy=false --pull=missing -t localhost/ocbox-base:1 "$context/base" >/dev/null
  podman build -q --http-proxy=false --pull=never -t "$image" -f - "$context/empty" <"$recipe" >/dev/null
  echo "$image"
)

worker_provider() {
  if [[ -z ${OCBOX_CONFIG:-} ]]; then
    echo '{}'
    return
  fi
  jq -se '
    select(length == 1) | .[0]
    | (.model | strings | capture("^(?<provider>[^/[:space:]]+)/[^[:space:]#]+$").provider) as $provider
    | {model, providers: ((.providers // {}) | with_entries(select(.key == $provider)))}
  ' <"$OCBOX_CONFIG" || fail 'expected a provider/model in OCBOX_CONFIG'
}

worker_config() {
  local target=$1
  worker_provider | jq -e '
    (if .model then {model} else {} end) as $options
    | .plugins = (["tasklist-sidecar", "summary-sidecar"] | map({package:("/opt/ocbox/" + .), $options}))
  ' >"$target"
  model=$(jq -r '.model // ""' "$target")
}

prepare_seed() {
  local seed="$record/seed"
  mkdir "$seed"
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$record/password"
  cp "$record/password" "$seed/"
  worker_config "$seed/opencode.json"
  # Send exactly the commit and its tree. A full clone also exposes unrelated history.
  git rev-list --objects --no-object-names -1 "$revision" |
    git pack-objects --stdout >"$seed/tree.pack"
}

start_container() {
  podman create --pull=never --name "$worker" --cidfile "$record/container" \
    --user worker:worker --workdir /workspace --env HOME=/home/worker \
    --init --cap-drop=all --security-opt=no-new-privileges --image-volume=ignore \
    --cpus 2 --memory 4g --pids-limit 512 --http-proxy=false \
    --network=pasta:--no-map-gw,--map-guest-addr,none --no-hosts --publish 127.0.0.1::4096 \
    --entrypoint /usr/local/bin/ocbox-start "$image" "$revision" "$(git rev-parse --show-object-format)" >/dev/null
  container=$(<"$record/container")
  podman cp "$record/seed" "$container:/home/worker/"
  rm -r -- "$record/seed"
  podman start "$container" >/dev/null
}

worker_endpoint() {
  local binding
  binding=$(podman port "$container" 4096/tcp)
  [[ $binding =~ ^127\.0\.0\.1:[0-9]+$ ]] || fail "expected one loopback port, got $binding"
  echo "http://$binding"
}

api() {
  local path=$1
  shift
  # Read credentials on stdin so they stay out of the process list.
  curl -qfsS --noproxy '*' --max-time 10 --config - "$endpoint/api/$path" "$@" \
    <<<"user = opencode:$(<"$record/password")"
}

wait_for_server() {
  local deadline=$((SECONDS + 30))
  until api info --max-time 2 2>/dev/null | jq -e '.version' >/dev/null; do
    [[ $(podman inspect --format '{{.State.Running}}' "$container") == true ]] ||
      fail 'worker exited before OpenCode became ready'
    (( SECONDS < deadline )) || fail 'OpenCode did not become ready in 30 seconds'
    sleep 0.25
  done
}

create_session() {
  local body
  body=$(jq -cn --arg title "$worker" --arg model "$model" '
    {title:$title, location:{directory:"/workspace"},
     permissions:[{action:"*",resource:"*",effect:"ask"},
                  {action:"read",resource:"*",effect:"allow"},
                  {action:"read",resource:"*.env*",effect:"ask"},
                  {action:"glob",resource:"*",effect:"allow"},
                  {action:"grep",resource:"*",effect:"allow"}]}
    + if $model == "" then {} else
        {model:($model | capture("^(?<providerID>[^/]+)/(?<id>.+)$"))}
      end')
  session=$(api session --json "$body" |
    jq -er '.data | select(.location.directory == "/workspace") | .id | select(test("^ses_[a-zA-Z0-9]+$"))') ||
    fail 'could not create an OpenCode session in /workspace'
}

send_task() {
  [[ -n $model ]] || fail 'spawn with OCBOX_CONFIG to select a model before sending tasks'
  api "session/$session/prompt" --json "$(jq -cn --arg text "$1" '{text:$text}')" |
    jq -ec --arg session "$session" '.data | select(.sessionID == $session) | {sessionID,id}'
}

remove_worker() {
  local id
  if [[ -s $record/container ]]; then
    id=$(<"$record/container")
    [[ $id =~ ^[a-f0-9]{64}$ ]] || fail "invalid container ID in $record"
    podman rm --force --ignore "$id" >/dev/null
  fi
  rm -r -- "$record"
}

spawn() (
  local revision record worker container endpoint session model='' changes
  podman image exists "$image" || fail 'review .opencode/Containerfile and run ocbox build first'
  [[ $# == 0 || -n ${OCBOX_CONFIG:-} ]] || fail 'set OCBOX_CONFIG before spawning with a task'
  revision=$(git rev-parse --verify HEAD)
  changes=$(git --no-optional-locks status --porcelain)
  if [[ -n $changes ]]; then
    echo 'ocbox: snapshot uses committed HEAD only, excluding uncommitted changes' >&2
  fi
  mkdir -p "$state"
  record=$(mktemp -d "$state/ocbox-XXXXXXXX")
  trap remove_worker EXIT
  worker=${record##*/}
  prepare_seed
  start_container
  endpoint=$(worker_endpoint)
  wait_for_server
  create_session
  if [[ $# == 1 ]]; then send_task "$1" >/dev/null; fi
  jq -cn --arg worker "$worker" --arg session "$session" --arg endpoint "$endpoint" \
    --arg project "$project" --arg revision "$revision" --arg model "$model" \
     '{$worker,$session,$endpoint,$project,$revision,$model}' >"$record/metadata.json"
  if [[ ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]]; then
    echo "$OPENCODE_SESSION_ID" >"$record/coordinator"
  fi
  trap - EXIT
  cat "$record/metadata.json"
)

select_worker() {
  [[ $1 =~ ^ocbox-[[:alnum:]]{8}$ ]] || fail "invalid worker name: $1"
  record="$state/$1"
  [[ ! -L $record && -f $record/metadata.json ]] || fail "unknown worker: $1"
  container=$(<"$record/container")
  session=$(jq -er .session "$record/metadata.json")
  model=$(jq -r .model "$record/metadata.json")
}

container_status() {
  local status code=0
  if status=$(podman inspect --format '{{.State.Status}}' "$1" 2>/dev/null); then
    echo "$status"
    return
  fi
  # Only exit code 1 from container exists confirms that the container is gone.
  podman container exists "$1" 2>/dev/null || code=$?
  if (( code == 1 )); then echo missing; else echo unavailable; fi
}

list_workers() {
  local file status
  for file in "$state"/ocbox-*/metadata.json; do
    [[ -f $file ]] || continue
    status=$(container_status "$(<"${file%/*}/container")")
    jq -c --arg status "$status" '. + {$status}' "$file"
  done
}

sidecar_files() {
  # NUL preserves the position of each file even when one is missing.
  timeout 3 podman exec -i "$1" /bin/sh -s -- "${@:2}" 2>/dev/null <<'WORKER' | head -c 1048576
    session=$1
    shift
    for folder in "$@"; do
      file="$HOME/.opencode/$folder/$session.json"
      if [ -f "$file" ] && [ ! -L "$file" ]; then head -c 262144 "$file"; fi
      printf "\000"
    done
WORKER
}

coordinator_id() {
  local owner
  [[ -f $1/coordinator && ! -L $1/coordinator ]] || return 0
  owner=$(<"$1/coordinator") || return 0
  if [[ $owner =~ ^ses_[a-zA-Z0-9]+$ ]]; then echo "$owner"; fi
}

monitor() {
  local dir owner id meta session status checked=0
  local -a fields folders=(tasklist-sidecar/sessions tasklist-sidecar)
  if [[ $1 != --threads ]]; then folders+=(summary-sidecar); fi
  for dir in "$state"/ocbox-*; do
    [[ ! -L $dir && -f $dir/metadata.json ]] || continue
    owner=$(coordinator_id "$dir")
    [[ $1 == --threads || $owner == "$1" ]] || continue
    if (( ! checked )); then require_rootless; checked=1; fi
    id=$(<"$dir/container") || continue
    [[ $id =~ ^[a-f0-9]{64}$ ]] || continue
    meta=$(<"$dir/metadata.json") || continue
    session=$(jq -er '.session | select(test("^ses_[a-zA-Z0-9]+$"))' <<<"$meta") || continue
    status=$(container_status "$id")
    fields=(--argjson meta "$meta" --arg status "$status")
    if [[ $1 == --threads ]]; then fields+=(--arg coordinator "$owner"); fi
    jq -Rsc "${fields[@]}" -f "$here/monitor.jq" \
      < <(if [[ $status == running ]]; then sidecar_files "$id" "$session" "${folders[@]}"; fi)
  done
}

messages() {
  # Match the dashboard's page size for host sessions.
  local limit=24
  local page=order=desc
  select_worker "$1"
  [[ -n $2 && $(coordinator_id "$record") == "$2" && $session == "$3" && $session =~ ^ses_[a-zA-Z0-9]+$ ]] ||
    fail 'worker does not match the selected coordinator and session'
  endpoint=$(worker_endpoint)
  # OpenCode accepts either the initial order or the cursor from the previous page.
  if [[ $# == 4 ]]; then page="cursor=$4"; fi
  api "session/$session/message" --get --data "limit=$limit" --data-urlencode "$page" |
    jq -ec --argjson limit "$limit" -f "$here/messages.jq"
}

result() {
  local pending
  # Queued prompts have no message yet. The last idle marker still belongs to the previous turn.
  pending=$(api "session/$session/inbox" | jq -er '.data | length')
  if (( pending )); then
    echo null
    return
  fi
  api "session/$session/message?order=desc&limit=2" | jq -c '
    .data as [$end, $reply] |
    if $end.type != "idle" then null
    elif $reply.type == "assistant" then
      {text: [$reply.content[] | select(.type == "text") | .text] | join("\n"),
       error: ($end.error // $reply.error)}
    else {text:"", error:$end.error} end'
}

case ${1:-} in
  ''|-h|--help) usage; exit 0 ;;
  build) [[ $# == 1 ]] || fail 'expected build without arguments' ;;
  list)
    if [[ $# == 2 && $2 == --threads ]]; then
      monitor --threads
      exit 0
    fi
    [[ $# == 1 ]] || fail 'expected list [--threads]' ;;
  spawn) (( $# <= 2 )) || fail 'expected spawn [TASK]' ;;
  monitor)
    [[ $# == 2 && $2 =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'expected monitor COORDINATOR_SESSION'
    monitor "$2"
    exit 0 ;;
  messages) [[ $# == 4 || ($# == 5 && -n $5) ]] || fail 'expected messages WORKER COORDINATOR_SESSION WORKER_SESSION [CURSOR]' ;;
  send) [[ $# == 3 ]] || fail 'expected send WORKER TASK' ;;
  result|destroy) [[ $# == 2 ]] || fail "expected $1 WORKER" ;;
  *) usage >&2; exit 1 ;;
esac

require_rootless
action=$1
shift
case $action in
  build) select_project; build ;;
  spawn) select_project; spawn "$@" ;;
  list) list_workers ;;
  messages) messages "$@" ;;
  destroy) select_worker "$1"; remove_worker ;;
  send|result)
    select_worker "$1"
    endpoint=$(worker_endpoint)
    if [[ $action == send ]]; then send_task "$2"; else result; fi
    ;;
esac
