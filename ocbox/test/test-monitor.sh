#!/usr/bin/env bash
# Coordinators in the same checkout must see separate sessions and sidecar output.
# shellcheck source=fixture.sh
source "$(dirname "$0")/fixture.sh"

monitor() { OPENCODE_SESSION_ID=$1 ocbox monitor "$1"; }

empty=$(monitor ses_one)
[[ -z $empty ]]
threads=$(ocbox list --threads)
[[ -z $threads ]]
if ocbox list --threads extra 2>/dev/null; then exit 1; fi
if ocbox monitor '../ses_one' 2>/dev/null; then exit 1; fi
if ocbox spawn --title '   ' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'thread title' "$tmp/error"
printf '%s\0' '{"id":"ses_other","title":"private"}' '{}' '{}' |
  jq -Rsc --argjson meta '{"session":"ses_one"}' --arg status running -f "$here/../monitor.jq" |
  jq -e 'has("title") and .title == null' >/dev/null
if ocbox spawn 'No model' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'OCBOX_CONFIG' "$tmp/error"

printf '%s\0' '{}' '{"data":{"list":{"tasks":{"x":{"status":"completed","subject":"Invalid"}}}}}' \
  '{"data":{"results":{"columns":["A","B","C"],"rows":[["Time","1s","2s","3s"]]}}}' |
  jq -Rsc --argjson meta '{"session":"ses_one"}' --arg status running -f "$here/../monitor.jq" |
  jq -e '.hasTaskList == false and .tasks == [] and .results == null and .markdown == false' >/dev/null
printf '%s\0' '{}' '{"data":{"list":{"tasks":[]}}}' '{"data":{"markdown":true,"pitch":"**Ready**"}}' |
  jq -Rsc --argjson meta '{"session":"ses_one"}' --arg status running -f "$here/../monitor.jq" |
  jq -e '.hasTaskList == true and .tasks == [] and .markdown == true and .pitch == "**Ready**"' >/dev/null
printf '%s\0' '{}' '{"data":{"list":{"tasks":[{"subject":"Bad","status":"invalid"}]}}}' '{}' |
  jq -Rsc --argjson meta '{"session":"ses_one"}' --arg status running -f "$here/../monitor.jq" |
  jq -e '.hasTaskList == false and .tasks == []' >/dev/null

listed_thread() {
  printf '%s\0' "$1" '{}' |
  jq -Rsc --argjson meta '{"session":"ses_one"}' --arg coordinator ses_parent --arg status running \
    --argjson live '{"activity":"idle","queued":0,"lastOutcome":"succeeded"}' -f "$here/../monitor.jq"
}
listed_thread '{"id":"ses_one","idleSince":42,"outcome":"succeeded","resolvedAt":42}' |
  jq -e '.activity == "idle" and has("resolvedAt") and .resolvedAt == null and (has("completedAt") | not)' >/dev/null
listed_thread '{"id":"ses_one","idleSince":42,"outcome":"interrupted","busySince":51}' |
  jq -e '.activity == "idle" and .resolvedAt == null' >/dev/null

first=$(OPENCODE_SESSION_ID=ses_one ocbox spawn)
second=$(OPENCODE_SESSION_ID=ses_two ocbox spawn)
worker=$(jq -er .worker <<<"$first")
session=$(jq -er .session <<<"$first")
other=$(jq -er .worker <<<"$second")
podman exec "$worker" jq -e '(has("model") or has("providers") | not)
  and (.plugins | map(.package)) == ["/opt/ocbox/tasklist-sidecar","/opt/ocbox/summary-sidecar"]
  and all(.plugins[]; .options == {})' /home/worker/.config/opencode/opencode.json >/dev/null
if OPENCODE_SESSION_ID=ses_one ocbox monitor ses_two 2>/dev/null; then exit 1; fi
[[ -z $(monitor ses_other) ]]
monitor ses_two | jq -es --arg other "$other" '
  length == 1 and .[0].worker == $other and .[0].status == "running"
  and .[0].activity == "unknown" and .[0].hasTaskList == false and .[0].tasks == []' >/dev/null

