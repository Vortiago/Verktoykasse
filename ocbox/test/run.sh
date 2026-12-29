#!/usr/bin/env bash
# Run all ocbox checks against local rootless Podman.
set -euo pipefail
cd "$(dirname "$0")"
for tool in git podman jq curl tar; do
  command -v "$tool" >/dev/null || { echo "missing prerequisite: $tool" >&2; exit 2; }
done

bash test-image.sh
bash test-guards.sh
bash test-workspace.sh
bash test-monitor.sh
bash test-messages.sh
if command -v tmux >/dev/null && command -v opencode >/dev/null; then
  bash test-tui.sh
else
  echo 'skip: the sidebar rendering test needs tmux and OpenCode on the host'
fi
bash test-session.sh
echo 'ocbox: all checks passed'
