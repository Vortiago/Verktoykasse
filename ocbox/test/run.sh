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
node_typescript=false
if command -v node >/dev/null && node -p 'process.features.typescript' | grep -Eq 'strip|transform'; then
  node_typescript=true
fi
if "$node_typescript"; then
  bash test-backup.sh
else
  echo 'skip: the offline Git proxy test needs Node with TypeScript support'
fi
bash test-monitor.sh
bash test-messages.sh
bash test-work-policy.sh
bash test-review.sh
if command -v opencode >/dev/null && "$node_typescript"; then
  node --test coordinator-server.mjs
  node --test model-relay.mjs
  node --test review-wake.mjs
else
  echo 'skip: the private server tests need OpenCode and Node with TypeScript support'
fi
if command -v tmux >/dev/null && command -v opencode >/dev/null; then
  bash test-tui.sh
else
  echo 'skip: the sidebar rendering test needs tmux and OpenCode on the host'
fi
bash test-session.sh
echo 'ocbox: all checks passed'
