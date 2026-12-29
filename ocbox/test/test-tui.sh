#!/usr/bin/env bash
# Check the rendered sidebar in a private OpenCode session with no workers.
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
jq -n --arg plugin "$plugin" '{plugins:[$plugin],highlights:false}' >.config/opencode/cli.json
body=$(jq -cn --arg directory "$tmp" '{title:"Sidebar test",location:{$directory}}')
session=$(isolated opencode api --standalone post /api/session --data "$body" | jq -er .data.id)
terminal new-session -d -s ocbox -x 160 -y 40 opencode --standalone --session "$session"
expect_text 'Workers · 0 +/workers'
terminal send-keys -t ocbox -l /workers
expect_text '/workers +Show container sessions'
terminal send-keys -t ocbox Enter
expect_text 'No workers for this session\.'
terminal send-keys -t ocbox Escape
expect_text 'Workers · 0 +/workers'
echo 'ok: the empty sidebar shows the worker count and opens the session panel'
