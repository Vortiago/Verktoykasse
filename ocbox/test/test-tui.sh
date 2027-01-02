#!/usr/bin/env bash
# One plugin entry provides the coordinator skill and sidebar in a private OpenCode session.
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
cd "$tmp"
tmp=$(pwd -P)
plugin="$tmp/ocbox"
worker_pid=''

isolated() {
  env -i HOME="$tmp" PATH="$PATH" TERM=xterm-256color "$@"
}

terminal() {
  isolated tmux -S "$tmp/tui.sock" -f /dev/null "$@"
}

cleanup() {
  terminal kill-session -t ocbox 2>/dev/null || true
  if [[ -n $worker_pid ]]; then kill "$worker_pid" 2>/dev/null || true; fi
  rm -r -- "$tmp"
}
trap cleanup EXIT

expect_text() {
  local screen
  for _ in {1..100}; do
    screen=$(terminal capture-pane -p -t ocbox)
    if grep -Eq "$1" <<<"$screen"; then return; fi
    sleep 0.1
  done
  echo "expected $1 in the terminal, got:" >&2
  echo "$screen" >&2
  exit 1
}

expect_reopened() {
  local action=''
  for _ in {1..100}; do
    if [[ -f $tmp/last-action ]]; then action=$(<"$tmp/last-action"); fi
    if [[ $action == 'reopen ocbox-12345678 ses_test' && ! -e $tmp/resolved ]]; then return; fi
    sleep 0.1
  done
  echo "expected the reopen receipt for ocbox-12345678/ses_test, got: ${action:-no receipt}" >&2
  terminal capture-pane -p -t ocbox >&2
  exit 1
}

mkdir -p .config/opencode "$plugin" "$tmp/bin"
cat >"$tmp/bin/podman" <<'FIXTURE'
#!/bin/sh
test "$1" = port && cat "$HOME/worker-port"
FIXTURE
chmod +x "$tmp/bin/podman"
export PATH="$tmp/bin:$PATH"
cp -r "$source_dir"/{package.json,index.ts,model-ref.ts,worker-models.ts,threads.ts,sidebar.ts,tui.tsx,skills,coordinator,background,questions,review,proxy} "$plugin/"
# The terminal runs in a private home with no Podman state. Only the launcher is a fixture.
cat >"$plugin/ocbox.sh" <<'FIXTURE'
set -eu
[[ -f $HOME/coordinator ]] || exit 0
if [[ $1 == monitor ]]; then
  [[ $2 == "$(<"$HOME/coordinator")" ]]
else
  [[ $OPENCODE_SESSION_ID == "$(<"$HOME/coordinator")" && $OCBOX_SESSION == ses_test && $2 == ocbox-12345678 ]]
  echo "$1 $2 $OCBOX_SESSION" >"$HOME/last-action"
  case $1 in
    resolve) echo 123 >"$HOME/resolved" ;;
    reopen) rm "$HOME/resolved" ;;
    *) exit 1 ;;
  esac
fi
at=null
if [[ -e $HOME/resolved ]]; then at=$(<"$HOME/resolved"); fi
activity=idle
if [[ -e $HOME/row-activity ]]; then activity=$(<"$HOME/row-activity"); fi
title="Check the installation guide"
if [[ -e $HOME/row-title ]]; then title=$(<"$HOME/row-title"); fi
jq -cn --argjson resolvedAt "$at" --arg title "$title" --arg activity "$activity" \
  '{worker:"ocbox-12345678",session:"ses_test",status:"running",project:"/repos/Example/main",
  $title,headline:"Checking sources",pitch:"Fixture summary",tasks:[{subject:"Check fixture metadata",status:"completed"}],
  $activity,$resolvedAt}'
if [[ $1 == monitor ]]; then
  if [[ -e $HOME/extra-rows ]]; then cat "$HOME/extra-rows"; fi
  echo "$activity" >"$HOME/last-monitor-activity"
