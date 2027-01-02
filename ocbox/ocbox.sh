#!/usr/bin/env bash
# Run a project-specific OpenCode session in a fresh rootless Podman container.
set -euo pipefail
umask 077
here=$(dirname "$(readlink -f "$0")")
state=${XDG_STATE_HOME:-$HOME/.local/state}/ocbox
profile=''
# Keep in step with model-ref.ts.
readonly model_pattern='^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*#[A-Za-z0-9_-]+$'

usage() {
  cat <<'USAGE'
Usage: bash ocbox.sh build [--project NAME]
       bash ocbox.sh spawn [--project NAME] [--model PROVIDER/MODEL[#EFFORT]] [--allow-work|--ask-work] [--allow-draft-pr] [--allow-pr-review] [--title TITLE] [--request-id ID] [--] [TASK]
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
       bash ocbox.sh allow-work WORKER
       bash ocbox.sh allow-pr-review WORKER PROJECT

Run build and spawn in a Git project with a reviewed .opencode/Containerfile.
Use --project with an exact --model provider/model#effort for host inference,
a restricted network, and unattended
sandbox work. Use --ask-work to opt out. Draft PRs require separate approval
via --allow-draft-pr and an approved profile.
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
  trees=$(git -C "$here/.." rev-parse "$toolbox:tasklist-sidecar" "$toolbox:summary-sidecar" "$toolbox:ocbox/questions/worker")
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
  mkdir "$context/base/worker-questions"
  git -C "$here/.." archive "$toolbox:ocbox/questions/worker" | tar -xf - -C "$context/base/worker-questions"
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
  local profile_file=${profile##*/}
  jq -ce --arg model "$requested" --arg profile "${profile_file%.json}" --argjson draft "$allow_draft" '
    {$model,$profile,repository,reviewModel,searxng,draftPR:($draft and .draftPR == true)}
  ' "$profile" >"$record/route.json" || fail 'could not read the project profile'
  mkdir "$record/relay"
  jq -n --arg plugin "$here/proxy" '{plugins:[$plugin]}' >"$record/relay/opencode.json"
  activate_proxy
  proxy_port=$(jq -er '.port | numbers | select(. > 0 and . <= 65535)' "$record/relay.json")
  wait_for_host_model >"$record/worker-model.json"
  jq -es '.[0] | {port,token} + {git:($route[0].repository != null)}' \
    --slurpfile route "$record/route.json" "$record/relay.json" >"$record/seed/proxy.json"
}

wait_for_host_model() {
  local deadline=$((SECONDS + 5)) selected error token
  token=$(jq -er '.token | strings' "$record/relay.json")
  while (( SECONDS < deadline )); do
    selected=$(curl -qfsS --noproxy '*' --max-time 3 --config - "http://127.0.0.1:$proxy_port/v1/model" \
      <<<"header = \"Authorization: Bearer $token\"") ||
      fail 'could not read the host model inventory'
    if jq -e '.retry == true' <<<"$selected" >/dev/null; then
      sleep 0.25
      continue
    fi
    error=$(jq -er '.error // ""' <<<"$selected") || fail 'invalid host model response'
    [[ -z $error ]] || fail "$error"
    jq -ce 'select(.path == "/responses" or .path == "/chat/completions")' <<<"$selected" ||
      fail 'invalid host model response'
    return
  done
  fail 'host model inventory stayed empty during startup'
}

worker_provider() {
  if [[ -n $profile ]]; then
    jq -es -f "$here/worker-model.jq" "$record/route.json" "$record/relay.json" "$record/worker-model.json"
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
  worker_provider | jq -e --argjson questions "$(worker_questions)" '
    (if .model then
       (.model | split("#")) as [$name,$effort]
       | {model:$name} + if $effort then {effort:$effort} else {} end
     else {} end) as $options
     | .plugins = (["tasklist-sidecar", "summary-sidecar"] | map({package:("/opt/ocbox/" + .), $options}))
       + (if $questions then ["/opt/ocbox/worker-questions"] else [] end)
  ' >"$target"
  model=$(jq -r '.model // ""' "$target")
}

worker_questions() {
  if [[ -n $profile && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]]; then echo true; else echo false; fi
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
  curl -qfsS --noproxy '*' --max-time 10 --config /dev/fd/7 "$endpoint/api/$path" "$@" \
    7<<<"user = opencode:$(<"$record/password")"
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

question_permission() {
  if [[ $1 == true ]]; then jq -c '. + [{action:"ask_question",resource:"*",effect:"allow"}]'; else cat; fi
}

create_session() {
  local body selection permissions policy=ask_permissions
  selection=$(session_model)
  if [[ $allow_work == true ]]; then policy=work_permissions; fi
  permissions=$("$policy" | question_permission "$(worker_questions)")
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
  local expected current questions was_work standard_ask compatible updated
  # The launcher writes this host-only route only for an approved restricted profile.
  if [[ ! -f $record/route.json || -L $record/route.json ]] ||
    ! jq -e --arg model "$model" --arg pattern "$model_pattern" '.model == $model and (.model | strings | test($pattern))' \
      "$record/route.json" >/dev/null; then
    fail 'expected a restricted worker from an approved profile'
  fi
  was_work=$(jq -c '.allowWork == true' "$record/metadata.json")
  [[ $1 == allow-work || $was_work == true ]] || fail 'use the human-approved allow-work action for ask-only workers'
  current=$(api "session/$session" | jq -ec --arg id "$session" '
    .data | select(.id == $id and .location.directory == "/workspace") | .permissions | arrays') ||
    fail 'could not verify the worker session permissions'
  questions=$(jq -c 'any(.[]; . == {action:"ask_question",resource:"*",effect:"allow"})' <<<"$current")
  expected=$(work_permissions | question_permission "$questions")
  if [[ $current != "$expected" ]]; then
    if [[ $was_work == true ]]; then
      # Legacy launcher work policies before the allowlist.
      compatible=$(ask_permissions | jq -c '
        (. + (["edit","shell","external_directory"] | map({action:.,resource:"*",effect:"allow"}))) as $previous
        | [$previous, ($previous + [{action:"skill",resource:"*",effect:"allow"}])] ')
      jq -e --argjson known "$compatible" '. as $current | $known | index($current) != null' <<<"$current" >/dev/null ||
        fail 'the thread has custom permissions, leaving them unchanged'
    else
      standard_ask=$(ask_permissions | question_permission "$questions")
      [[ $current == "$standard_ask" ]] || fail 'the thread has custom permissions, leaving them unchanged'
    fi
    same_thread
    api "session/$session" --request PATCH --json "{\"permissions\":$expected}" >/dev/null
  fi
  updated=$(api "session/$session" | jq -ec --arg id "$session" --argjson expected "$expected" '
    .data | select(.id == $id and .location.directory == "/workspace" and .permissions == $expected) | {session:.id,allowWork:true}') ||
    fail 'could not verify worker permissions'
  same_thread
  if [[ $was_work == false ]]; then
    jq -c '.allowWork = true' "$record/metadata.json" >"$record/metadata.tmp"
    mv "$record/metadata.tmp" "$record/metadata.json"
  fi
  echo "$updated"
}

send_task() {
  [[ -n $model ]] || fail 'select a project or OCBOX_CONFIG at launch before sending tasks'
  api "session/$session/prompt" --json "$(jq -cn --arg text "$1" --arg id "${2:-}" '
    {$text} + if $id != "" then {$id,metadata:{source:"ocfleet.coordinator-answer"}} else {} end')" |
    jq -ec --arg session "$session" '.data | select(.sessionID == $session and (.id | strings | length > 0)) | {sessionID,id}'
}

# Called only after native prompt admission, under the worker lock. The listing
# stays small and does not copy any worker response, provider data or tool log.
record_exchange() {
  local kind=$1 text=$2 prompt=$3 current=null file="$record/exchange.json"
  [[ $owner =~ ^ses_[a-zA-Z0-9]+$ ]] || return 0
  same_thread || return 1
  if [[ -e $file || -L $file ]]; then
    [[ -f $file && ! -L $file ]] || return 1
    current=$(<"$file") || return 1
  fi
  jq -e --arg owner "$owner" --arg worker "${record##*/}" --arg session "$session" --arg container "$container" \
    --arg kind "$kind" --arg text "$text" --argjson prompt "$prompt" --argjson at "$(date +%s%3N)" '
    {$owner,$worker,$session,$container} as $binding
    | select($prompt.sessionID == $session and ($prompt.id | test("^msg_[A-Za-z0-9]+$")))
    | (. // {binding:$binding,followUps:[],truncated:false})
    | select(.binding == $binding)
    | {$kind,$at,promptID:$prompt.id,text:$text[:1600],truncated:($text | length > 1600)} as $entry
    | if $kind != "Follow-up" then .assignment //= $entry
      elif any(.followUps[]; .promptID == $entry.promptID) then .
      else .followUps += [$entry]
        | .truncated = (.truncated or (.followUps | length > 32))
        | .followUps = .followUps[-32:]
      end
  ' <<<"$current" >"$file.tmp" && mv "$file.tmp" "$file"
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
  local directory="$state/tasks/${OPENCODE_SESSION_ID:-}" prior original_work
  [[ ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]] || fail 'a request ID needs a coordinator session'
  [[ $request_id =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$ ]] || fail 'invalid request ID'
  [[ -n $profile && -n $requested && -n $1 ]] || fail 'a request ID needs a project, model and task'
  mkdir -p "$directory"
  receipt="$directory/$request_id.json"
  # Hold the lock through prompt admission, including concurrent attempts from another launcher.
  exec 9>"$directory/$request_id.lock"
  flock -w 90 9 || fail "launch is still pending for $request_id"
  [[ -f $receipt ]] || return 0
  prior=$(jq -er --arg project "$project" --arg model "$requested" --arg task "$1" '
    select(.project == $project and .model == $model and .task == $task) | .worker
  ' "$receipt") || fail "request ID already used for another task: $request_id"
  original_work=$(jq -c '.allowWork // false' "$receipt")
  [[ $original_work == "$allow_work" ]] ||
    fail "request ID already used with a different work policy: $request_id; retry with the original policy (--ask-work or --allow-work)"
  select_owned_worker "$prior"
  jq -e --arg session "$session" '.session == $session and .promptID != null' "$receipt" >/dev/null ||
    fail "unconfirmed launch for $prior, check the original thread"
  [[ $(container_status "$container") == running ]] || fail "the original worker $prior is no longer running"
  jq -e --argjson draft "$allow_draft" '(.draftPR == true) == $draft' "$record/route.json" >/dev/null ||
    fail "request ID already used with a different draft PR policy: $request_id"
  jq -c --argjson launchAllowWork "$original_work" '. + {reused:true,$launchAllowWork}' "$record/metadata.json"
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
  local owner=${OPENCODE_SESSION_ID:-} kind='Recorded assignment'
  if [[ ${OCBOX_TOOL_ADMISSION:-} == 1 ]]; then kind=Assignment; fi
  if [[ $owner =~ ^ses_[a-zA-Z0-9]+$ ]]; then
    (lock_thread; record_exchange "$kind" "$1" "$prompt") || echo 'ocbox: could not record assignment history' >&2
  fi
}

spawn() {
  local revision record worker container endpoint session model='' changes requested='' branch proxy_port='' allow_work=false
  local request_id='' receipt='' title='' allow_draft=false review_policy=''
  if [[ ${1:-} == --model ]]; then
    [[ -n ${2:-} ]] || fail 'expected --model provider/model#effort'
    requested=$2
    shift 2
  fi
  if [[ -n $profile && ! $requested =~ $model_pattern ]]; then
    fail 'project launches require --model provider/model#effort'
  fi
  if [[ -n $profile ]]; then allow_work=true; fi
  case ${1:-} in
    --allow-work)
      [[ -n $profile ]] || fail '--allow-work requires a restricted --project worker'
      shift ;;
    --ask-work) allow_work=false; shift ;;
  esac
  if [[ ${1:-} == --allow-draft-pr ]]; then
    if [[ $allow_work != true || -z $profile ]] || ! jq -e '.draftPR == true' "$profile" >/dev/null; then
      fail '--allow-draft-pr requires unattended work and explicit approval in the project profile'
    fi
    allow_draft=true
    shift
  fi
  if [[ ${1:-} == --allow-pr-review ]]; then
    [[ -n $profile && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ ]] ||
      fail '--allow-pr-review needs an owned restricted project'
    review_policy=$(pr_review_policy "$profile")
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
  if [[ -n $request_id ]]; then
    [[ -z $review_policy ]] || fail 'use allow-pr-review after a launch with --request-id'
    reserve_task "${1:-}"
  fi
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
  if [[ -n $review_policy ]]; then
    write_pr_review_authority "$review_policy" "$OPENCODE_SESSION_ID" "${profile##*/}"
  fi
  if [[ $# == 1 ]]; then admit_task "$1"; fi
  trap - EXIT
  cat "$record/metadata.json"
)

read_worker() {
  [[ $1 =~ ^ocbox-[a-zA-Z0-9]{8}$ ]] || return 1
  record="$state/$1"
  [[ ! -L $record && -f $record/metadata.json && ! -L $record/metadata.json &&
     -f $record/container && ! -L $record/container ]] || return 1
  container=$(<"$record/container") || return 1
  [[ $container =~ ^[a-f0-9]{64}$ ]] || return 1
  meta=$(<"$record/metadata.json") || return 1
  session=$(jq -er --arg worker "$1" 'select(.worker == $worker) | .session' <<<"$meta") || return 1
  [[ $session =~ ^ses_[a-zA-Z0-9]+$ ]] || return 1
  owner=$(coordinator_id "$record")
  model=$(jq -r .model <<<"$meta")
}

select_worker() {
  read_worker "$1" || fail 'unknown or invalid worker record'
}

match_thread() {
  if [[ -n $1 && $owner != "$1" ]]; then
    fail 'worker belongs to a different coordinator'
  fi
  if [[ -n $2 && $session != "$2" ]]; then
    fail 'worker session does not match'
  fi
}

select_owned_worker() {
  select_worker "$1"
  match_thread "${OPENCODE_SESSION_ID:-}" "${OCBOX_SESSION:-}"
}

same_thread() (
  local prior="$container/$owner/$session"
  select_worker "${record##*/}"
  [[ $prior == "$container/$owner/$session" ]] || fail 'worker binding changed'
)

requests() {
  activity_api "session/$session/permission" |
    jq -ecs --arg session "$session" '
      select(length == 1) | .[0].data | arrays | [.[] | select(.sessionID == $session) | {id,action,resources}]'
}

reply() {
  [[ $1 =~ ^per_[a-zA-Z0-9]+$ && ( $2 == once || $2 == reject ) ]] || fail 'expected REQUEST_ID and once or reject'
  if [[ $2 == once && -f $record/route.json ]]; then activate_proxy; fi
  same_thread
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
  local dir status record meta session owner container model
  for dir in "$state"/ocbox-*; do
    read_worker "${dir##*/}" 2>/dev/null || continue
    status=$(container_status "$container")
    jq -c --arg status "$status" '. + {$status}' <<<"$meta"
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
  local dir owner container meta session model status checked=0 record endpoint live
  local -a fields folders=(tasklist-sidecar/sessions tasklist-sidecar)
  if [[ $1 != --threads ]]; then folders+=(summary-sidecar); fi
  for dir in "$state"/ocbox-*; do
    if [[ $1 != --threads ]]; then
      [[ ! -L $dir && -f $dir/coordinator && ! -L $dir/coordinator && $(<"$dir/coordinator") == "$1" ]] || continue
    fi
    read_worker "${dir##*/}" 2>/dev/null || continue
    [[ $1 == --threads || $owner == "$1" ]] || continue
    if (( ! checked )); then require_rootless; checked=1; fi
    status=$(container_status "$container")
    endpoint=
    if [[ $status == running ]]; then endpoint=$(worker_endpoint 2>/dev/null) || endpoint=; fi
    live=$(thread_activity | jq -c 'del(.requests)')
    same_thread 2>/dev/null || continue
    fields=(--argjson meta "$meta" --arg status "$status")
    if [[ $1 == --threads ]]; then fields+=(--arg coordinator "$owner"); fi
    if [[ -f $record/questions.json ]]; then
      local needs_answer
      needs_answer=$(jq -c --arg session "$session" --arg owner "$owner" --arg container "$container" --argjson meta "$meta" '
        select(.thread.session == $session and .thread.owner == $owner and .thread.container == $container)
        | if $meta.resolvedAt != null then 0
          else [.cards[] | select(.answer == null and .openedAt > ($meta.lastResolvedAt // 0))] | length end
      ' "$record/questions.json") || needs_answer=0
      fields+=(--argjson needsAnswer "${needs_answer:-0}")
    fi
    jq -Rsc "${fields[@]}" --argjson live "$live" -f "$here/monitor.jq" \
      < <(if [[ $status == running ]]; then sidecar_files "$container" "$session" "${folders[@]}"; fi)
  done
}

messages() {
  # Match the dashboard's page size for host sessions.
  local limit=24
  local page=order=desc output
  select_worker "$1"
  [[ -n $2 && $2 == "${OPENCODE_SESSION_ID:-}" && -n $3 ]] ||
    fail 'expected the current coordinator session and a worker session'
  match_thread "$2" "$3"
  match_thread "${OPENCODE_SESSION_ID:-}" "${OCBOX_SESSION:-}"
  endpoint=$(worker_endpoint)
  same_thread
  # OpenCode accepts either the initial order or the cursor from the previous page.
  if [[ $# == 4 ]]; then page="cursor=$4"; fi
  output=$(api "session/$session/message" --get --data "limit=$limit" --data-urlencode "$page" |
    jq -ec --argjson limit "$limit" -f "$here/messages.jq") || return
  same_thread
  echo "$output"
}

result() {
  local reply=null
  if thread_activity | jq -e '.activity == "idle" or .activity == "failed" or .activity == "interrupted"' >/dev/null; then
    reply=$(last_thread_reply fresh | jq -c .reply)
  fi
  same_thread
  echo "$reply"
}

thread_result() {
  local live reply resolved_at
  live=$(thread_activity)
  reply=$(last_thread_reply cached)
  same_thread
  resolved_at=$(jq -c .resolvedAt "$record/metadata.json")
  printf '%s\n' "$live" "$reply" "$resolved_at" | jq -cs '.[0] + .[1] + {resolvedAt:.[2]}'
}

save_resolution() {
  jq -ec --arg session "$session" --argjson resolvedAt "$1" '
    select(.session == $session)
    | .lastResolvedAt = ($resolvedAt // .resolvedAt // .lastResolvedAt)
    | .resolvedAt = $resolvedAt
  ' "$record/metadata.json" >"$record/metadata.tmp"
  mv "$record/metadata.tmp" "$record/metadata.json"
}

lock_thread() {
  # Serialise follow-ups with resolution so a late write cannot close a new turn.
  exec 8>"$record/thread.lock"
  flock -w 30 8 || fail 'another thread update is pending'
}

pr_review_policy() {
  jq -ce '
      .repository as $repository
      | select($repository | strings | test("^[A-Za-z0-9_-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*$"))
      | .prReview | select(.label | strings | test("^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,49}$"))
      | select(.check | strings | length <= 100 and test("[^[:space:]]") and (test("[[:cntrl:]]") | not))
      | select(.watch == null or (
          (.watch.reviewer | strings | test("^[A-Za-z0-9-]{1,39}(\\[bot\\])?$")) and
          (.watch.requiredPrefix | strings | length <= 80 and test("[^[:space:]]") and (test("[\\p{Cc}\\p{Cf}]") | not))
        ))
      | {$repository,label,check} + if .watch == null then {} else {watch:(.watch | {reviewer,requiredPrefix})} end
    ' "$1" || fail 'expected a configured repository and valid prReview settings'
}

write_pr_review_authority() {
  local name=${3%.json} project_directory
  [[ $model =~ $model_pattern ]] || fail 'expected the original restricted worker model and effort'
  jq -e --argjson policy "$1" --arg model "$model" --arg profile "$name" '
    .repository == $policy.repository and .model == $model and (.profile == null or .profile == $profile)
  ' "$record/route.json" >/dev/null || fail 'the original worker route does not match the project and model'
  project_directory=$(jq -er --arg branch "ocfleet/${record##*/ocbox-}" --arg model "$model" '
    select(.branch == $branch and .model == $model) | .project | strings | select(startswith("/"))
  ' "$record/metadata.json") || fail 'expected the original assignment branch, project and model'
  jq -ce --arg owner "$2" --arg worker "${record##*/}" --arg session "$session" --arg container "$container" \
    --arg profile "$name" --arg model "$model" --arg project "$project_directory" '
    . + {binding:{$owner,$worker,$session,$container},$profile,$model,$project}
  ' <<<"$1" >"$record/pr-review-authority.tmp"
  mv "$record/pr-review-authority.tmp" "$record/pr-review-authority.json"
}

allow_pr_review() {
  local config="${XDG_CONFIG_HOME:-$HOME/.config}/ocbox/projects/$1.json" policy directory
  [[ -f $config && ! -L $config && -f $record/route.json && ! -L $record/route.json ]] ||
    fail 'expected a project profile and a restricted worker'
  directory=$(realpath -e -- "$(jq -er '.directory | strings | select(startswith("/"))' "$config")")
  [[ $directory == "$(jq -er .project "$record/metadata.json")" ]] || fail 'the profile is for a different project'
  policy=$(pr_review_policy "$config")
  jq -e '.resolvedAt == null' "$record/metadata.json" >/dev/null || fail 'expected an unresolved assignment'
  same_thread
  write_pr_review_authority "$policy" "$owner" "$1.json"
  jq -c '{worker:.binding.worker,session:.binding.session,approved:true}' "$record/pr-review-authority.json"
}

resolve_thread() {
  if jq -e '.resolvedAt != null' "$record/metadata.json" >/dev/null; then return; fi
  endpoint=$(worker_endpoint)
  thread_activity | jq -e '.activity == "idle" or .activity == "failed" or .activity == "interrupted"' >/dev/null ||
    fail 'expected a verified finished turn with no queued messages or pending permissions'
  same_thread
  save_resolution "$(date +%s%3N)"
}

reopen_thread() {
  if jq -e '.resolvedAt != null' "$record/metadata.json" >/dev/null; then save_resolution null; fi
}

send_follow_up() {
  local prompt
  endpoint=$(worker_endpoint)
  if [[ -f $record/route.json ]]; then activate_proxy; fi
  same_thread
  if [[ $# == 4 ]]; then
    prompt=$(send_automatic_answer "$@") || return 1
  else
    prompt=$(send_task "$1" "${2:-}") || fail 'could not confirm follow-up admission'
    reopen_thread
    if [[ -f $record/questions.json ]]; then
      jq -ec --arg session "$session" --argjson at "$(date +%s%3N)" '
        select(.session == $session) | .lastTrustedInputAt = $at
      ' "$record/metadata.json" >"$record/metadata.tmp"
      mv "$record/metadata.tmp" "$record/metadata.json"
    fi
  fi
  if [[ ${OCBOX_TOOL_ADMISSION:-} == 1 ]]; then
    record_exchange Follow-up "$1" "$prompt" || echo 'ocbox: could not record follow-up history' >&2
  fi
  echo "$prompt"
}

send_automatic_answer() {
  local text=$1 id=$2 event=$3 at=$4
  if [[ -f $record/questions.json ]] && jq -e --arg session "$session" \
    --argjson last "$(jq -c '.lastResolvedAt // 0' "$record/metadata.json")" '
    .thread.session == $session and any(.cards[]; .answer == null and .openedAt > $last)
  ' "$record/questions.json" >/dev/null; then fail 'use answer_question for an open question card'; fi
  jq -e --argjson at "$at" '.resolvedAt == null and $at > (.lastResolvedAt // 0)' "$record/metadata.json" >/dev/null ||
    fail 'the assignment was resolved after this report'
  if thread_activity | jq -e '.activity == "idle"' >/dev/null &&
     activity_api "session/$session/message?type=idle&order=desc&limit=1" |
     jq -e --arg event "$event" --argjson at "$at" '
       .data[0] | .id == $event and .outcome == "succeeded" and .time.created == $at' >/dev/null; then
    same_thread || return 1
    send_task "$text" "$id"
    return
  fi
  # An already admitted answer is a receipt, not permission to start another turn.
  if activity_api "session/$session/message/$id" 2>/dev/null |
       jq -e --arg id "$id" '.data | .id == $id and .type == "user" and .metadata.source == "ocfleet.coordinator-answer"' >/dev/null ||
     activity_api "session/$session/inbox" 2>/dev/null |
       jq -e --arg id "$id" 'any(.data[]; .id == $id and .type == "user" and .payload.metadata.source == "ocfleet.coordinator-answer")' >/dev/null; then
    same_thread || return 1
    jq -cn --arg sessionID "$session" --arg id "$id" '{$sessionID,$id}'
    return
  fi
  fail 'the report is no longer the latest finished turn'
}

send_question_submission() {
  local id=$1 request admission meta
  [[ -n ${OPENCODE_SESSION_ID:-} && -n ${OCBOX_SESSION:-} ]] || fail 'expected an owned thread'
  endpoint=$(worker_endpoint)
  meta=$(jq -c '{resolvedAt, last:(.lastResolvedAt // .resolvedAt // 0)}' "$record/metadata.json")
  request=$(jq -ce --arg id "$id" --arg owner "$owner" --arg session "$session" --arg container "$container" --argjson meta "$meta" '
    select(.thread.owner == $owner and .thread.session == $session and .thread.container == $container)
    | .deliveries[$id] | select(.at > $meta.last and .body.id == $id and ($meta.resolvedAt == null or .reopen == true))
  ' "$record/questions.json") || fail 'no current submission for that question'
  if [[ -f $record/route.json ]]; then activate_proxy; fi
  same_thread
  admission=$(jq -c .body <<<"$request" | api "session/$session/prompt" --json @- |
    jq -ec --arg id "$id" --arg session "$session" '.data | select(.id == $id and .sessionID == $session) | {id,sessionID}') ||
    fail 'could not confirm thread submission'
  if jq -e '.reopen == true' <<<"$request" >/dev/null; then reopen_thread; fi
  echo "$admission"
}

# shellcheck source=coordinator/review.sh
source "$here/coordinator/review.sh"
# shellcheck source=activity.sh
source "$here/activity.sh"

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
    [[ $2 == "${OPENCODE_SESSION_ID:-}" ]] || fail 'expected the current coordinator session'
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
  send)
    [[ $# == 3 || ($# == 7 && $4 == answer && $5 =~ ^msg_[a-f0-9]{64}$ &&
      $6 =~ ^msg_[a-zA-Z0-9]+$ && $7 =~ ^[1-9][0-9]{12}$) ]] || fail 'expected send WORKER TASK' ;;
  question-send) [[ $# == 3 && $3 =~ ^msg_[a-f0-9]{64}$ ]] || fail 'expected question-send WORKER SUBMISSION' ;;
  current-branch)
    [[ $# == 2 && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ && ${OCBOX_SESSION:-} =~ ^ses_[a-zA-Z0-9]+$ ]] ||
      fail 'expected an owned thread for current-branch' ;;
  rename) [[ $# == 3 ]] || fail 'expected rename WORKER TITLE' ;;
  result) [[ $# == 2 || ($# == 3 && $3 == --thread) ]] || fail 'expected result WORKER [--thread]' ;;
  allow-work)
    [[ $# == 2 && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ && ${OCBOX_SESSION:-} =~ ^ses_[a-zA-Z0-9]+$ ]] ||
      fail 'allow-work requires the owning OPENCODE_SESSION_ID and original OCBOX_SESSION' ;;
  allow-pr-review)
    [[ $# == 3 && $3 =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ && ${OPENCODE_SESSION_ID:-} =~ ^ses_[a-zA-Z0-9]+$ &&
       ${OCBOX_SESSION:-} =~ ^ses_[a-zA-Z0-9]+$ ]] ||
      fail 'allow-pr-review requires the owner, original worker session and project profile' ;;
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
  current-branch)
    select_owned_worker "$1"
    branch=$(timeout 5 podman exec --workdir /workspace "$container" git symbolic-ref --quiet --short HEAD) ||
      fail 'could not verify the current branch'
    same_thread
    jq -cn --arg branch "$branch" '{$branch}' ;;
  destroy) select_owned_worker "$1"; remove_worker ;;
  allow-pr-review)
    select_owned_worker "$1"
    lock_thread
    same_thread
    allow_pr_review "$2" ;;
  send|question-send|resolve|reopen|allow-work|sync-work)
    select_owned_worker "$1"
    lock_thread
    same_thread
    if [[ $action == send ]]; then send_follow_up "$2" "${@:4}"; exit 0; fi
    if [[ $action == question-send ]]; then send_question_submission "$2"; exit 0; fi
    if [[ $action == allow-work || $action == sync-work ]]; then
      endpoint=$(worker_endpoint)
      sync_work "$action"
      exit 0
    fi
    if [[ $action == resolve ]]; then resolve_thread; else reopen_thread; fi
    jq -c '{worker,session,resolvedAt}' "$record/metadata.json" ;;
  result|requests|reply|rename)
    select_owned_worker "$1"
    endpoint=$(worker_endpoint) || { [[ $action == result ]] || exit 1; endpoint=; }
    same_thread
    case $action in
      result)
        if [[ ${2:-} == --thread ]]; then thread_result; else result; fi ;;
      requests) requests ;;
      reply) reply "$2" "$3" ;;
      rename) rename_thread "$2" ;;
    esac
    ;;
esac
