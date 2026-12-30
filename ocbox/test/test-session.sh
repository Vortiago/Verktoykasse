#!/usr/bin/env bash
# Exercise the live OpenCode API with a model fixture inside the worker.
source "$(dirname "$0")/fixture.sh"

export OCBOX_CONFIG="$tmp/opencode.json"
cat >"$OCBOX_CONFIG" <<'JSON'
{
  "model": "fixture/echo#medium",
  "plugins": ["/unrelated-host-plugin"],
  "providers": {
    "unrelated": {"name": "Do not copy", "settings": {"apiKey": "unused-fixture-key"}},
    "fixture": {
      "name": "Test fixture",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {"baseURL": "http://127.0.0.1:7812/v1", "apiKey": "fixture"},
      "models": {"echo": {"name": "Echo", "variants": [{"id":"medium", "body":{"effort":"medium"}}]}}
    }
  }
}
JSON
export OPENCODE_SESSION_ID=ses_coordinator
first=$(ocbox spawn --model fixture/echo#medium --title 'Check the token')
second=$(ocbox spawn)
jq -es 'all(.[]; .model == "fixture/echo#medium")' <<<"$first"$'\n'"$second" >/dev/null
worker=$(jq -er .worker <<<"$first")
session=$(jq -er .session <<<"$first")
url=$(jq -er .endpoint <<<"$first")
other_worker=$(jq -er .worker <<<"$second")
other_session=$(jq -er .session <<<"$second")
other_url=$(jq -er .endpoint <<<"$second")
record="$XDG_STATE_HOME/ocbox/$worker"
other="$XDG_STATE_HOME/ocbox/$other_worker"
[[ $url =~ ^http://127\.0\.0\.1:[0-9]+$ && $session == ses_* ]]
[[ $other_url =~ ^http://127\.0\.0\.1:[0-9]+$ && $other_session == ses_* ]]
[[ $other_url != "$url" && $other_session != "$session" ]]
[[ $(<"$record/container") != "$(<"$other/container")" ]]
[[ $(stat -c %a "$record") == 700 && $(stat -c %a "$record/password") == 600 ]]
[[ $first != *"$(<"$record/password")"* ]]

request() {
  curl -q -sS --noproxy '*' --max-time 5 "$@"
}
[[ $(request -o /dev/null -w '%{http_code}' "$url/api/info") == 401 ]]
[[ $(request -K - -o /dev/null -w '%{http_code}' "$url/api/info" <<<"user = opencode:$(<"$other/password")") == 401 ]]
request -f -K - "$url/api/session" <<<"user = opencode:$(<"$record/password")" |
  jq -e --arg id "$session" '(.data | map(.id)) == [$id]' >/dev/null
request -f -K - "$other_url/api/session" <<<"user = opencode:$(<"$other/password")" |
  jq -e --arg id "$other_session" '(.data | map(.id)) == [$id]' >/dev/null
request -f -K - "$url/api/session/$session" <<<"user = opencode:$(<"$record/password")" |
  jq -e --arg id "$session" '.data | .id == $id and .location.directory == "/workspace" and .title == "Check the token"
    and .model.providerID == "fixture" and .model.id == "echo" and .model.variant == "medium"
    and any(.permissions[]; .action == "*" and .effect == "ask")' >/dev/null

start_provider() {
  local target=$1 item=$2 first_token=$3
  podman exec "$target" jq -e '(.providers | keys) == ["fixture"]
    and (.plugins | map(.package)) == ["/opt/ocbox/tasklist-sidecar","/opt/ocbox/summary-sidecar"]
    and all(.plugins[]; .options == {"model":"fixture/echo","effort":"medium"})' /home/worker/.config/opencode/opencode.json >/dev/null
  podman exec -d "$target" node -e "$(cat "$here/model.cjs")" "$item" "$first_token" >/dev/null
  podman exec "$target" curl -fs --retry 5 --retry-connrefused --retry-delay 1 \
    --max-time 3 http://127.0.0.1:7812/ >/dev/null || { echo 'test provider did not start' >&2; exit 1; }
}
start_provider "$worker" token blue-607
start_provider "$other_worker" 'yellow token' yellow-812

# Both sidecars make tool-free requests. Their wording can change independently of this fixture.
podman exec "$worker" curl -fsS --max-time 3 http://127.0.0.1:7812/v1/chat/completions \
  --json '{"model":"echo","messages":[{"role":"user","content":"Unrelated wording"}]}' |
  jq -e '.choices[0].message.content | fromjson | .headline == "Checking the token"
    and .changes[0].subject == "Check the token"' >/dev/null

send_prompt() {
  ocbox send "$1" "Reply with the token: $3" | jq -e --arg id "$2" '.sessionID == $id' >/dev/null
}

check_reply() {
  local answer
  for _ in {1..30}; do
    answer=$(ocbox result "$1")
    if jq -e --arg text "received $2" '.text == $text and .error == null' <<<"$answer" >/dev/null; then
      return
    fi
    sleep 1
  done
  echo "expected the reply for $2 from $1, got $answer" >&2
  exit 1
}
send_prompt "$worker" "$session" blue-607
check_reply "$worker" blue-607
page=$(ocbox messages "$worker" "$OPENCODE_SESSION_ID" "$session")
jq -e '.cursor == {next:null}
  and [.data[] | select(.type == "user") | .text] == ["Reply with the token: blue-607"]
  and [.data[] | select(.type == "assistant") | .content[] | .text] == ["received blue-607"]
  and .data[0].type == "assistant" and (.data[0].time.created | type) == "number"
  and all(.data[]; has("native") or has("credentialID") | not)' <<<"$page" >/dev/null
[[ $page != *"$(<"$record/password")"* && $page != *"$url"* ]]
OCBOX_SESSION="$session" ocbox conversation "$worker" | jq -e '
  [.data[].text] == ["received blue-607", "Reply with the token: blue-607"] and .cursor.next == null' >/dev/null
if ocbox messages "$worker" ses_other "$session" >"$tmp/out" 2>/dev/null; then exit 1; fi
[[ ! -s $tmp/out ]]
if ocbox messages "$worker" "$OPENCODE_SESSION_ID" "$other_session" >"$tmp/out" 2>/dev/null; then exit 1; fi
[[ ! -s $tmp/out ]]
[[ $(ocbox result "$other_worker") == null ]]
for action in result destroy requests sync-work resolve reopen; do
  if OPENCODE_SESSION_ID=ses_other ocbox "$action" "$worker" >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
  grep -q coordinator "$tmp/error"
  [[ ! -s $tmp/out ]]
  if OCBOX_SESSION="$other_session" ocbox "$action" "$worker" >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
  grep -q 'worker session' "$tmp/error"
  [[ ! -s $tmp/out ]]
done
if OPENCODE_SESSION_ID=ses_other ocbox send "$worker" 'Wrong owner' >/dev/null 2>&1; then exit 1; fi
if OPENCODE_SESSION_ID=ses_other ocbox rename "$worker" 'Wrong owner' >/dev/null 2>&1; then exit 1; fi
if OCBOX_SESSION="$other_session" ocbox rename "$worker" 'Wrong session' >/dev/null 2>&1; then exit 1; fi
if ocbox rename "$worker" $'Two\nlines' >/dev/null 2>&1; then exit 1; fi
if ocbox sync-work "$worker" >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'restricted worker' "$tmp/error"

reject_resolution() {
  if ocbox resolve "$1" >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
  grep -q "$2" "$tmp/error"
  [[ ! -s $tmp/out ]]
}
reject_resolution "$other_worker" 'finished turn'
earliest=$(date +%s%3N)
resolution=$(OCBOX_SESSION="$session" ocbox resolve "$worker")
resolved_at=$(jq -er --argjson first "$first" --argjson earliest "$earliest" --argjson now "$(date +%s%3N)" '
  select(. == {worker:$first.worker,session:$first.session,resolvedAt})
  | .resolvedAt | numbers | select(. >= $earliest and . <= $now)' <<<"$resolution")
[[ $(ocbox resolve "$worker") == "$resolution" ]]
OCBOX_SESSION="$session" ocbox rename "$worker" '  Token verification  ' |
  jq -e --arg session "$session" '. == {$session,title:"Token verification"}' >/dev/null
[[ $(ocbox resolve "$worker") == "$resolution" ]]
ocbox list --threads | jq -es --arg worker "$worker" --argjson at "$resolved_at" '
  length == 2 and all(.[]; (has("title") | not) and .resolvedAt == (if .worker == $worker then $at else null end))' >/dev/null
ocbox monitor "$OPENCODE_SESSION_ID" | jq -es --arg worker "$worker" --argjson at "$resolved_at" '
  any(.[]; .worker == $worker and .activity == "idle" and .resolvedAt == $at)' >/dev/null
ocbox result "$worker" --thread | jq -e --argjson at "$resolved_at" '
  . == {activity:"idle",queued:0,lastOutcome:"succeeded",resolvedAt:$at,
       reply:{text:"received blue-607", error:null},requests:[]}' >/dev/null
ocbox reopen "$worker" | jq -e 'has("resolvedAt") and .resolvedAt == null' >/dev/null
ocbox reopen "$worker" | jq -e '.resolvedAt == null' >/dev/null
echo 'ok: explicit resolution is idempotent, survives launcher calls and belongs to one thread'

request -f -K - "$url/api/session/$session/permission" --json '{"action":"skill","resources":["opencode"]}' \
  <<<"user = opencode:$(<"$record/password")" | jq -e '.data.effect == "ask"' >/dev/null
permission=$(ocbox requests "$worker" | jq -er 'select(length == 1) | .[0] | select(.action=="skill") | .id')
ocbox monitor "$OPENCODE_SESSION_ID" | jq -es --arg worker "$worker" '
  any(.[]; .worker == $worker and .activity == "permission") and
  all(.[]; .worker == $worker or .activity != "permission")' >/dev/null
ocbox list --threads | jq -es --arg worker "$worker" '
  any(.[]; .worker == $worker and .activity == "permission" and (has("resources") | not))' >/dev/null
reject_resolution "$worker" 'pending permissions'
ocbox result "$worker" --thread | jq -e --arg id "$permission" '
  .activity == "permission" and .resolvedAt == null and .requests[0].id == $id and .reply.text == "received blue-607"' >/dev/null
ocbox reply "$worker" "$permission" once
ocbox monitor "$OPENCODE_SESSION_ID" | jq -es 'all(.[]; .activity != "permission")' >/dev/null
echo 'ok: a pending permission is visible only on its thread and clears on reply'
request -f -K - "$url/api/session/$session/permission" --json '{"action":"edit","resources":["/workspace/other"]}' \
  <<<"user = opencode:$(<"$record/password")" | jq -e '.data.effect == "ask"' >/dev/null
permission=$(ocbox requests "$worker" | jq -er 'select(length == 1) | .[0] | select(.action=="edit") | .id')
if OPENCODE_SESSION_ID=ses_other ocbox reply "$worker" "$permission" once >/dev/null 2>&1; then exit 1; fi
if ocbox reply "$worker" "$permission" always >/dev/null 2>&1; then exit 1; fi
ocbox reply "$worker" "$permission" reject
ocbox requests "$worker" | jq -e 'length == 0' >/dev/null
request -f -K - "$url/api/session/$session/prompt" --json '{"text":"queued","resume":false}' \
  <<<"user = opencode:$(<"$record/password")" >/dev/null
[[ $(ocbox result "$worker") == null ]]
reject_resolution "$worker" 'finished turn'
send_prompt "$worker" "$session" hold-green-403
send_prompt "$other_worker" "$other_session" yellow-812
check_reply "$other_worker" yellow-812
[[ $(ocbox result "$worker") == null ]]
reject_resolution "$worker" 'finished turn'
ocbox messages "$worker" "$OPENCODE_SESSION_ID" "$session" | jq -e '
  any(.data[]; .type == "user" and .text == "Reply with the token: hold-green-403")
  and (tostring | contains("yellow-812") | not)' >/dev/null
podman exec "$worker" curl -fsS http://127.0.0.1:7812/release >/dev/null
check_reply "$worker" hold-green-403
check_reply "$other_worker" yellow-812
echo 'ok: two authenticated sessions route independent replies in reverse completion order'

reject_prompt() (
  # A refused submission must leave the assignment resolved.
  # shellcheck disable=SC2329
  curl() {
    if [[ $* == */prompt* ]]; then return 22; fi
    command curl "$@"
  }
  export -f curl
  ocbox send "$worker" 'Refused follow-up'
)
resolution=$(ocbox resolve "$worker")
if reject_prompt >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'follow-up admission' "$tmp/error"
[[ $(ocbox resolve "$worker") == "$resolution" ]]

# Fill one page without starting another model turn for each note.
for n in {1..25}; do
  request -f -K - "$url/api/session/$session/synthetic" --json "{\"text\":\"Note $n\",\"resume\":false}" \
    <<<"user = opencode:$(<"$record/password")" >/dev/null
done
send_prompt "$worker" "$session" red-509
check_reply "$worker" red-509
ocbox result "$worker" --thread | jq -e '
  .resolvedAt == null and .reply.text == "received red-509" and .requests == []' >/dev/null
echo 'ok: an accepted follow-up reopens the assignment and a failed send preserves it'
page=$(ocbox messages "$worker" "$OPENCODE_SESSION_ID" "$session")
cursor=$(jq -er '.cursor.next' <<<"$page")
earlier=$(ocbox messages "$worker" "$OPENCODE_SESSION_ID" "$session" "$cursor")
OCBOX_SESSION="$session" ocbox conversation "$worker" "$cursor" | jq -e '
  .data[-1].text == "Reply with the token: blue-607" and all(.data[]; .type == "assistant" or .type == "user")' >/dev/null
jq -es '
  .[0].data[0].content[0].text == "received red-509" and .[1].cursor.next == null
  and .[1].data[-1].text == "Reply with the token: blue-607"
  and [.[].data[] | select(.type == "synthetic") | .text] == [range(25;0;-1) | "Note \(.)"]
  and ([.[].data[].id] | length == (unique | length))' <<<"$page"$'\n'"$earlier" >/dev/null
echo 'ok: the reader follows one live worker and loads earlier messages without duplicates'

for _ in {1..30}; do
  view=$(ocbox monitor "$OPENCODE_SESSION_ID")
  if jq -es --arg first "$session" --arg second "$other_session" '
    (map(.session) | sort) == ([$first,$second] | sort) and all(.[];
      (if .session == $second then "yellow token" else "token" end) as $item
      | .activity == "idle" and .resolvedAt == null and .hasTaskList
      and .title == (if .session == $first then "Token verification" else null end)
      and .headline == "Checking the \($item)" and .pitch == "The worker checked the \($item)."
      and .tasks == [{"subject":"Check the \($item)","status":"completed"}])' <<<"$view" >/dev/null; then
    echo 'ok: both workers publish their own tasks and summaries with the selected test model'
    exit 0
  fi
  sleep 1
done
echo "expected a completed task and a summary from each worker, got $view" >&2
exit 1
