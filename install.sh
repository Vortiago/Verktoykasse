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
# A skill's own <skill>/install.sh (hooks / extra setup) is Claude-specific, so it is
# sourced ONLY for the claude target. Every other target gets a plain symlink of the
# dir, except a rules dir, whose *-rules.md files go where that CLI loads
# instructions from (see install_rules).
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
        register_opencode_rules ;;
      codex) write_codex_block "$1" "$rules" ;;
    esac
  done
}

# OpenCode loads no rules directory by itself: `instructions` names the files.
# It merges opencode.json with opencode.jsonc, so the entry goes in the plain
# JSON file and a commented .jsonc stays as its owner wrote it.
register_opencode_rules() {
  python3 - "$HOME/.config/opencode" '~/.config/opencode/rules/*.md' <<'PY'
import json, os, shutil, sys
config_dir, entry = sys.argv[1:]
settings = os.path.join(config_dir, "opencode.json")
commented = os.path.join(config_dir, "opencode.jsonc")

def report_present():
    print("ok      OpenCode instructions already name the rules")
    sys.exit()

if os.path.exists(commented):
    with open(commented, encoding="utf-8") as f:
        if entry in f.read():
            report_present()
data = {}
if os.path.exists(settings):
    try:
        with open(settings, encoding="utf-8") as f:
            data = json.load(f)
    except ValueError as e:
        sys.exit(f"error: cannot parse {settings}: {e}\n"
                 f'       add "{entry}" to its "instructions" array by hand')
instructions = data.setdefault("instructions", [])
if entry in instructions:
    report_present()
backup = settings + ".pre-verktoykasse"
if os.path.exists(settings) and not os.path.exists(backup):
    shutil.copy2(settings, backup)
instructions.append(entry)
with open(settings, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write("\n")
print(f"linked  instructions -> {entry} in {settings}")
PY
}

# Codex reads one global file and follows no import, so the rules go in as a
# marked copy. The text outside the markers belongs to the user.
write_codex_block() { # $1 = block name, $2 = rules file
  python3 - "${CODEX_HOME:-$HOME/.codex}" "$1" "$2" <<'PY'
import os, shutil, sys
codex_home, name, rules = sys.argv[1:]
agents = os.path.join(codex_home, "AGENTS.md")
begin, end = f"<!-- verktoykasse:{name} begin -->", f"<!-- verktoykasse:{name} end -->"

with open(rules, encoding="utf-8") as f:
    block = f"{begin}\n{f.read().strip()}\n{end}"
old = ""
if os.path.exists(agents):
    with open(agents, encoding="utf-8") as f:
        old = f.read()
paired = old.count(begin) == old.count(end) == 1 and old.index(begin) < old.index(end)
if not paired and (begin in old or end in old):
    sys.exit(f"error: expected one pair of {name} markers in {agents}, fix them by hand")
if paired:
    before, rest = old.split(begin)
    new = before + block + rest.split(end)[1]
else:
    new = (old.rstrip() + "\n\n" if old.strip() else "") + block + "\n"

if new == old:
    print(f"ok      {agents} ({name})")
else:
    # The first backup is the file as the user had it, so a later run keeps it.
    backup = agents + ".pre-verktoykasse"
    if old and not os.path.exists(backup):
        shutil.copy2(agents, backup)
    os.makedirs(codex_home, exist_ok=True)
    with open(agents, "w", encoding="utf-8") as f:
        f.write(new)
    print(f"copied  {name} -> {agents} (re-run after a change to the rules)")
override = os.path.join(codex_home, "AGENTS.override.md")
if os.path.exists(override) and open(override, encoding="utf-8").read().strip():
    print(f"warn    {override} replaces AGENTS.md, so Codex reads no rules", file=sys.stderr)
PY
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
