#!/usr/bin/env python3
"""Writes this repo's entries into the settings files each CLI shares with the user.

install.sh calls it. Every command is idempotent and keeps what the user wrote.
"""
import json
import shutil
import sys
from pathlib import Path

# Longer than the reviewer's own limit, so the hook can still report what it measured.
BACKGROUND_TIMEOUT_SECONDS = 300


def read_text(path):
    return path.read_text(encoding="utf-8") if path.exists() else ""


def read_json(path):
    try:
        return json.loads(read_text(path) or "{}")
    except ValueError as e:
        sys.exit(f"error: cannot parse {path}: {e}\n       fix it or add the entry by hand, then re-run")


def write_with_backup(path, text):
    """The first backup is the file as the user had it, so a later run keeps it."""
    backup = path.with_name(path.name + ".pre-verktoykasse")
    if path.exists() and not backup.exists():
        shutil.copy2(path, backup)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def write_json(path, data):
    write_with_backup(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def register_claude_hook(settings, event, command, **options):
    """For an event that takes no matcher."""
    settings = Path(settings)
    data = read_json(settings)
    entries = data.setdefault("hooks", {}).setdefault(event, [])
    if any(hook.get("command") == command for entry in entries for hook in entry.get("hooks", [])):
        print(f"ok      {event} hook already registered in {settings}")
        return
    entries.append({"hooks": [{"type": "command", "command": command, **options}]})
    write_json(settings, data)
    print(f"linked  {event} -> {command} in {settings}")


def register_claude_background_hook(settings, event, command):
    """Claude Code goes on without waiting, and the hook wakes it with exit code 2."""
    register_claude_hook(settings, event, command, asyncRewake=True, timeout=BACKGROUND_TIMEOUT_SECONDS)


def register_opencode_rules(config_dir, pattern):
    """OpenCode merges opencode.json with opencode.jsonc, so the commented file stays untouched."""
    settings = Path(config_dir, "opencode.json")
    data = read_json(settings)
    instructions = data.setdefault("instructions", [])
    if pattern in instructions or pattern in read_text(settings.with_suffix(".jsonc")):
        print("ok      OpenCode instructions already name the rules")
        return
    instructions.append(pattern)
    write_json(settings, data)
    print(f"linked  instructions -> {pattern} in {settings}")


def replace_block(text, name, body):
    """text with body between the markers for name, appended when it has none."""
    begin, end = f"<!-- verktoykasse:{name} begin -->", f"<!-- verktoykasse:{name} end -->"
    block = f"{begin}\n{body.strip()}\n{end}"
    if begin not in text and end not in text:
        return f"{text.rstrip()}\n\n{block}\n".lstrip()
    before, _, rest = text.partition(begin)
    _, found_end, after = rest.partition(end)
    if not found_end or begin in rest or end in before + after:
        raise ValueError(f"expected one begin marker and then one end marker for {name}")
    return before + block + after


def write_codex_block(codex_home, name, rules):
    """Codex reads one global file and follows no import, so it holds a copy of the rules."""
    agents = Path(codex_home, "AGENTS.md")
    old = read_text(agents)
    try:
        new = replace_block(old, name, read_text(Path(rules)))
    except ValueError as e:
        sys.exit(f"error: {agents}: {e}, fix them by hand")
    if new == old:
        print(f"ok      {agents} ({name})")
    else:
        write_with_backup(agents, new)
        print(f"copied  {name} -> {agents} (re-run after a change to the rules)")
    warn_about_override(Path(codex_home, "AGENTS.override.md"))


def warn_about_override(override):
    if read_text(override).strip():
        print(f"warn    {override} replaces AGENTS.md, so Codex reads no rules", file=sys.stderr)


COMMANDS = {
    "claude-hook": register_claude_hook,
    "claude-background-hook": register_claude_background_hook,
    "opencode-rules": register_opencode_rules,
    "codex-block": write_codex_block,
}

if __name__ == "__main__":
    command, *arguments = sys.argv[1:]
    COMMANDS[command](*arguments)
