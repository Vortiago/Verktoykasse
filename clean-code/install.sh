#!/usr/bin/env bash
# Claude installer for the clean-code rules, SOURCED by the top-level install.sh
# for its `link()` and $HERE. Idempotent. install_rules covers OpenCode and
# Codex (ADR 0009). ADR 0004 has the reasons for the shape of this directory.

here="$HERE/clean-code"

link "$here/clean-code-rules.md" "$HOME/.claude/rules/clean-code-rules.md"

link "$here/review" "$HOME/.claude/hooks/clean-code-review"
review="python3 \"$HOME/.claude/hooks/clean-code-review/hook.py\""
settings="$HOME/.claude/settings.json"
python3 "$HERE/install_settings.py" claude-hook "$settings" UserPromptSubmit "$review"
python3 "$HERE/install_settings.py" claude-background-hook "$settings" Stop "$review"

cat <<'EOF'
note    Clean code is guidance, not enforcement.
        The rules load in every session, in every project. When a turn has
        added code, a separate Claude reviews it in the background, and the
        main agent hears of it only when there is something to fix.
EOF
