#!/usr/bin/env bash
# Claude installer for the clean-code rules, SOURCED by the top-level install.sh
# for its `link()` and $HERE. Idempotent. install_rules covers OpenCode and
# Codex (ADR 0009). ADR 0004 has the reasons for the shape of this directory.

here="$HERE/clean-code"

link "$here/clean-code-rules.md" "$HOME/.claude/rules/clean-code-rules.md"

self_check="$HOME/.claude/hooks/clean-code-self-check.py"
link "$here/self_check.py" "$self_check"
for event in UserPromptSubmit Stop; do
  python3 "$HERE/install_settings.py" claude-hook "$HOME/.claude/settings.json" \
    "$event" "python3 \"$self_check\""
done

cat <<'EOF'
note    Clean code is guidance, not enforcement.
        The rules load in every session, in every project. After a turn that
        adds code, a Stop hook asks Claude once to read its diff against them.
EOF
