#!/usr/bin/env bash
# Each test owns a repository and a private set of workers.
set -Eeuo pipefail
trap 'echo "${BASH_SOURCE[0]}:$LINENO: check failed" >&2' ERR
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tmp=$(mktemp -d)
export XDG_STATE_HOME="$tmp/state"
unset OCBOX_CONFIG OPENCODE_SESSION_ID

ocbox() {
  bash "$here/../ocbox.sh" "$@"
}

cleanup() {
  local record
  for record in "$XDG_STATE_HOME"/ocbox/ocbox-*/metadata.json; do
    [[ -f $record ]] || continue
    ocbox destroy "$(jq -r .worker "$record")"
  done
  rm -r -- "$tmp"
}
trap cleanup EXIT

mkdir -p "$tmp/test project/.opencode"
cd "$tmp/test project"
cp "$here/../../.opencode/Containerfile" .opencode/
git init -q -b main
git config user.name 'ocbox test'
git config user.email test@example.invalid
echo old > removed-from-history
git add .
git commit -qm 'test: create parent commit'
git rm -q removed-from-history
echo original > shared
echo keep > other
git add .
git commit -qm 'test: create worker snapshot'
