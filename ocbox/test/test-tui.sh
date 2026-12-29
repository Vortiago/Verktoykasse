#!/usr/bin/env bash
# One plugin entry provides the coordinator skill and sidebar in a private OpenCode session.
set -euo pipefail
plugin=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
cd "$tmp"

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

mkdir -p .config/opencode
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
      and contains("allowWork") and contains("requestID") and contains("messages ")))' >/dev/null
[[ ! -e .config/opencode/skills/ocfleet ]]
echo 'ok: the plugin supplies the ocfleet skill and the local launcher without a separate install'
terminal new-session -d -s ocbox -x 160 -y 40 opencode --standalone --session "$session"
expect_text 'Workers · 0 +/workers'
terminal send-keys -t ocbox -l /workers
expect_text '/workers +Show container sessions'
terminal send-keys -t ocbox Enter
expect_text 'No workers for this session\.'
terminal send-keys -t ocbox Escape
expect_text 'Workers · 0 +/workers'
echo 'ok: the empty sidebar shows the worker count and opens the session panel'
