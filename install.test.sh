#!/usr/bin/env bash
# Tests what install.sh writes into the settings of each CLI. Each case runs in its own
# empty home, so nothing here touches the real one. Run: ./install.test.sh
set -uo pipefail

REPO=$(dirname "$(readlink -f "$0")")
SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT
failures=0

new_home() { mktemp -d "$SCRATCH/home.XXXXXX"; }

install_into() { # $1 = home, the rest = install.sh arguments
  local home=$1; shift
  env -u CODEX_HOME HOME="$home" "$REPO/install.sh" "$@" >"$home/out" 2>&1
}

check() { # $1 = description, the rest = a command that must succeed
  local description=$1; shift
  if "$@"; then echo "ok   $description"; else echo "FAIL $description"; failures=1; fi
}

count_is() { # $1 = expected, $2 = fixed string, $3 = file
  [[ $(grep -cF -- "$2" "$3") == "$1" ]]
}

fails() { ! "$@"; }

home=$(new_home); settings=$home/.claude/settings.json; mkdir -p "$home/.claude"
echo '{"model": "opus", "hooks": {"Stop": [{"hooks": [{"command": "mine"}]}]}}' >"$settings"
install_into "$home" clean-code
install_into "$home" clean-code
check "claude: two installs register the review once for each event" \
  count_is 2 clean-code-review/hook.py "$settings"
check "claude: only the review itself runs in the background" count_is 1 asyncRewake "$settings"
check "claude: the user's own hook stays" count_is 1 '"mine"' "$settings"
check "claude: the user's other settings stay" count_is 1 '"opus"' "$settings"

GLOB='~/.config/opencode/rules/*.md'
BEGIN='<!-- verktoykasse:clean-code begin -->'

home=$(new_home); config=$home/.config/opencode
install_into "$home" --target opencode clean-code
check "opencode: the rules file is linked" \
  cmp -s "$config/rules/clean-code-rules.md" "$REPO/clean-code/clean-code-rules.md"
check "opencode: the config names the rules" count_is 1 "$GLOB" "$config/opencode.json"
install_into "$home" --target opencode clean-code simplified-technical-english
check "opencode: a second install adds no second entry" count_is 1 "$GLOB" "$config/opencode.json"

home=$(new_home); config=$home/.config/opencode; mkdir -p "$config"
echo '{"model": "a/b", "instructions": ["mine.md"]}' >"$config/opencode.json"
echo '{ /* mine: "~/.config/opencode/rules/*.md" */ }' >"$config/opencode.jsonc"
install_into "$home" --target opencode clean-code
check "opencode: the user's model stays" count_is 1 '"a/b"' "$config/opencode.json"
check "opencode: the user's instructions stay" count_is 1 '"mine.md"' "$config/opencode.json"
check "opencode: a commented config is left alone" count_is 1 '{ /* mine: ' "$config/opencode.jsonc"
check "opencode: a glob in a comment does not count as registered" \
  count_is 1 "$GLOB" "$config/opencode.json"

home=$(new_home); config=$home/.config/opencode; mkdir -p "$config"
echo '{ /* mine */ }' >"$config/opencode.json"
check "opencode: a config it cannot parse fails the install" \
  fails install_into "$home" --target opencode clean-code
check "opencode: and that config is unchanged" count_is 1 '{ /* mine */ }' "$config/opencode.json"

home=$(new_home); agents=$home/.codex/AGENTS.md; mkdir -p "$home/.codex"
printf 'above\n' >"$agents"
install_into "$home" --target codex clean-code
printf 'below\n' >>"$agents"
sed -i.bak 's/^# Clean code$/# Stale/' "$agents"
install_into "$home" --target codex clean-code
check "codex: a re-run refreshes the block" count_is 1 '# Clean code' "$agents"
check "codex: and drops the stale text" count_is 0 '# Stale' "$agents"
check "codex: and keeps one block" count_is 1 "$BEGIN" "$agents"
check "codex: the text above the block stays" [ "$(head -n1 "$agents")" = above ]
check "codex: the text below the block stays" [ "$(tail -n1 "$agents")" = below ]

check "codex: the backup is the file before the first install" \
  [ "$(cat "$agents.pre-verktoykasse")" = above ]

sed -i.bak '/clean-code end/d' "$agents"
check "codex: a broken marker pair fails the install" \
  fails install_into "$home" --target codex clean-code
check "codex: and the text below it stays" [ "$(tail -n1 "$agents")" = below ]

home=$(new_home); mkdir -p "$home/.codex"; echo mine >"$home/.codex/AGENTS.override.md"
install_into "$home" --target codex clean-code
check "codex: an override file is reported" count_is 1 'replaces AGENTS.md' "$home/out"

home=$(new_home)
install_into "$home" --target codex
check "codex: a skill is linked" [ -L "$home/.agents/skills/worktrees" ]

exit "$failures"
