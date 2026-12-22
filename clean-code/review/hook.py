#!/usr/bin/env python3
"""Claude Code hook: a separate agent reviews the code each turn adds, in the background.

UserPromptSubmit records the code as it was. Stop reviews what changed, and wakes
the main agent only with findings, and only while it has no newer request.
"""
import json
import shutil
import sys
import time
import uuid
from pathlib import Path

from long_comments import MAX_COMMENT_LINES, find_long_comments
from reviewer import ReviewerUnavailable, review
from snapshots import Snapshots, find_repos, parse_added_lines

STATE_ROOT = Path.home() / ".cache" / "verktoykasse" / "clean-code-review"
STATE_LIFETIME_SECONDS = 7 * 24 * 3600
# A smaller change rarely holds a new name or function, so it costs no review.
MIN_ADDED_LINES = 10
DIFF_CONTEXT_LINES = 10
MAX_QUOTED_REQUEST = 300
# Claude Code shows the stderr of this exit code to the main agent, and wakes it.
WAKE_MAIN_AGENT = 2
AGENT_TASKS = {"subagent", "workflow", "teammate"}


class Session:
    """What the hook remembers between the events of one session."""

    def __init__(self, session_id):
        self.folder = STATE_ROOT / session_id
        self.folder.mkdir(parents=True, exist_ok=True)
        self._request = self.folder / "request.json"
        self._reviewed = self.folder / "reviewed"
        self._stopped = self.folder / "stopped"
        self._held = self.folder / "held"

    def start_request(self, text):
        self._request.write_text(json.dumps({"id": uuid.uuid4().hex, "text": text}), encoding="utf-8")

    def request(self):
        if not self._request.exists():
            return None
        return json.loads(self._request.read_text(encoding="utf-8"))

    def stop_request(self, request):
        self._stopped.write_text(request["id"])

    def is_working(self):
        """True while the newest request has not reached its stop."""
        return self._stopped.read_text() != self.request()["id"]

    def claim_review(self, request):
        """False when this request already had its one review."""
        if self._reviewed.exists() and self._reviewed.read_text() == request["id"]:
            return False
        self._reviewed.write_text(request["id"])
        return True

    def hold(self, note):
        self._held.write_text(note, encoding="utf-8")

    def take_held(self):
        if not self._held.exists():
            return ""
        note = self._held.read_text(encoding="utf-8")
        self._held.unlink()
        return note


def list_long_comments(repo, added_lines):
    return [f"- {repo / path}:{line}: a comment of {length} lines. "
            f"Shorten it to {MAX_COMMENT_LINES}, or move its reasoning to a document."
            for path, added in added_lines.items()
            for line, length in find_long_comments(
                (repo / path).read_text(encoding="utf-8", errors="replace"), Path(path).suffix, added)]


def find_problems(cwd, session):
    """The findings on this turn's code, or an empty string."""
    added_count, long_comments, diffs = 0, [], []
    for repo in find_repos(cwd):
        snapshots = Snapshots(repo, session.folder)
        added_lines = parse_added_lines(snapshots.diff_since_saved(context_lines=0))
        added_count += sum(map(len, added_lines.values()))
        long_comments += list_long_comments(repo, added_lines)
        diffs.append(f"Repository {repo}\n{snapshots.diff_since_saved(DIFF_CONTEXT_LINES)}")
    measured = "\n".join(long_comments)
    if added_count < MIN_ADDED_LINES:
        return measured
    try:
        return review(f"Measured already, so include these:\n{measured or '(none)'}\n\n"
                      + "\n".join(diffs), session.folder)
    except ReviewerUnavailable:
        # A session in a cloud container has no signed-in claude to start.
        return measured


def write_note(request_text, findings):
    """Quotes the request, because an agent tends to drop its task for the newest message."""
    quoted = " ".join(request_text.split())[:MAX_QUOTED_REQUEST]
    return (f'Side note from a background clean-code review of the code you added for: "{quoted}"\n'
            "This is not a new task. If any of your work is unfinished, finish it first and come back "
            "to this at the end.\n"
            f"{findings}\n"
            "Fix these and nothing else. Skip one that is wrong or that changes behaviour. Rerun the "
            "checks for what you change, and commit it if that work is committed. Then say in one "
            "line what you fixed.")


def record_request(event, session):
    # Claude Code also sends its own notices, this hook's note included, as a prompt.
    if event["prompt"].lstrip().startswith("<task-notification>"):
        return
    session.start_request(event["prompt"])
    for repo in find_repos(event["cwd"]):
        Snapshots(repo, session.folder).save()


def review_turn(event, session):
    """The note for the main agent, or an empty string to leave it alone."""
    request = session.request()
    has_running_agents = any(task["type"] in AGENT_TASKS for task in event.get("background_tasks", []))
    if not request or has_running_agents:
        return ""
    session.stop_request(request)
    if event.get("stop_hook_active"):
        return ""
    held = session.take_held()
    if not session.claim_review(request):
        return held
    findings = find_problems(event["cwd"], session)
    note = "\n\n".join(filter(None, [held, findings and write_note(request["text"], findings)]))
    if note and session.is_working():
        session.hold(note)
        return ""
    return note


def remove_old_state():
    oldest = time.time() - STATE_LIFETIME_SECONDS
    for session in STATE_ROOT.glob("*"):
        if session.stat().st_mtime < oldest:
            shutil.rmtree(session, ignore_errors=True)


def main():
    event = json.load(sys.stdin)
    session = Session(event["session_id"])
    if event["hook_event_name"] == "UserPromptSubmit":
        remove_old_state()
        record_request(event, session)
        return
    note = review_turn(event, session)
    if note:
        print(note, file=sys.stderr)
        sys.exit(WAKE_MAIN_AGENT)


if __name__ == "__main__":
    main()