fi
FIXTURE
jq -n --arg plugin "$plugin" '{plugins:[$plugin]}' >.config/opencode/opencode.json
echo '{"highlights":false}' >.config/opencode/cli.json
body=$(jq -cn --arg directory "$tmp" '{title:"Sidebar test",location:{$directory}}')
session=$(isolated opencode api --standalone post /api/session --data "$body" | jq -er .data.id)
# Activation waits for plugin setup. A cold skill listing can still be empty.
isolated opencode api --standalone post "/api/experimental/session/$session/skill" --data '{"id":"ocfleet","resume":false}'
isolated opencode api --standalone get "/api/session/$session/message" | jq -e \
  --arg launcher "$plugin/ocbox.sh" --rawfile instructions "$plugin/skills/ocfleet/SKILL.md" '
  .data | length == 1 and (.[0] | .type == "skill" and .skill == "ocfleet"
    and (.text | contains($instructions | rtrimstr("\n")) and ((index("coordinator") // length) < index("spawn "))
      and contains("bash \($launcher | @sh)") and contains("monitor \"$OPENCODE_SESSION_ID\"")
      and contains("spawn_thread") and contains("send_thread") and contains("thread_result")
      and contains("set_thread_resolution") and contains("allowWork") and contains("requestID") and contains("messages ")))' >/dev/null
[[ ! -e .config/opencode/skills/ocfleet ]]
echo 'ok: the plugin supplies the ocfleet skill and the local launcher without a separate install'
terminal new-session -d -s ocbox -x 160 -y 40 opencode --standalone --session "$session"
expect_text 'Threads · 0 +/threads'
expect_text 'Build ·'
terminal send-keys -t ocbox BTab
expect_text 'Plan ·'
terminal send-keys -t ocbox BTab
expect_text 'Coordinator ·'
echo 'ok: Build remains the default and Shift+Tab selects Coordinator beside Plan'
open_panel() {
  terminal send-keys -t ocbox -l "$1"
  expect_text '/(threads|workers) +Show threads'
  terminal send-keys -t ocbox Enter
  expect_text 'Threads +Close · esc'
}
open_panel /threads
expect_text 'No threads for this session\.'
terminal send-keys -t ocbox Escape
expect_text 'Threads · 0 +/threads'
echo 'ok: the sidebar shows the thread count and /threads opens the panel'

echo "$session" >"$tmp/coordinator"
open_panel /workers
expect_text 'Resolve or reopen · r'
terminal send-keys -t ocbox r
expect_text 'Resolve · 12345678 · Check the installation guide'
terminal send-keys -t ocbox Enter
expect_text 'Resolve Check the installation guide\?'
expect_text 'Cancel +Resolve'
terminal send-keys -t ocbox Enter
expect_text 'Resolved'
[[ -s $tmp/resolved ]]
terminal send-keys -t ocbox r
expect_text 'Reopen · 12345678 · Check the installation guide'
terminal send-keys -t ocbox Enter
expect_reopened
expect_text 'Idle'
[[ ! -e $tmp/resolved ]]
echo 'ok: /workers still opens the panel to resolve and reopen a thread'
terminal send-keys -t ocbox Escape
terminal resize-window -t ocbox -x 132 -y 40
expect_text 'Threads · 1 +/threads'
expect_text 'Check the installation guide'
expect_text 'Idle'
screen=$(terminal capture-pane -p -t ocbox)
if grep -q '12345678' <<<"$screen"; then
  echo 'the narrow sidebar row displays the worker ID' >&2
  exit 1
fi
terminal send-keys -t ocbox BTab
expect_text '(Build|Plan) ·'
echo 'ok: Shift+Tab switches away from Coordinator in the same session'

echo '1234567890123456789012345678901234567' >"$tmp/row-title"
expect_text '1234567890123456789012345678901234567'
echo 'Install guide' >"$tmp/row-title"
cat >"$tmp/extra-rows" <<'ROWS'
{"worker":"ocbox-12345679","session":"ses_idle","title":"Idle neighbour","status":"running","activity":"idle"}
{"worker":"ocbox-12345680","session":"ses_active","title":"Active thread","status":"running","activity":"busy","resolvedAt":123,"needsAnswer":1}
{"worker":"ocbox-12345681","session":"ses_wait","title":"Permission wait","status":"running","activity":"permission","resolvedAt":123}
{"worker":"ocbox-12345682","session":"ses_unknown","title":"Unknown thread","status":"running","activity":"unknown"}
{"worker":"ocbox-12345683","session":"ses_hidden","title":"Hidden thread","status":"running","activity":"idle","resolvedAt":123}
ROWS
expect_text 'Threads · 5 +/threads'
expect_text 'Needs your answer'
screen=$(terminal capture-pane -p -t ocbox)
[[ $screen == *"Permission wait"*"Active thread"*"Unknown thread"*"Install guide"*"Idle neighbour"* ]]
if grep -q 'Hidden thread' <<<"$screen"; then exit 1; fi
node -e '
  const lines = process.argv[1].split("\n")
  for (const title of ["Install guide", "Active thread", "Permission wait", "Unknown thread"]) {
    const i = lines.findIndex(line => line.includes(title))
    if (i < 0 || lines[i].includes("[Resolve]") || lines[i+1].includes("[Resolve]") !== (title === "Install guide")) process.exit(1)
  }
' "$screen"
click_pane() {
  terminal send-keys -t ocbox -l "$(printf '\033[<0;%d;%dM' "$1" "$2")"
  terminal send-keys -t ocbox -l "$(printf '\033[<0;%d;%dm' "$1" "$2")"
}
click_text() {
  local coords screen x y
  for _ in {1..100}; do
    screen=$(terminal capture-pane -p -t ocbox)
    if [[ $screen == *"$1"* ]]; then
      coords=$(node -e '
        const lines = process.argv[1].split("\n")
        const text = process.argv[2]
        const row = lines.findIndex(line => line.includes(text))
        if (row < 0) process.exit(1)
        console.log([...lines[row].slice(0, lines[row].indexOf(text))].length + 2, row + 1)
      ' "$screen" "$1")
      read -r x y <<<"$coords"
      click_pane "$x" "$y"
      return
    fi
    sleep 0.1
  done
  echo "expected click target $1 in the terminal, got:" >&2
  echo "$screen" >&2
  exit 1
}
expect_gone() {
  local screen
  for _ in {1..100}; do
    screen=$(terminal capture-pane -p -t ocbox)
    if ! grep -Fq "$1" <<<"$screen"; then return; fi
    sleep 0.1
  done
  echo "expected $1 to close, got:" >&2
  echo "$screen" >&2
  exit 1
}
click_sidebar_resolve() {
  local coords x y
  for _ in {1..100}; do
    if coords=$(node -e '
      const lines = process.argv[1].split("\n")
      const title = lines.findIndex(line => line.includes("Install guide"))
      if (title < 0) process.exit(1)
      const row = title + 1
      const action = lines[row].indexOf("[Resolve]")
      if (action < 0) process.exit(1)
      console.log([...lines[row].slice(0, action)].length + 2, row + 1)
    ' "$(terminal capture-pane -p -t ocbox)"); then
      read -r x y <<<"$coords"
      click_pane "$x" "$y"
      expect_text 'Resolve Install guide\?'
      return
    fi
    sleep 0.1
  done
  echo 'did not find the Resolve action on the progress line' >&2
  exit 1
}
sidebar_cancel_coordinates() {
  expect_text 'Cancel +Resolve'
  node -e '
    const assert = require("node:assert/strict")
    const lines = process.argv[1].split("\n")
    const title = lines.findIndex(line => line.includes("Resolve Install guide?"))
    assert.ok(title >= 0)
    const left = lines[title].indexOf("Resolve Install guide?")
    const footer = lines.findIndex((line, i) => i > title && /Cancel +Resolve\b/.test(line.slice(left)))
    assert.ok(footer > title)
    const buttons = /Cancel +Resolve\b/.exec(lines[footer].slice(left))
    const cancel = left + buttons.index
    const right = cancel + buttons[0].length
    const dialogBody = lines.slice(title + 1, footer).map(line => line.slice(left, right)).join("\n")
    assert.match(dialogBody, /This hides the assignment/)
    assert.doesNotMatch(dialogBody, /\bSearch\b/)
    console.log([...lines[footer].slice(0, cancel)].length + 2, footer + 1)
  ' "$(terminal capture-pane -p -t ocbox)"
}
wait_for_confirmation_close() {
  for _ in {1..100}; do
    if ! grep -Fq 'Resolve Install guide?' <<<"$(terminal capture-pane -p -t ocbox)"; then return; fi
    sleep 0.1
  done
  echo 'the sidebar confirmation did not close' >&2
  exit 1
}
rm -f "$tmp/last-action"
for dismissal in escape cancel outside; do
  click_sidebar_resolve
  read -r cancel_x cancel_y < <(sidebar_cancel_coordinates)
  [[ ! -e $tmp/last-action && ! -e $tmp/resolved ]]
  case $dismissal in
    escape) terminal send-keys -t ocbox Escape ;;
    cancel) click_pane "$cancel_x" "$cancel_y" ;;
    outside) click_pane 5 5 ;;
  esac
  wait_for_confirmation_close
  [[ ! -e $tmp/last-action && ! -e $tmp/resolved ]]
done
echo 'ok: the selected assignment has a non-searchable confirmation; opening or dismissing it never resolves it'
wait_for_sidebar_activity() {
  for _ in {1..100}; do
    if [[ $(<"$tmp/last-monitor-activity") == "$1" ]]; then return; fi
    sleep 0.1
  done
  echo "the monitor did not read $1" >&2
  exit 1
}
for activity in busy queued; do
  echo idle >"$tmp/row-activity"
  rm -f "$tmp/last-action"
  click_sidebar_resolve
  echo "$activity" >"$tmp/row-activity"
  terminal send-keys -t ocbox Enter
  wait_for_confirmation_close
  wait_for_sidebar_activity "$activity"
  expect_text 'no longer ready to resolve'
  [[ ! -e $tmp/last-action && ! -e $tmp/resolved ]]
done
echo idle >"$tmp/row-activity"
click_sidebar_resolve
echo failed >"$tmp/row-activity"
wait_for_sidebar_activity failed
terminal send-keys -t ocbox Enter
expect_text 'Threads · 4 +/threads'
[[ $(<"$tmp/last-action") == 'resolve ocbox-12345678 ses_test' ]]
if grep -q 'Install guide' <<<"$(terminal capture-pane -p -t ocbox)"; then exit 1; fi
open_panel /threads
expect_text 'Resolve or reopen · r'
terminal send-keys -t ocbox r
expect_text 'Reopen · 12345678 · Install guide'
expect_text 'Search'
terminal send-keys -t ocbox -l 'Install guide'
terminal send-keys -t ocbox Enter
# Closing the panel cancels a pending action while it rechecks the worker.
expect_reopened
terminal send-keys -t ocbox Escape
expect_text 'Threads · 5 +/threads'
[[ $(<"$tmp/last-action") == 'reopen ocbox-12345678 ses_test' ]]
echo 'ok: sorted sidebar, direct resolve bound to the original row, and resolved assignments reopen from /threads'

click_text 'Install guide'
expect_text 'Details · Install guide'
expect_text 'Fixture summary'
expect_text 'Done · Check fixture metadata'
click_text '[Back]'
expect_text 'Threads +Close · esc'
expect_gone 'Check fixture metadata'
click_text 'Idle neighbour'
expect_text 'Details · Idle neighbour'
sed 's/"ses_idle","title":"Idle neighbour","status":"running","activity":"idle"/"ses_idle","title":"Idle neighbour","status":"running","activity":"busy"/' \
  "$tmp/extra-rows" >"$tmp/activity-rows"
mv "$tmp/activity-rows" "$tmp/extra-rows"
expect_text 'Working'
expect_text 'Details · Idle neighbour'
click_text '[Back]'
expect_text '› Idle neighbour'
sed 's/"ses_idle"/"ses_replaced"/' "$tmp/extra-rows" >"$tmp/activity-rows"
mv "$tmp/activity-rows" "$tmp/extra-rows"
expect_gone '› Idle neighbour'
terminal send-keys -t ocbox Enter
expect_text 'Threads +Close · esc'
echo 'ok: sidebar and list open exact details; selection survives a reorder and does not follow a replacement session'

filter_threads() {
  terminal send-keys -t ocbox f
  expect_text 'Find threads'
  terminal send-keys -t ocbox -l "$1"
  terminal send-keys -t ocbox Enter
  expect_text "Filter: $1"
}
filter_threads 'hidden thread'
expect_text '› Hidden thread'
expect_gone 'Idle neighbour'
terminal send-keys -t ocbox Enter
expect_text 'Details · Hidden thread'
expect_text '\[Reopen\]'
click_text '[Back]'
click_text '[Clear]'
expect_gone 'Filter: hidden thread'
for i in {00..27}; do
  jq -cn --arg i "$i" '{worker:("ocbox-000000"+$i),session:("ses_scroll"+$i),title:("Scroll row "+$i),
    status:"running",activity:"idle"}' >>"$tmp/extra-rows"
