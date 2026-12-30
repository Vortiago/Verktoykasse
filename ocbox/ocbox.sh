#!/usr/bin/env bash
# Run a project-specific OpenCode session in a fresh rootless Podman container.
set -euo pipefail
umask 077
here=$(dirname "$(readlink -f "$0")")
state=${XDG_STATE_HOME:-$HOME/.local/state}/ocbox
profile=''

usage() {
  cat <<'USAGE'
Usage: bash ocbox.sh build [--project NAME]
       bash ocbox.sh spawn [--project NAME] [--model PROVIDER/MODEL[#EFFORT]] [--allow-work] [--title TITLE] [--request-id ID] [--] [TASK]
       bash ocbox.sh list [--threads]
       bash ocbox.sh monitor COORDINATOR_SESSION
       bash ocbox.sh reports
       bash ocbox.sh overview
       bash ocbox.sh conversation WORKER [CURSOR]
       bash ocbox.sh review WORKER changes|pr|diff|comments OFFSET
       bash ocbox.sh messages WORKER COORDINATOR_SESSION WORKER_SESSION [CURSOR]
       bash ocbox.sh send WORKER TASK | result WORKER [--thread] | destroy WORKER
       bash ocbox.sh resolve WORKER | reopen WORKER
       bash ocbox.sh rename WORKER TITLE
       bash ocbox.sh requests WORKER | reply WORKER REQUEST_ID once|reject
       bash ocbox.sh sync-work WORKER

Run build and spawn in a Git project with a reviewed .opencode/Containerfile.
Use --project for host inference and a restricted network. With explicit
approval, add --allow-work for unattended work inside that sandbox.
OCBOX_CONFIG selects a dedicated provider and ordinary networking instead.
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
  local hash trees directory
  if [[ $# == 1 ]]; then
    [[ $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail 'expected a project name'
    profile="${XDG_CONFIG_HOME:-$HOME/.config}/ocbox/projects/$1.json"
    [[ -f $profile && ! -L $profile ]] || fail "unknown project: $1"
    directory=$(jq -er '.directory | strings | select(startswith("/"))' "$profile") || fail 'expected an absolute project directory'
    cd "$directory"
  fi
  project=$(git rev-parse --show-toplevel)
  recipe="$project/.opencode/Containerfile"
  if [[ -n $profile ]]; then
    recipe=$(jq -er --arg recipe "$recipe" '.containerfile // $recipe | strings | select(startswith("/"))' "$profile")
  fi
  [[ -f $recipe && ! -L $recipe ]] || fail "expected a project Containerfile at $recipe"
  toolbox=$(git -C "$here/.." rev-parse --verify HEAD)
  trees=$(git -C "$here/.." rev-parse "$toolbox:tasklist-sidecar" "$toolbox:summary-sidecar")
  hash=$({ echo "$trees"; cat "$here/image/"{Containerfile,ocbox-start,ocfleet-web} "$recipe"; } | sha256sum)
  image="localhost/ocbox-project:${hash%% *}"
}

build() (
  local context
  context=$(mktemp -d)
  trap 'rm -r -- "$context"' EXIT
  mkdir "$context/base" "$context/empty"
  # Only the committed sidecars enter the base image. The project recipe still gets an empty context.
  git -C "$here/.." archive "$toolbox" tasklist-sidecar summary-sidecar | tar -xf - -C "$context/base"
  cp "$here/image/"{Containerfile,ocbox-start,ocfleet-web} "$context/base/"
  podman build -q --http-proxy=false --pull=missing -t localhost/ocbox-base:1 "$context/base" >/dev/null
  podman build -q --http-proxy=false --pull=never -t "$image" -f - "$context/empty" <"$recipe" >/dev/null
  echo "$image"
)

activate_proxy() {
  local location deadline status
  # OpenCode evicts idle locations. The saved port survives even when the listener has closed.
  location=$(jq -rn --arg path "$record/relay" '$path | @uri')
  deadline=$((SECONDS + 20))
  while (( SECONDS < deadline )); do
    status=$(opencode api get "/api/plugin?location%5Bdirectory%5D=$location" |
      jq -er 'first(.data[] | select(.id == "ocfleet-worker-proxy") | .state.status) // "loading"') ||
      fail 'could not reach the host OpenCode service for the thread proxy'
    case $status in
      active) [[ -s $record/relay.json ]] && return 0 ;;
      failed) fail 'host OpenCode could not activate the thread proxy. Check relay.error in the thread directory' ;;
    esac
    sleep 0.2
  done
  fail 'timed out waiting for the thread proxy'
}

start_proxy() {
  jq -ce --arg requested "$requested" --argjson work "$allow_work" '
    .model as $default
    | if $requested != "" and $requested != $default then error("expected the approved model and effort") else . end
    | select(.model | test("^openai/[a-zA-Z0-9._-]+#[a-zA-Z0-9_-]+$"))
    | {model,repository,reviewModel,searxng,draftPR:($work and .draftPR == true)}
  ' "$profile" >"$record/route.json" || fail 'expected an approved model and effort (openai/model#effort)'
  mkdir "$record/relay"
  jq -n --arg plugin "$here/proxy" '{
    plugins:[$plugin],providers:{openai:{settings:{encoding:"none",transport:"http"}}}
  }' >"$record/relay/opencode.json"
  activate_proxy
  proxy_port=$(jq -er '.port | numbers | select(. > 0 and . <= 65535)' "$record/relay.json")
  jq -es '.[0] + {git:(.[1].repository != null)}' \
    "$record/relay.json" "$record/route.json" >"$record/seed/proxy.json"
}

worker_provider() {
  if [[ -n $profile ]]; then
    jq -es '.[0].model as $model | .[1] | {
      model:$model,
      providers:{openai:{settings:{
        apiKey:.token, baseURL:"http://127.0.0.1:\(.port)/v1", transport:"http", encoding:"none"
      }}}
    }' "$record/route.json" "$record/relay.json"
    return
  fi
  if [[ -z ${OCBOX_CONFIG:-} ]]; then
    echo '{}'
    return
  fi
  jq -se --arg requested "$requested" '
    select(length == 1) | .[0]
    | (.model | strings | split("#")[0]) as $approved
    | if $requested != "" then .model = $requested else . end
    | (.model | strings | capture("^(?<provider>[^/#[:space:]]+)/[^#[:space:]]+(#[^#[:space:]]+)?$").provider) as $provider
    | if (.model | split("#")[0]) != $approved then error("requested model differs from the approved model") else . end
    | {model, providers: ((.providers // {}) | with_entries(select(.key == $provider)))}
  ' <"$OCBOX_CONFIG" || fail 'expected an approved model in OCBOX_CONFIG (provider/model or provider/model#effort)'
}

worker_config() {
  local target=$1
  worker_provider | jq -e '
    (if .model then
       (.model | split("#")) as [$name,$effort]
       | {model:$name} + if $effort then {effort:$effort} else {} end
     else {} end) as $options
    | .plugins = (["tasklist-sidecar", "summary-sidecar"] | map({package:("/opt/ocbox/" + .), $options}))
  ' >"$target"
  model=$(jq -r '.model // ""' "$target")
}

prepare_seed() {
  local seed="$record/seed"
  mkdir "$seed"
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$record/password"
  cp "$record/password" "$seed/"
  if [[ -n $profile ]]; then start_proxy; fi
  worker_config "$seed/opencode.json"
  # Send exactly the commit and its tree. A full clone also exposes unrelated history.
  git rev-list --objects --no-object-names -1 "$revision" |
    git pack-objects --stdout >"$seed/tree.pack"
}

start_container() {
  local network=pasta:--no-map-gw,--map-guest-addr,none
  if [[ -n $proxy_port ]]; then network+=",--splice-only,-T,$proxy_port,-U,none"; fi
  podman create --pull=never --name "$worker" --cidfile "$record/container" \
    --user worker:worker --workdir /workspace --env HOME=/home/worker \
    --init --cap-drop=all --security-opt=no-new-privileges --image-volume=ignore \
    --cpus 2 --memory 4g --pids-limit 512 --http-proxy=false \
    --network="$network" --no-hosts --publish 127.0.0.1::4096 \
    --entrypoint /usr/local/bin/ocbox-start "$image" "$revision" "$(git rev-parse --show-object-format)" "$branch" >/dev/null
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

model_variants() {
  local deadline=$((SECONDS + 10)) variants
  # The model inventory can be empty until provider plugins finish loading.
  while (( SECONDS < deadline )); do
    variants=$(api model | jq -c --arg name "$1" '
      .data[] | select(.providerID + "/" + .id == $name and .capabilities.tools == true)
      | [.variants[].id]') || fail 'could not query the worker model inventory'
    if [[ -n $variants ]]; then echo "$variants"; return; fi
    sleep 0.25
  done
  fail "model unavailable for tools in worker: $1"
}

session_model() {
  local name=${model%%#*} effort='' variants
  if [[ -z $model ]]; then echo '{}'; return; fi
  if [[ $model == *'#'* ]]; then effort=${model#*#}; fi
  variants=$(model_variants "$name") || return 1
  if [[ -n $effort ]] && ! jq -e --arg effort "$effort" 'index($effort) != null' <<<"$variants" >/dev/null; then
    fail "unsupported effort for $name: $effort (available: $variants)"
  fi
  jq -cn --arg providerID "${name%%/*}" --arg id "${name#*/}" --arg variant "$effort" '
    {model: ({$providerID,$id} + if $variant != "" then {$variant} else {} end)}'
}

ask_permissions() {
  jq -cn '
    [{action:"*",resource:"*",effect:"ask"},
     {action:"read",resource:"*",effect:"allow"},
     {action:"read",resource:"*.env*",effect:"ask"},
     {action:"glob",resource:"*",effect:"allow"},
     {action:"grep",resource:"*",effect:"allow"}]'
}

work_permissions() {
  # A headless worker has nobody to answer a prompt. OpenCode checks each tool called by execute separately.
  # Web reads use ocfleet-web through the shell. The proxy decides what can leave the worker.
  jq -cn '
    [{action:"*",resource:"*",effect:"deny"}]
    + (["read","glob","grep","edit","shell","external_directory","skill","execute"]
       | map({action:.,resource:"*",effect:"allow"}))
    + [{action:"read",resource:"*.env*",effect:"deny"},
       {action:"read",resource:"*.env.example",effect:"allow"}]'
}

thread_title() {
  jq -ner --arg name "$1" '
    $name | select(length <= 72 and (test("[\\p{Cc}\\p{Cf}]") | not))
    | gsub("^\\s+|\\s+$"; "") | select(length > 0)' ||
    fail 'expected a single-line thread title of 1 to 72 characters'
}

create_session() {
  local body selection permissions
  selection=$(session_model)
  if [[ $allow_work == true ]]; then
    permissions=$(work_permissions)
  else
    permissions=$(ask_permissions)
  fi
  body=$(jq -cn --arg title "${title:-$worker}" --argjson selection "$selection" --argjson permissions "$permissions" '
    {$title, location:{directory:"/workspace"}, $permissions} + $selection')
  session=$(api session --json "$body" |
    jq -er --argjson selection "$selection" --argjson permissions "$permissions" '
      .data | select(.location.directory == "/workspace" and .permissions == $permissions)
      | select($selection.model == null or .model == $selection.model) | .id | select(test("^ses_[a-zA-Z0-9]+$"))') ||
    fail 'could not create an OpenCode session with the requested model and permissions in /workspace'
}

rename_thread() {
  local title
  title=$(thread_title "$1")
  api "session/$session" --request PATCH --json "$(jq -cn --arg title "$title" '{$title}')" >/dev/null
  api "session/$session" | jq -ec --arg session "$session" --arg title "$title" '
    .data | select(.id == $session and .title == $title) | {$session,title}' ||
    fail 'could not verify the thread title'
}

sync_work() {
  local expected current
  if [[ ! -f $record/route.json ]] || ! jq -e '.allowWork == true' "$record/metadata.json" >/dev/null; then
    fail 'only a restricted worker launched with --allow-work can update its work permissions'
  fi
  expected=$(work_permissions)
  current=$(api "session/$session" | jq -ec --arg id "$session" '.data | select(.id == $id) | .permissions')
  if [[ $current != "$expected" ]]; then
    # Only replace the two known launcher policies. Leave custom restrictions intact.
    jq -e --argjson ask "$(ask_permissions)" '
      ($ask + (["edit","shell","external_directory"] | map({action:.,resource:"*",effect:"allow"}))) as $previous
      | . == $previous or . == ($previous + [{action:"skill",resource:"*",effect:"allow"}])
    ' <<<"$current" >/dev/null ||
      fail 'the thread has custom permissions, leaving them unchanged'
    api "session/$session" --request PATCH --json "{\"permissions\":$expected}"
  fi
  api "session/$session" | jq -ec --argjson expected "$expected" '
    .data | select(.permissions == $expected) | {session:.id,allowWork:true}' ||
    fail 'could not verify worker permissions'
}

send_task() {
  [[ -n $model ]] || fail 'select a project or OCBOX_CONFIG at launch before sending tasks'
  api "session/$session/prompt" --json "$(jq -cn --arg text "$1" --arg id "${2:-}" '
    {$text} + if $id != "" then {$id,metadata:{source:"ocfleet.coordinator-answer"}} else {} end')" |
    jq -ec --arg session "$session" '.data | select(.sessionID == $session and (.id | strings | length > 0)) | {sessionID,id}'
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

reserve_task() {
  local directory="$state/tasks/${OPENCODE_SESSION_ID:-}" prior
  [[ ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'a request ID needs a coordinator session'
  [[ $request_id =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$ ]] || fail 'invalid request ID'
  [[ -n $profile && -n $requested && -n $1 ]] || fail 'a request ID needs a project, model and task'
  mkdir -p "$directory"
  receipt="$directory/$request_id.json"
  # Hold the lock through prompt admission, including concurrent attempts from another launcher.
  exec 9>"$directory/$request_id.lock"
  flock -w 90 9 || fail "launch is still pending for $request_id"
  [[ -f $receipt ]] || return 0
  prior=$(jq -er --arg project "$project" --arg model "$requested" --arg task "$1" --argjson work "$allow_work" '
    select(.project == $project and .model == $model and .task == $task and .allowWork == $work) | .worker
  ' "$receipt") || fail "request ID already used for another task: $request_id"
  select_owned_worker "$prior"
  jq -e --arg session "$session" '.session == $session and .promptID != null' "$receipt" >/dev/null ||
    fail "unconfirmed launch for $prior, check the original thread"
  [[ $(container_status "$container") == running ]] || fail "the original worker $prior is no longer running"
  jq -c '. + {reused:true}' "$record/metadata.json"
  exit 0
}

admit_task() {
  local prompt
  if [[ -n $receipt ]]; then
    # Record the branch first. An interrupted admission must never start a second worker on retry.
    jq --arg task "$1" 'del(.endpoint) + {$task}' "$record/metadata.json" >"$receipt.tmp"
    mv "$receipt.tmp" "$receipt"
    trap - EXIT
  fi
  prompt=$(send_task "$1") || fail "could not confirm prompt admission for $worker"
  if [[ -n $receipt ]]; then
    jq --argjson prompt "$prompt" '.promptID = $prompt.id' "$receipt" >"$receipt.tmp"
    mv "$receipt.tmp" "$receipt"
  fi
}

spawn() {
  local revision record worker container endpoint session model='' changes requested='' branch proxy_port='' allow_work=false
  local request_id='' receipt='' title=''
  if [[ ${1:-} == --model ]]; then
    [[ -n ${2:-} ]] || fail 'expected --model provider/model#effort'
    requested=$2
    shift 2
  fi
  if [[ ${1:-} == --allow-work ]]; then
    [[ -n $profile ]] || fail '--allow-work requires a restricted --project worker'
    allow_work=true
    shift
  fi
  if [[ ${1:-} == --title ]]; then
    title=$(thread_title "${2:-}")
    shift 2
  fi
  if [[ ${1:-} == --request-id ]]; then
    [[ -n ${2:-} ]] || fail 'expected a request ID'
    request_id=$2
    shift 2
  fi
  if [[ ${1:-} == -- ]]; then shift
  elif [[ ${1:-} == --* ]]; then fail 'expected a launch option or -- before the task'
  fi
  (( $# <= 1 )) || fail 'expected a single task after launch options'
  if [[ -n $request_id ]]; then reserve_task "${1:-}"; fi
  # Podman keeps inherited descriptors open for the lifetime of the worker.
  launch_worker "$@" 9>&-
}

launch_worker() (
  podman image exists "$image" || fail 'review .opencode/Containerfile and run ocbox build first'
  [[ -n $profile || -n ${OCBOX_CONFIG:-} || ( $# == 0 && -z $requested ) ]] || fail 'select a project or set OCBOX_CONFIG before spawning with a model or task'
  revision=$(git rev-parse --verify HEAD)
  changes=$(git --no-optional-locks status --porcelain)
  if [[ -n $changes ]]; then
    echo 'ocbox: snapshot uses committed HEAD only, excluding uncommitted changes' >&2
  fi
  mkdir -p "$state"
  record=$(mktemp -d "$state/ocbox-XXXXXXXX")
  trap remove_worker EXIT
  worker=${record##*/}
  branch="ocfleet/${worker#ocbox-}"
  prepare_seed
  start_container
  endpoint=$(worker_endpoint)
  wait_for_server
  create_session
  if [[ ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]]; then
    echo "$OPENCODE_SESSION_ID" >"$record/coordinator"
  fi
  jq -cn --arg worker "$worker" --arg session "$session" --arg endpoint "$endpoint" \
    --arg project "$project" --arg revision "$revision" --arg model "$model" \
     --arg branch "$branch" --argjson allowWork "$allow_work" \
     '{$worker,$session,$endpoint,$project,$revision,$model,$branch,$allowWork}' >"$record/metadata.tmp"
  mv "$record/metadata.tmp" "$record/metadata.json"
  if [[ $# == 1 ]]; then admit_task "$1"; fi
  trap - EXIT
  cat "$record/metadata.json"
)

select_worker() {
  [[ $1 =~ ^ocbox-[[:alnum:]]{8}$ ]] || fail "invalid worker name: $1"
  record="$state/$1"
  [[ ! -L $record && -f $record/metadata.json ]] || fail "unknown worker: $1"
  container=$(<"$record/container")
  session=$(jq -er --arg worker "$1" 'select(.worker == $worker) | .session' "$record/metadata.json") ||
    fail 'worker record does not match'
  [[ $session =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'invalid worker session'
  model=$(jq -r .model "$record/metadata.json")
}

select_owned_worker() {
  select_worker "$1"
  if [[ -n ${OPENCODE_SESSION_ID:-} && $(coordinator_id "$record") != "$OPENCODE_SESSION_ID" ]]; then
    fail 'worker belongs to a different coordinator'
  fi
  if [[ -n ${OCBOX_SESSION:-} && $session != "$OCBOX_SESSION" ]]; then
    fail 'worker session does not match'
  fi
}

requests() {
  api "session/$session/permission" |
    jq -ec --arg session "$session" '.data | arrays | [.[] | select(.sessionID == $session) | {id,action,resources}]'
}

waiting_for_permission() {
  local record=$1 container=$2 session=$3 endpoint
  endpoint=$(worker_endpoint) || return 1
  api "session/$session/permission" --max-time 1 |
    jq -e --arg session "$session" 'any(.data[]; .sessionID == $session)' >/dev/null
}

reply() {
  [[ $1 =~ ^per_[a-zA-Z0-9]+$ && ( $2 == once || $2 == reject ) ]] || fail 'expected REQUEST_ID and once or reject'
  if [[ $2 == once && -f $record/route.json ]]; then activate_proxy; fi
  api "session/$session/permission/$1/reply" --json "$(jq -cn --arg decision "$2" '{$decision}')"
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
    if [[ $status == running ]] && waiting_for_permission "$dir" "$id" "$session" 2>/dev/null; then
      fields+=(--argjson waitingForPermission true)
    fi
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
  pending=$(api "session/$session/inbox" | jq -er '.data | arrays | length') || return 1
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

thread_result() {
  local pending waiting=false
  pending=$(requests)
  if [[ $pending != '[]' ]]; then waiting=true; fi
  {
    result
    echo "$pending"
    jq -Rsc --argjson meta "$(<"$record/metadata.json")" --arg status running \
      --argjson waitingForPermission "$waiting" -f "$here/monitor.jq" \
      < <(sidecar_files "$container" "$session" tasklist-sidecar/sessions)
  } | jq -esc 'select(length == 3) | . as [$reply,$requests,$thread] | $thread | {activity,resolvedAt,$reply,$requests}'
}

save_resolution() {
  jq -ec --arg session "$session" --argjson resolvedAt "$1" '
    select(.session == $session) | .resolvedAt = $resolvedAt
  ' "$record/metadata.json" >"$record/metadata.tmp"
  mv "$record/metadata.tmp" "$record/metadata.json"
}

lock_thread() {
  # Serialise follow-ups with resolution so a late write cannot close a new turn.
  exec 8>"$record/thread.lock"
  flock -w 30 8 || fail 'another thread update is pending'
}

resolve_thread() {
  if jq -e '.resolvedAt != null' "$record/metadata.json" >/dev/null; then return; fi
  endpoint=$(worker_endpoint)
  requests | jq -e 'length == 0' >/dev/null || fail 'expected a thread without pending permissions'
  result | jq -e '. != null' >/dev/null || fail 'expected a finished turn with no queued messages'
  save_resolution "$(date +%s%3N)"
}

reopen_thread() {
  if jq -e '.resolvedAt != null' "$record/metadata.json" >/dev/null; then save_resolution null; fi
}

send_follow_up() {
  local prompt
  endpoint=$(worker_endpoint)
  if [[ -f $record/route.json ]]; then activate_proxy; fi
  prompt=$(send_task "$1" "${2:-}") || fail 'could not confirm follow-up admission'
  reopen_thread
  echo "$prompt"
}

# shellcheck source=coordinator/review.sh
source "$here/coordinator/review.sh"

case ${1:-} in
  ''|-h|--help) usage; exit 0 ;;
  build|spawn) ;;
  list)
    if [[ $# == 2 && $2 == --threads ]]; then
      monitor --threads
      exit 0
    fi
    [[ $# == 1 ]] || fail 'expected list [--threads]' ;;
  monitor)
    [[ $# == 2 && $2 =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'expected monitor COORDINATOR_SESSION'
    monitor "$2"
    exit 0 ;;
  reports)
    [[ $# == 1 ]] || fail 'expected reports without arguments'
    require_rootless
    mkdir -p "$state"
    exec 9>"$state/reports.lock"
    flock -n 9 || fail 'the report process is already running'
    exec node "$here/background/run.ts" ;;
  overview)
    [[ $# == 1 && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'expected a coordinator session for overview'
    coordinator_overview "$OPENCODE_SESSION_ID"
    exit 0 ;;
  conversation) [[ $# == 2 || ($# == 3 && -n $3) ]] || fail 'expected conversation WORKER [CURSOR]' ;;
  review)
    [[ $# == 4 && $3 =~ ^(changes|pr|diff|comments)$ && $4 =~ ^(0|[1-9][0-9]{0,15})$ ]] ||
      fail 'expected review WORKER changes|pr|diff|comments OFFSET'
    [[ ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ && ${OCBOX_SESSION:-} =~ ^ses_[a-zA-Z0-9]+$ ]] ||
      fail 'expected a coordinator and thread session for review' ;;
  messages) [[ $# == 4 || ($# == 5 && -n $5) ]] || fail 'expected messages WORKER COORDINATOR_SESSION WORKER_SESSION [CURSOR]' ;;
  send) [[ $# == 3 || ($# == 5 && $4 == answer && $5 =~ ^msg_[a-f0-9]{64}$) ]] || fail 'expected send WORKER TASK' ;;
  rename) [[ $# == 3 ]] || fail 'expected rename WORKER TITLE' ;;
  result) [[ $# == 2 || ($# == 3 && $3 == --thread) ]] || fail 'expected result WORKER [--thread]' ;;
  resolve|reopen|destroy|requests|sync-work) [[ $# == 2 ]] || fail "expected $1 WORKER" ;;
  reply) [[ $# == 4 ]] || fail 'expected reply WORKER REQUEST_ID once|reject' ;;
  *) usage >&2; exit 1 ;;
esac

require_rootless
action=$1
shift
case $action in
  build|spawn)
    if [[ ${1:-} == --project ]]; then
      select_project "${2:-}"
      shift 2
    else
      select_project
    fi
    if [[ $action == build ]]; then
      [[ $# == 0 ]] || fail 'expected build [--project NAME]'
      build
    else
      spawn "$@"
    fi
    ;;
  list) list_workers ;;
  conversation) conversation "$@" ;;
  review)
    select_owned_worker "$1"
    review_thread "$record" "$container" "$2" "$3" ;;
  messages) messages "$@" ;;
  destroy) select_owned_worker "$1"; remove_worker ;;
  send|resolve|reopen)
    select_owned_worker "$1"
    lock_thread
    if [[ $action == send ]]; then send_follow_up "$2" "${4:-}"; exit 0; fi
    if [[ $action == resolve ]]; then resolve_thread; else reopen_thread; fi
    jq -c '{worker,session,resolvedAt}' "$record/metadata.json" ;;
  result|requests|reply|rename|sync-work)
    select_owned_worker "$1"
    endpoint=$(worker_endpoint)
    case $action in
      result)
        if [[ ${2:-} == --thread ]]; then thread_result; else result; fi ;;
      requests) requests ;;
      reply) reply "$2" "$3" ;;
      rename) rename_thread "$2" ;;
      sync-work) sync_work ;;
    esac
    ;;
esac