failed_inspection() (
  export exists_code=$1
  # The launcher runs in a child Bash process.
  # shellcheck disable=SC2329
  podman() {
    if [[ $1 == inspect ]]; then return 125; fi
    if [[ $1 == container && $2 == exists ]]; then return "$exists_code"; fi
    command podman "$@"
  }
  export -f podman
  monitor ses_one
)
failed_inspection 0 | jq -e '.status == "unavailable" and .activity == "unknown"' >/dev/null
failed_inspection 125 | jq -e '.status == "unavailable"' >/dev/null
failed_inspection 1 | jq -e '.status == "missing"' >/dev/null

podman exec -i "$worker" bash -es -- "$session" <<'WORKER'
mkdir -p "$HOME/.opencode/tasklist-sidecar/sessions" "$HOME/.opencode/summary-sidecar"
cd "$HOME/.opencode"
echo "{\"id\":\"$1\",\"title\":\"Test review\",\"busySince\":1,\"subagents\":[{\"title\":\"private\"}]}" >"tasklist-sidecar/sessions/$1.json"
echo '{"data":{"list":{"tasks":[{"subject":"Run tests","status":"in_progress","source":"private"},
  {"subject":"Read files","status":"completed"},{"subject":"Invalid","status":"made_up"}]}}}' >"tasklist-sidecar/$1.json"
echo '{"data":{"headline":"Reviewing tests","pitch":"Waiting for the tests.","extra":"private",
  "results":{"scope":"Two builds","columns":["Before","After"],"rows":[["Time","8s","5s"]],"note":"private"}}}' >"summary-sidecar/$1.json"
echo '{"data":{"headline":"private"}}' >summary-sidecar/ses_other.json
WORKER

view=$(monitor ses_one)
jq -es --arg worker "$worker" --arg session "$session" '
  length == 1 and (.[0] | .worker == $worker and .session == $session
   and .activity == "unknown" and .status == "running"
  and .title == "Test review" and .hasTaskList and .headline == "Reviewing tests" and .pitch == "Waiting for the tests."
  and .results == {"scope":"Two builds","columns":["Before","After"],"rows":[["Time","8s","5s"]]}
  and .tasks == [{"subject":"Run tests","status":"in_progress"},{"subject":"Read files","status":"completed"}])' \
  <<<"$view" >/dev/null
[[ $view != *private* && $view != *endpoint* && $view != *password* ]]
summary="/home/worker/.opencode/summary-sidecar/$session.json"
podman exec "$worker" touch -a -d @1 "$summary"
ocbox list | jq -es 'length == 2 and all(has("endpoint") and (has("headline") or has("coordinator") | not))' >/dev/null
ocbox list --threads | jq -es --argjson first "$first" --argjson second "$second" '
  length == 2 and
  any(.[]; . == (($first | del(.endpoint)) + {coordinator:"ses_one", status:"running",
     activity:"unknown", queued:0, lastOutcome:null, resolvedAt:null, completed:1, total:2})) and
  any(.[]; . == (($second | del(.endpoint)) + {coordinator:"ses_two", status:"running",
     activity:"unknown", queued:0, lastOutcome:null, resolvedAt:null, completed:0, total:0}))' >/dev/null
[[ $(podman exec "$worker" stat -c %X "$summary") == 1 ]]

podman exec "$worker" bash -ec '
  cd "$HOME/.opencode"
  echo broken >"summary-sidecar/$1.json"
  echo "{\"id\":\"$1\",\"busySince\":null,\"idleSince\":5,\"outcome\":\"failed\"}" >"tasklist-sidecar/sessions/$1.json"
' bash "$session"
monitor ses_one | jq -e '.activity == "unknown" and (.tasks | length) == 2 and .headline == null' >/dev/null
podman stop --time 1 "$worker" >/dev/null
monitor ses_one | jq -e '.status == "exited" and .activity == "unknown" and .tasks == []' >/dev/null
ocbox list --threads | jq -es 'any(.[]; .coordinator == "ses_one" and .status == "exited"
  and .activity == "unknown" and .total == 0)' >/dev/null
ocbox destroy "$worker"
[[ -z $(monitor ses_one) ]]
monitor ses_two | jq -e --arg other "$other" '.worker == $other' >/dev/null
echo 'invalid coordinator' >"$XDG_STATE_HOME/ocbox/$other/coordinator"
ocbox list --threads | jq -es 'length == 1 and .[0].coordinator == null' >/dev/null
echo 'ok: the monitor isolates coordinators and handles missing, broken and stopped sidecars'