done
filter_threads 'scroll row'
expect_text '› Scroll row 00'
for _ in {1..22}; do terminal send-keys -t ocbox Down; done
expect_text '› Scroll row 22'
terminal send-keys -t ocbox Enter
expect_text 'Details · Scroll row 22'
terminal send-keys -t ocbox Escape
expect_gone 'Close · esc'
echo 'ok: the filtered full inventory includes resolved work; keyboard selection scrolls and opens the highlighted assignment'

open_conversation() {
  filter_threads 'Install guide'
  expect_text '› Install guide'
  terminal send-keys -t ocbox Enter
  expect_text 'Details · Install guide'
  terminal send-keys -t ocbox o
  expect_text '\[Back\] +Install guide +Close · esc'
}
for width in 132 72; do
  terminal resize-window -t ocbox -x "$width" -y 24
  open_panel /threads
  expect_text 'Resolve or reopen · r'
  terminal send-keys -t ocbox r
  expect_text 'Resolve or reopen an assignment'
  terminal send-keys -t ocbox Escape
  expect_gone 'Resolve or reopen an assignment'
  expect_text 'Threads +Close · esc'
  open_conversation
  if [[ $width == 132 ]]; then
    terminal send-keys -t ocbox -l 'Saved draft text'
  fi
  expect_text 'Saved draft text'
  terminal send-keys -t ocbox Escape
  expect_gone 'Close · esc'
  open_panel /workers
  open_conversation
  expect_text 'Saved draft text'
  click_text '[Back]'
  expect_text 'Details · Install guide'
  terminal send-keys -t ocbox o
  expect_text 'Saved draft text'
  click_text 'Close · esc'
  expect_gone 'Close · esc'
  open_panel /threads
  click_text 'Close · esc'
  expect_gone 'Close · esc'
