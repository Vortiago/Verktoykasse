#!/usr/bin/env python3
"""Claude Code hook: a separate agent reviews the code each turn adds, in the background.

UserPromptSubmit records the code as it was. Stop reviews what changed, and wakes
the main agent only with findings, and only while it has no newer request.
"""
import json
import sys
from pathlib import Path

from generated_files import is_generated
from long_comments import MAX_COMMENT_LINES, find_long_comments
from reviewer import ReviewerUnavailable, review
from session import Session, remove_old_sessions
from snapshots import Snapshots, find_repos, parse_added_lines

# A smaller change rarely holds a new name or function, so it costs no review.
MIN_ADDED_LINES = 10
DIFF_CONTEXT_LINES = 10
MAX_QUOTED_REQUEST = 300
# Claude Code shows the stderr of this exit code to the main agent, and wakes it.
WAKE_MAIN_AGENT = 2
AGENT_TASKS = {"subagent", "workflow", "teammate"}


def read_source(path):
    """Nothing for a link, a submodule or a file deleted since: none holds code of its own."""
    if path.is_symlink() or not path.is_file():
        return None
    return path.read_text(encoding="utf-8", errors="replace")


def read_written_sources(repo, paths):
    """{path: source} of the files an author wrote."""
    sources = {path: read_source(repo / path) for path in paths}
    return {path: source for path, source in sources.items()
            if source is not None and not is_generated(source)}


def list_long_comments(repo, sources, added_lines):
    return [f"- {repo / path}:{line}: a comment of {length} lines. "
            f"Shorten it to {MAX_COMMENT_LINES}, or move its reasoning to a document."
            for path, source in sources.items()
            for line, length in find_long_comments(source, Path(path).suffix, added_lines[path])]


def find_problems(cwd, request):
    """The findings on this turn's code, or an empty string."""
    added_count, long_comments, diffs = 0, [], []
    for repo in find_repos(cwd):
        snapshots = Snapshots(repo, request.folder)
        added_lines = parse_added_lines(snapshots.diff_since_saved(context_lines=0))
        sources = read_written_sources(repo, added_lines)
        added_count += sum(len(added_lines[path]) for path in sources)
        long_comments += list_long_comments(repo, sources, added_lines)
        diff = snapshots.diff_since_saved(DIFF_CONTEXT_LINES, excluded=added_lines.keys() - sources.keys())
        diffs.append(f"Repository {repo}\n{diff}")
    measured = "\n".join(long_comments)
    if added_count < MIN_ADDED_LINES:
        return measured
    try:
        return review(f"Measured already, so include these:\n{measured or '(none)'}\n\n"
                      + "\n".join(diffs), request.folder)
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


def record_prompt(event, session):
    # Claude Code also sends its own notices, this hook's note included, as a prompt.
    if event["prompt"].lstrip().startswith("<task-notification>"):
        session.resume_newest_request(event["prompt_id"])
        return
    request = session.start_request(event["prompt_id"], event["prompt"])
    for repo in find_repos(event["cwd"]):
        Snapshots(repo, request.folder).save()


def review_turn(event, session):
    """The note for the main agent, or an empty string to leave it alone."""
    request = session.find_request(event["prompt_id"])
    has_running_agents = any(task["type"] in AGENT_TASKS for task in event.get("background_tasks", []))
    if not request or has_running_agents:
        return ""
    request.stop()
    if event.get("stop_hook_active"):
        return ""
    if request.claim_review():
        findings = find_problems(event["cwd"], request)
        if findings:
            session.hold(request, write_note(request.text(), findings))
    return "" if session.is_working() else session.take_held()


def main():
    event = json.load(sys.stdin)
    session = Session(event["session_id"])
    if event["hook_event_name"] == "UserPromptSubmit":
        remove_old_sessions()
        record_prompt(event, session)
        return
    note = review_turn(event, session)
    if note:
        print(note, file=sys.stderr)
        sys.exit(WAKE_MAIN_AGENT)


if __name__ == "__main__":
    main()
