#!/usr/bin/env bash
# One plugin entry provides the coordinator skill and sidebar in a private OpenCode session.
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
cd "$tmp"
tmp=$(pwd -P)
plugin="$tmp/ocbox"

isolated() {
  env -i HOME="$tmp" PATH="$PATH" TERM=xterm-256color "$@"
}

terminal() {
  isolated tmux -S "$tmp/tui.sock" -f /dev/null "$@"
}

cleanup() {
  terminal kill-session -t ocbox 2>/dev/null || true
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

mkdir -p .config/opencode "$plugin"
cp -r "$source_dir"/{package.json,index.ts,threads.ts,sidebar.ts,tui.tsx,skills,coordinator} "$plugin/"
# The terminal runs in a private home with no Podman state. Only the launcher is a fixture.
cat >"$plugin/ocbox.sh" <<'FIXTURE'
set -eu
[[ -f $HOME/coordinator ]] || exit 0
if [[ $1 == monitor ]]; then
  [[ $2 == "$(<"$HOME/coordinator")" ]]
else
  [[ $OPENCODE_SESSION_ID == "$(<"$HOME/coordinator")" && $OCBOX_SESSION == ses_test && $2 == ocbox-12345678 ]]
  case $1 in
    resolve) echo 123 >"$HOME/resolved" ;;
    reopen) rm "$HOME/resolved" ;;
    *) exit 1 ;;
  esac
fi
at=null
if [[ -e $HOME/resolved ]]; then at=$(<"$HOME/resolved"); fi
jq -cn --argjson resolvedAt "$at" '{worker:"ocbox-12345678",session:"ses_test",status:"running",project:"/repos/Example/main",
  title:"Check the installation guide",headline:"Checking sources",activity:"idle",$resolvedAt,
  tasks:[{subject:"Review",status:"completed"},{subject:"Verify",status:"pending"}]}'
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
expect_text 'Resolved'
[[ -s $tmp/resolved ]]
terminal send-keys -t ocbox r
expect_text 'Reopen · 12345678 · Check the installation guide'
terminal send-keys -t ocbox Enter
expect_text 'Idle'
[[ ! -e $tmp/resolved ]]
echo 'ok: /workers still opens the panel to resolve and reopen a thread without a checklist'
terminal send-keys -t ocbox Escape
terminal resize-window -t ocbox -x 132 -y 40
expect_text 'Threads · 1 +/threads'
expect_text 'Check the installation'
expect_text 'Idle · 1/2'
screen=$(terminal capture-pane -p -t ocbox)
if grep -q '12345678' <<<"$screen"; then
  echo 'the narrow sidebar row displays the worker ID' >&2
  exit 1
fi
terminal send-keys -t ocbox BTab
expect_text '(Build|Plan) ·'
echo 'ok: Shift+Tab switches away from Coordinator in the same session'