done
[[ $(<"$tmp/last-action") == 'reopen ocbox-12345678 ses_test' ]]
echo 'ok: Escape dismisses the top modal first; Back preserves the draft; Close and Escape return focus to the composer'

# Exercise exchange against a trusted launch receipt and ordinary worker history, with reports off.
state="$tmp/.local/state/ocbox"
record="$state/ocbox-12345678"
mkdir -p "$record" "$state/tasks/$session"
container=$(printf '0%.0s' {1..64})
printf '%s\n' "$session" >"$record/coordinator"
printf '%s\n' "$container" >"$record/container"
echo fixture >"$record/password"
echo '{"worker":"ocbox-12345678","session":"ses_test"}' >"$record/metadata.json"
echo '{"worker":"ocbox-12345678","session":"ses_test","promptID":"msg_assignment","task":"Assigned offline checklist"}' \
  >"$state/tasks/$session/initial.json"
jq -n --arg owner "$session" --arg container "$container" --arg id "msg_$container" '
  {thread:{$owner,$container,worker:"ocbox-12345678",session:"ses_test"},cards:[],
   deliveries:{($id):{at:1,body:{$id}}}}' >"$record/questions.json"
node - "$tmp" <<'WORKER' &
const { createServer } = require("node:http")
const { existsSync, writeFileSync } = require("node:fs")
const folder = process.argv[2]
const server = createServer((req, res) => {
  if (req.method !== "GET") {
    writeFileSync(`${folder}/unexpected-worker-write`, req.method)
    return res.writeHead(405).end()
  }
  if (req.headers.authorization !== `Basic ${Buffer.from("opencode:fixture").toString("base64")}`) return res.writeHead(403).end()
  const prefix = "/api/session/ses_test"
  const url = new URL(req.url, "http://localhost")
  const rows = [
    { id: "msg_direct", type: "user", text: "Direct human fixture" },
    { id: "msg_idle", type: "idle", outcome: "succeeded" },
    { id: "msg_reply", type: "assistant", content: [
      { type: "reasoning", text: "PRIVATE FIXTURE REASONING" },
      { type: "text", text: "Worker completed the offline checklist" },
    ] },
    { id: "msg_shell", type: "synthetic", text: "PRIVATE SHELL OUTPUT",
      metadata: { source: "shell", shellID: "sh_fixture", state: "completed" } },
    ...Array.from({ length: 340 }, (_, index) => ({ id: `msg_tool${index}`, type: "assistant",
      content: [{ type: "tool", text: "RAW FIXTURE TOOL" }] })),
    { id: "msg_assignment", type: "user", text: "Assigned offline checklist" },
  ].map((message, i) => ({ ...message, time: { created: 1000 - i } }))
  res.setHeader("Content-Type", "application/json")
  if (url.pathname === `${prefix}/message`) {
    const type = url.searchParams.get("type")
    if (type === "user" && existsSync(`${folder}/fail-history`)) return res.writeHead(503).end()
    const filtered = type ? rows.filter(row => row.type === type) : rows
    const start = Number(url.searchParams.get("cursor") || 0)
    const end = start + Number(url.searchParams.get("limit") || 64)
    return res.end(JSON.stringify({ data: filtered.slice(start, end), cursor: { next: end < filtered.length ? String(end) : null } }))
  }
  const data = url.pathname === prefix ? { id: "ses_test", title: "Install guide", location: { directory: "/workspace" }, time: { created: 1 } } :
    url.pathname === `${prefix}/permission` ? [] : undefined
  if (data === undefined) return res.writeHead(404).end()
  res.end(JSON.stringify({ data }))
})
server.listen(0, "127.0.0.1", () => writeFileSync(`${folder}/worker-port`, `127.0.0.1:${server.address().port}\n`))
WORKER
worker_pid=$!

