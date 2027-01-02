#!/usr/bin/env bash
# Link the live skill paths to this repo (dotfiles pattern). Idempotent.
# A real directory at a live path is backed up to <path>.pre-verktoykasse
# rather than overwritten.
#
# The CALLER decides target + skills. This installer holds NO skill->CLI policy,
# only where each CLI keeps its skills (TARGET_DIR).
#
# Usage:
#   ./install.sh [skill...]                     install (all, or the named) for Claude
#   ./install.sh --target opencode [skill...]   install for OpenCode (plain symlink, no hooks)
#   ./install.sh --target codex [skill...]      install for Codex (plain symlink, no hooks)
#
# Targets: claude (default) | opencode | codex.
# A <skill>/install.sh holds Claude-specific setup, so only the claude target
# sources it. Every other target gets a plain symlink of the dir, and a rules dir
# goes where that CLI loads instructions from (see install_rules).
set -euo pipefail

HERE=$(dirname "$(readlink -f "$0")")

# Where each CLI keeps its skills. A function (not a `declare -A` associative
# array) so this runs on macOS's stock bash 3.2, which predates `declare -A`.
target_dir() { # $1 = target name. Prints its skills dir, empty if unknown
  case $1 in
    claude)   echo "$HOME/.claude/skills" ;;
    opencode) echo "$HOME/.config/opencode/skills" ;;
    codex)    echo "$HOME/.agents/skills" ;;
  esac
}
KNOWN_TARGETS="claude opencode codex"
TARGET=claude

link() { # $1 = repo path (a dir or a file), $2 = live path
  local target=$1 live=$2
  if [[ -L $live ]]; then
    [[ $(readlink -f "$live") == "$target" ]] && { echo "ok      $live"; return; }
    rm "$live"
  elif [[ -e $live ]]; then
    mv "$live" "$live.pre-verktoykasse"
    echo "backup  $live -> $live.pre-verktoykasse"
  fi
  mkdir -p "$(dirname "$live")"
  # On Git Bash, `ln -s` COPIES by default: the live path becomes a detached
  # snapshot, so later edits in the repo never reach the installed skill and a
  # skill that claims "canonical copy lives here" quietly stops being true.
  # winsymlinks:nativestrict makes it a real symlink (and fail loudly if it
  # cannot). Harmless on macOS and Linux, where MSYS is ignored.
  MSYS=winsymlinks:nativestrict ln -s "$target" "$live" 2>/dev/null \
    || ln -s "$target" "$live"
  if [[ -L $live ]]; then
    echo "linked  $live -> $target"
  elif [[ -e $live ]]; then
    echo "COPIED  $live (not a symlink: edits in the repo will NOT reach it)" >&2
    echo "        enable Windows Developer Mode, or run the shell as admin, then re-run" >&2
  else
    echo "error: neither a link nor a copy landed at $live" >&2
    return 1
  fi
}

is_rules_dir() { # $1 = dir. A rules dir holds *-rules.md and an install.sh, no SKILL.md
  [[ -f "$1/install.sh" && ! -f "$1/SKILL.md" ]]
}

install_rules() { # $1 = rules dir name. For a target other than claude
  local rules
  for rules in "$HERE/$1"/*-rules.md; do
    case $TARGET in
      opencode)
        link "$rules" "$HOME/.config/opencode/rules/${rules##*/}"
        # shellcheck disable=SC2088  # OpenCode expands the ~ itself.
        python3 "$HERE/install_settings.py" opencode-rules "$HOME/.config/opencode" \
          '~/.config/opencode/rules/*.md' ;;
      codex)
        python3 "$HERE/install_settings.py" codex-block "${CODEX_HOME:-$HOME/.codex}" \
          "$1" "$rules" ;;
    esac
  done
}

install_skill() { # $1 = skill name. Installed for the current $TARGET
  # NOTE: skills are keyed by DIRECTORY name here; a skill's invocation name comes
  # from its SKILL.md `name:` frontmatter and may differ. For example the `statusline/`
  # dir is invoked as `/expand-statusline`.
  local name=$1
  [[ -d "$HERE/$name" ]] || { echo "error: no skill '$name' in $HERE" >&2; return 1; }
  if [[ $TARGET != claude ]] && is_rules_dir "$HERE/$name"; then
    install_rules "$name"
  elif [[ $TARGET == claude && -f "$HERE/$name/install.sh" ]]; then
    # Claude-specific hooks / extra setup, only for the claude target.
    # shellcheck source=/dev/null
    source "$HERE/$name/install.sh"
  else
    link "$HERE/$name" "$(target_dir "$TARGET")/$name"
  fi
}

skills=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --target) TARGET=${2:?--target needs a value}; shift 2 ;;
    --target=*) TARGET=${1#*=}; shift ;;
    *) skills+=("$1"); shift ;;
  esac
done
[[ -n $(target_dir "$TARGET") ]] || {
  echo "error: unknown target '$TARGET' (have: $KNOWN_TARGETS)" >&2; exit 1; }

if [[ ${#skills[@]} -eq 0 ]]; then
  for d in "$HERE"/*/; do
    # A skill has a SKILL.md, a rules dir an install.sh. matrix/ and docs/ have
    # neither. install_skill owns the target policy, so this stays target-free.
    [[ -f "$d/SKILL.md" ]] || is_rules_dir "$d" || continue
    d=${d%/}
    skills+=("${d##*/}")
  done
fi

echo "target: $TARGET -> $(target_dir "$TARGET")"
for s in "${skills[@]}"; do
  install_skill "$s"
done
