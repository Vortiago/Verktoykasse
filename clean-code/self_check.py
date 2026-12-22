#!/usr/bin/env python3
"""Claude Code hook: asks for one read of the turn's diff against the clean-code rules.

UserPromptSubmit records the code as it was. Stop compares, and sends Claude back
once with what it found. It asks and never insists: the second Stop always passes.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

STATE_ROOT = Path.home() / ".cache" / "verktoykasse" / "self-check"
STATE_LIFETIME_SECONDS = 7 * 24 * 3600
MAX_COMMENT_LINES = 4
# A smaller change rarely holds a new name or function, so it costs no extra turn.
MIN_ADDED_LINES = 10
MAX_LISTED = 10

SLASH_SUFFIXES = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".cs", ".css", ".java",
                  ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".kt", ".swift", ".php", ".scss"}
HASH_SUFFIXES = {".sh", ".bash", ".ps1", ".psm1", ".py", ".rb"}
CODE_SUFFIXES = SLASH_SUFFIXES | HASH_SUFFIXES


def git(repo, *args, stdin=None, env=None):
    # quotePath off: git otherwise escapes a path such as blå.js, and no file has that name.
    result = subprocess.run(["git", "-C", str(repo), "-c", "core.quotePath=false", *args],
                            input=stdin, check=True, capture_output=True, encoding="utf-8",
                            errors="replace", env={**os.environ, **(env or {})})
    return result.stdout


def is_work_tree(folder):
    result = subprocess.run(["git", "-C", str(folder), "rev-parse", "--is-inside-work-tree"],
                            capture_output=True, text=True)
    return result.stdout.strip() == "true"


def find_repos(cwd):
    """The work tree around cwd, or those directly below it: a session can start above its clones."""
    if is_work_tree(cwd):
        return [Path(git(cwd, "rev-parse", "--show-toplevel").strip())]
    return [child for child in sorted(Path(cwd).iterdir())
            if (child / ".git").exists() and is_work_tree(child)]


class Snapshots:
    """Git trees of a repo's code files, kept outside the repo."""

    def __init__(self, repo, session_id):
        self.repo = repo
        self.folder = STATE_ROOT / session_id / re.sub(r"\W", "_", str(repo))
        self.saved = self.folder / "tree"
        self.env = {
            "GIT_INDEX_FILE": str(self.folder / "index"),
            "GIT_OBJECT_DIRECTORY": str(self.folder / "objects"),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": self._repo_path("objects"),
        }

    def _repo_path(self, name):
        path = git(self.repo, "rev-parse", "--git-path", name).strip()
        return str((self.repo / path).resolve())

    def take(self):
        (self.folder / "objects").mkdir(parents=True, exist_ok=True)
        index = Path(self._repo_path("index"))
        if index.exists():
            shutil.copyfile(index, self.env["GIT_INDEX_FILE"])
        listed = git(self.repo, "ls-files", "-z", "--modified", "--others", "--exclude-standard")
        changed = [path for path in listed.split("\0") if Path(path).suffix in CODE_SUFFIXES]
        git(self.repo, "update-index", "--add", "--remove", "-z", "--stdin",
            stdin="".join(f"{path}\0" for path in changed), env=self.env)
        return git(self.repo, "write-tree", env=self.env).strip()

    def save(self):
        tree = self.take()
        self.saved.write_text(tree)

    def diff_since_saved(self):
        """Nothing, not an error, for a repo that was not there when the prompt arrived."""
        if not self.saved.exists():
            return ""
        return git(self.repo, "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-prefix",
                   self.saved.read_text(), self.take(), env=self.env)


def parse_added_lines(diff):
    """{path: set of added line numbers} for the code files in a --unified=0 --no-prefix diff."""
    added, path = {}, None
    for line in diff.splitlines():
        if line.startswith("+++ "):
            path = line[4:].rstrip("\t")
        hunk = re.match(r"@@ -\S+ \+(\d+)(?:,(\d+))? @@", line)
        if hunk and Path(path).suffix in CODE_SUFFIXES:
            start, length = int(hunk[1]), int(hunk[2] or 1)
            added.setdefault(path, set()).update(range(start, start + length))
    return {path: lines for path, lines in added.items() if lines}


def find_comment_lines(source, suffix):
    """Line numbers of whole-line prose comments. A tag or a directive is a tool's input, not prose."""
    numbers, in_block = [], False
    for number, line in enumerate(source.splitlines(), 1):
        text = line.strip()
        if suffix in HASH_SUFFIXES:
            is_comment = text.startswith("#") and not text.startswith(("#!", "#requires"))
        else:
            opens = text.startswith("/*")
            is_comment = in_block or opens or text.startswith("//")
            in_block = (in_block or opens) and "*/" not in text
        prose = text.strip("/*#<!- \t")
        if is_comment and prose and not prose.startswith("@"):
            numbers.append(number)
    return numbers


def find_long_comments(source, suffix, added):
    """(first line, length) of each comment past the limit that holds an added line."""
    blocks = []
    for number in find_comment_lines(source, suffix):
        if blocks and number == blocks[-1][-1] + 1:
            blocks[-1].append(number)
        else:
            blocks.append([number])
    return [(block[0], len(block)) for block in blocks
            if len(block) > MAX_COMMENT_LINES and added.intersection(block)]


def write_request(added_count, long_comments):
    """The text Claude receives."""
    lines = [f"You added {added_count} lines of code in this turn. Read that diff once against the "
             "clean-code rules, and fix what breaks them."]
    if long_comments:
        lines.append(f"These comments run past {MAX_COMMENT_LINES} lines. Shorten each one, or move "
                     "its reasoning to a document or the commit message:")
        lines += [f"- {where}: {length} lines" for where, length in long_comments[:MAX_LISTED]]
        if len(long_comments) > MAX_LISTED:
            lines.append(f"- and {len(long_comments) - MAX_LISTED} more")
    lines += ["Then ask of each changed file:",
              "1. Which comments would a reader not miss? Remove those.",
              "2. Which function does more than one job? Extract each step into a named function.",
              "3. Which name needs its comment to be understood? Rename it.",
              "4. What does nothing call? Remove it.",
              "Rerun the checks for what you change, and commit it if the work is committed. "
              "Then say in one line what you changed, or that nothing needed it."]
    return "\n".join(lines)


def review_turn(cwd, session_id):
    """The request for this turn's changes, or None when they are too small to ask about."""
    added_count, long_comments = 0, []
    for repo in find_repos(cwd):
        for path, added in parse_added_lines(Snapshots(repo, session_id).diff_since_saved()).items():
            added_count += len(added)
            source = (repo / path).read_text(encoding="utf-8", errors="replace")
            long_comments += [(f"{repo / path}:{line}", length) for line, length
                              in find_long_comments(source, Path(path).suffix, added)]
    if added_count < MIN_ADDED_LINES and not long_comments:
        return None
    return write_request(added_count, long_comments)


def remove_old_state():
    oldest = time.time() - STATE_LIFETIME_SECONDS
    for session in STATE_ROOT.glob("*"):
        if session.stat().st_mtime < oldest:
            shutil.rmtree(session, ignore_errors=True)


def main():
    event = json.load(sys.stdin)
    cwd, session_id = event["cwd"], event["session_id"]
    if event["hook_event_name"] == "UserPromptSubmit":
        remove_old_state()
        for repo in find_repos(cwd):
            Snapshots(repo, session_id).save()
    elif not event.get("stop_hook_active"):
        request = review_turn(cwd, session_id)
        if request:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "Stop",
                                                     "additionalContext": request}}))


if __name__ == "__main__":
    main()