for width in 72 132; do
  terminal resize-window -t ocbox -x "$width" -y 24
  open_panel /threads
  open_conversation
  expect_text 'Direct human fixture'
  expect_text 'Saved draft text'
  click_text '[Back]'
  expect_text 'Details · Install guide'
  if [[ $width == 72 ]]; then
    terminal send-keys -t ocbox e
  else
    click_text 'Coordinator exchange · e'
  fi
  expect_text 'Exchange · Install guide.*Close · esc'
  expect_text 'Assigned to Thread · Sender unverified'
  expect_text 'Thread · Assignment reply'
  expect_text 'Worker completed the offline checklist'
  screen=$(terminal capture-pane -p -t ocbox)
  [[ $screen == *"Assigned offline checklist"*"Worker completed the offline checklist"* ]]
  [[ $screen != *"Direct human fixture"* && $screen != *"PRIVATE FIXTURE REASONING"* && $screen != *"Saved draft text"* &&
    $screen != *"PRIVATE SHELL OUTPUT"* && $screen != *"RAW FIXTURE TOOL"* ]]
  if [[ $width == 72 ]]; then
    terminal send-keys -t ocbox Escape
  else
    click_text 'Close · esc'
  fi
  expect_gone 'Close · esc'
done
open_panel /workers
open_conversation
expect_text 'Direct human fixture'
click_text '[Back]'
expect_text 'Details · Install guide'
terminal send-keys -t ocbox e
expect_text 'Worker completed the offline checklist'
touch "$tmp/fail-history"
expect_text 'Some exchange history could not be read\.'
expect_text 'Worker completed the offline checklist'
rm "$tmp/fail-history"
expect_gone 'Some exchange history could not be read.'
expect_text 'Worker completed the offline checklist'
echo ses_other >"$record/coordinator"
expect_text 'Exchange unavailable for this session'
expect_gone 'Worker completed the offline checklist'
[[ ! -e $tmp/unexpected-worker-write && $(<"$tmp/last-action") == 'reopen ocbox-12345678 ses_test' ]]
terminal send-keys -t ocbox Escape
expect_gone 'Close · esc'
echo 'ok: exchange is read-only, shows verified directions, excludes direct input and reasoning, and clears when ownership changes'

terminal resize-window -t ocbox -x 156 -y 40
printf '%s\n' "$session" >"$record/coordinator"
jq '.cards = [{id:"fixture-focus",text:"Which fixture mode?",options:["First","Second"],openedAt:2,needsUser:false}]' \
  "$record/questions.json" >"$record/questions.fixture"
mv "$record/questions.fixture" "$record/questions.json"
open_panel /threads
open_conversation
expect_text 'Saved draft text'
click_text 'Saved draft text'
terminal send-keys -t ocbox -l 'edit-after-click'
expect_text 'Sedit-after-clickaved draft text'

# An inactive left pane must gain focus before Options can open.
click_text '[Options]'
terminal send-keys -t ocbox -l 'left-focus-draft'
expect_text '^.{0,10}left-focus-draft'
expect_gone 'Search'
click_text '[Options]'
expect_text 'Search'
terminal send-keys -t ocbox Escape
expect_gone 'Search'
expect_text '\[Back\] +Install guide +Close · esc'
click_text 'Sedit-after-clickaved draft text'
terminal send-keys -t ocbox -l 'return-'
expect_text 'Sreturn-edit-after-clickaved draft text'
expect_text '^.{0,10}left-focus-draft'
terminal send-keys -t ocbox Escape
expect_gone 'Close · esc'
[[ ! -e $tmp/unexpected-worker-write && $(<"$tmp/last-action") == 'reopen ocbox-12345678 ses_test' ]]
echo 'ok: clicks position the draft cursor and restore editor focus after the left-pane Options dialog'
