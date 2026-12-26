#!/usr/bin/env python3
"""Tests for the background review. Run: python3 clean-code/review/review_test.py"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from long_comments import find_long_comments
from reviewer import ReviewerUnavailable, parse_answer
from session import Session
from snapshots import parse_added_lines

HOOK = Path(__file__).with_name("hook.py")
TEN_LINES = "".join(f"const n{i} = {i};\n" for i in range(10))


class FindLongComments(unittest.TestCase):
    def find(self, source, suffix, added=None):
        lines = range(1, source.count("\n") + 2)
        return find_long_comments(source, suffix, set(added or lines))

    def test_reports_a_comment_past_the_limit(self):
        self.assertEqual(self.find("x\n" + "// a\n" * 5, ".js"), [(2, 5)])

    def test_accepts_a_comment_at_the_limit(self):
        self.assertEqual(self.find("# a\n" * 4, ".sh"), [])

    def test_ignores_a_comment_the_turn_did_not_touch(self):
        self.assertEqual(self.find("# a\n" * 6 + "x\n", ".sh", added=[7]), [])

    def test_counts_the_prose_of_a_block_comment(self):
        self.assertEqual(self.find("/**\n" + " * a\n" * 5 + " */\n", ".ts"), [(2, 5)])

    def test_keeps_the_tags_a_type_checker_reads(self):
        self.assertEqual(self.find("/**\n * a\n" + " * @param {x} y\n" * 6 + " */\n", ".js"), [])

    def test_keeps_the_directives_a_tool_reads(self):
        directives = {".sh": "# shellcheck disable=SC2034\n", ".py": "# ruff: noqa: E501\n",
                      ".ps1": "#requires -Version 7\n", ".js": "// eslint-disable-next-line x\n",
                      ".cs": "/// <param name=\"x\">a</param>\n"}
        for suffix, directive in directives.items():
            with self.subTest(suffix):
                self.assertEqual(self.find(directive * 5, suffix), [])

    def test_keeps_a_licence_header(self):
        self.assertEqual(self.find("#!/bin/sh\n# MIT Licence\n" + "# a\n" * 6, ".sh"), [])
        self.assertEqual(self.find("/*\n * Copyright x\n" + " * a\n" * 6 + " */\n", ".js"), [])

    def test_reports_a_comment_on_licences_below_code(self):
        self.assertEqual(self.find("x=1\n# the licence\n" + "# a\n" * 5, ".sh"), [(2, 6)])

    def test_ignores_the_contents_of_a_literal(self):
        lines = "# a\n" * 6
        sources = {".py": f'x = """\n{lines}"""\n', ".sh": f"cat <<'EOF'\n{lines}EOF\n",
                   ".ps1": f"$x = @'\n{lines}'@\n", ".js": "x = `\n" + "// a\n" * 6 + "`;\n"}
        for suffix, source in sources.items():
            with self.subTest(suffix):
                self.assertEqual(self.find(source, suffix), [])

    def test_a_quote_in_a_comment_opens_no_literal(self):
        for suffix, mark in {".py": "#", ".sh": "#", ".ps1": "#", ".js": "//"}.items():
            with self.subTest(suffix):
                self.assertEqual(self.find(f"{mark} the user's `x\n" * 5, suffix), [(1, 5)])


class ParseAddedLines(unittest.TestCase):
    def test_reads_the_added_lines_of_each_file(self):
        diff = ("diff --git a.js a.js\n+++ a.js\n@@ -0,0 +3,2 @@\n+x\n+y\n"
                "diff --git c.sh c.sh\n+++ c.sh\n@@ -4,2 +3,0 @@\n")
        self.assertEqual(parse_added_lines(diff), {"a.js": {3, 4}})

    def test_reads_an_added_line_that_looks_like_a_header(self):
        diff = "diff --git a.c a.c\n+++ a.c\n@@ -0,0 +1 @@\n+++ i;\n@@ -5,0 +7 @@\n+x\n"
        self.assertEqual(parse_added_lines(diff), {"a.c": {1, 7}})


class ParseAnswer(unittest.TestCase):
    def test_returns_the_findings(self):
        self.assertEqual(parse_answer('{"result": "- a.js:1: x"}'), "- a.js:1: x")

    def test_returns_nothing_for_a_clean_review(self):
        self.assertEqual(parse_answer('{"result": "NOTHING\\n"}'), "")

    def test_refuses_a_failed_run(self):
        with self.assertRaises(ReviewerUnavailable):
            parse_answer('{"is_error": true, "result": "not signed in"}')


class HeldNotes(unittest.TestCase):
    def test_overlapping_reviews_keep_both_notes(self):
        with tempfile.TemporaryDirectory() as folder, \
                unittest.mock.patch("session.STATE_ROOT", Path(folder)):
            session = Session("s")
            for name in ("a", "b"):
                session.hold(session.start_request(name, "text"), f"note {name}")
            self.assertEqual(session.take_held(), "note a\n\nnote b")
            self.assertEqual(session.take_held(), "")

    def test_hooks_that_stop_together_deliver_a_note_once(self):
        with tempfile.TemporaryDirectory() as folder, \
                unittest.mock.patch("session.STATE_ROOT", Path(folder)), ThreadPoolExecutor(8) as pool:
            session = Session("s")
            for number in range(50):
                session.hold(session.start_request(str(number), "text"), f"note-{number}")
            taken = pool.map(lambda _: session.take_held(), range(8))
            notes = " ".join(taken).split()
        self.assertCountEqual(notes, [f"note-{number}" for number in range(50)])


class Hook(unittest.TestCase):
    """Fires the real hook against a real repo, with a stand-in for the claude command."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home, self.repo = Path(folder.name, "home"), Path(folder.name, "work", "repo")
        self.bin = Path(folder.name, "bin")
        for path in (self.home, self.repo, self.bin):
            path.mkdir(parents=True)
        self.reviewer_answers("- new.js:1: a finding")
        self.git("init", "-q")
        (self.repo / "old.js").write_text(TEN_LINES)
        self.commit()

    def reviewer_answers(self, result, is_error=False, during_review=""):
        answer = json.dumps({"result": result, "is_error": is_error})
        claude = self.bin / "claude"
        claude.write_text(f"#!/bin/sh\ncat >'{self.home}/diff'\necho \"$@\" >'{self.home}/arguments'\n{during_review}\n"
                          f"cat <<'END'\n{answer}\nEND\n")
        claude.chmod(0o755)

    def git(self, *args):
        subprocess.run(["git", "-C", self.repo, "-c", "user.name=t", "-c", "user.email=t@t",
                        "-c", "core.hooksPath=/dev/null", *args], check=True, capture_output=True)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "test: x")

    def add_code(self):
        (self.repo / "new.js").write_text(TEN_LINES)

    def payload(self, event, **fields):
        return json.dumps({"hook_event_name": event, "session_id": "s", "prompt_id": "first",
                           "cwd": str(self.repo), **fields})

    def fire(self, event, **fields):
        path = f"{self.bin}{os.pathsep}{os.environ['PATH']}"
        result = subprocess.run([sys.executable, HOOK], input=self.payload(event, **fields), text=True,
                                capture_output=True, env={**os.environ, "HOME": str(self.home), "PATH": path})
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(result.returncode, 2 if result.stderr else 0)
        return result.stderr

    def prompt(self, text="Add the parser", **fields):
        self.fire("UserPromptSubmit", prompt=text, **fields)

    def test_passes_on_the_findings_with_the_request(self):
        self.prompt()
        self.add_code()
        note = self.fire("Stop")
        self.assertIn("- new.js:1: a finding", note)
        self.assertIn('"Add the parser"', note)

    def test_gives_the_reviewer_the_added_code(self):
        self.prompt()
        self.add_code()
        self.fire("Stop")
        self.assertIn("+const n9 = 9;", (self.home / "diff").read_text())

    def test_uses_the_model_from_the_environment(self):
        with unittest.mock.patch.dict(os.environ, CLEAN_CODE_REVIEW_MODEL="haiku"):
            self.prompt()
            self.add_code()
            self.fire("Stop")
        self.assertIn("--model haiku", (self.home / "arguments").read_text())

    def test_reviews_work_the_turn_committed(self):
        self.prompt()
        self.add_code()
        self.commit()
        self.assertIn("a finding", self.fire("Stop"))

    def test_finds_a_repo_below_the_session_folder(self):
        self.prompt(cwd=str(self.repo.parent))
        self.add_code()
        self.assertIn("a finding", self.fire("Stop", cwd=str(self.repo.parent)))

    def test_leaves_the_agent_alone_when_the_review_finds_nothing(self):
        self.reviewer_answers("NOTHING")
        self.prompt()
        self.add_code()
        self.assertEqual(self.fire("Stop"), "")

    def test_starts_no_review_without_new_code(self):
        self.add_code()
        self.prompt()
        self.assertEqual(self.fire("Stop"), "")
        self.assertFalse((self.home / "diff").exists())

    def test_starts_no_review_for_a_deleted_file(self):
        self.prompt()
        (self.repo / "old.js").unlink()
        self.assertEqual(self.fire("Stop"), "")

    def test_reviews_a_request_once(self):
        self.prompt()
        self.add_code()
        self.fire("Stop")
        self.assertEqual(self.fire("Stop"), "")

    def test_does_not_review_the_fix_it_asked_for(self):
        self.prompt()
        self.add_code()
        self.assertEqual(self.fire("Stop", stop_hook_active=True), "")

    def test_waits_while_a_subagent_still_works(self):
        self.prompt()
        self.add_code()
        self.assertEqual(self.fire("Stop", background_tasks=[{"type": "subagent"}]), "")
        self.assertIn("a finding", self.fire("Stop"))

    def test_a_notice_from_claude_code_is_not_a_request(self):
        self.prompt()
        self.add_code()
        self.prompt("<task-notification>done</task-notification>", prompt_id="notice")
        self.assertIn('"Add the parser"', self.fire("Stop", prompt_id="notice"))

    def shell_to_fire(self, event, **fields):
        return f"echo '{self.payload(event, **fields)}' | '{sys.executable}' '{HOOK}'"

    def test_wakes_the_agent_when_a_newer_request_is_already_done(self):
        newer_request = self.shell_to_fire("UserPromptSubmit", prompt="Now the docs", prompt_id="newer")
        its_stop = self.shell_to_fire("Stop", prompt_id="newer")
        self.reviewer_answers("- new.js:1: a finding", during_review=f"{newer_request}\n{its_stop}")
        self.prompt()
        self.add_code()
        self.assertIn('"Add the parser"', self.fire("Stop"))

    def test_holds_the_note_while_the_agent_is_on_a_newer_request(self):
        newer_request = self.shell_to_fire("UserPromptSubmit", prompt="Now the docs", prompt_id="newer")
        self.reviewer_answers("- new.js:1: a finding", during_review=newer_request)
        self.prompt()
        self.add_code()
        self.assertEqual(self.fire("Stop"), "")
        self.assertIn("a finding", self.fire("Stop", prompt_id="newer"))

    def test_a_late_stop_reviews_its_own_request(self):
        self.prompt()
        self.add_code()
        self.prompt("Now the docs", prompt_id="newer")
        self.assertEqual(self.fire("Stop"), "")
        self.assertIn('"Add the parser"', self.fire("Stop", prompt_id="newer"))

    def test_a_session_older_than_the_state_lifetime_goes_on(self):
        self.prompt()
        session = self.home / ".cache/verktoykasse/clean-code-review/s"
        month_ago = time.time() - 30 * 24 * 3600
        os.utime(session, (month_ago, month_ago))
        self.prompt(prompt_id="later")
        self.add_code()
        self.assertIn("a finding", self.fire("Stop", prompt_id="later"))

    def test_reviews_a_turn_that_starts_in_a_merge_conflict(self):
        document = self.repo / "README.md"
        for branch in ("ours", "theirs"):
            self.git("checkout", "-q", "-B", branch, "HEAD" if branch == "ours" else "HEAD~1")
            document.write_text(f"{branch}\n")
            self.commit()
        with self.assertRaises(subprocess.CalledProcessError):
            self.git("merge", "ours")
        self.prompt()
        document.write_text("resolved\n")
        self.add_code()
        self.commit()
        self.assertIn("a finding", self.fire("Stop"))

    def test_reviews_a_file_whose_name_git_quotes(self):
        self.prompt()
        (self.repo / 'say"hello\\.py').write_text("x = 1\n" * 10)
        self.assertIn("a finding", self.fire("Stop"))

    def test_a_repeated_stop_leaves_a_held_note_alone(self):
        self.prompt()
        self.add_code()
        self.prompt("Now the docs", prompt_id="newer")
        self.assertEqual(self.fire("Stop"), "")
        self.assertEqual(self.fire("Stop"), "")
        self.assertIn("a finding", self.fire("Stop", prompt_id="newer"))

    def test_leaves_a_document_out_of_the_diff(self):
        self.prompt()
        self.add_code()
        (self.repo / "README.md").write_text("a long document\n")
        self.commit()
        self.fire("Stop")
        self.assertNotIn("a long document", (self.home / "diff").read_text())

    def test_keeps_two_repos_with_similar_names_apart(self):
        twins = [self.repo.parent / "repo-a", self.repo.parent / "repo_a"]
        for twin in twins:
            subprocess.run(["git", "clone", "-q", self.repo, twin], check=True)
        self.prompt(cwd=str(self.repo.parent))
        (twins[0] / "new.js").write_text(TEN_LINES)
        self.assertIn("a finding", self.fire("Stop", cwd=str(self.repo.parent)))

    def test_reports_only_long_comments_without_a_reviewer(self):
        self.reviewer_answers("not signed in", is_error=True)
        self.prompt()
        self.add_code()
        (self.repo / "blå.sh").write_text("x=1\n" + "# a\n" * 5)
        note = self.fire("Stop")
        self.assertIn("blå.sh:2: a comment of 5 lines", note)
        self.assertNotIn("not signed in", note)

    def test_leaves_the_repo_as_it_was(self):
        self.add_code()
        self.prompt()
        status = subprocess.run(["git", "-C", self.repo, "status", "--porcelain"],
                                capture_output=True, text=True).stdout
        self.assertEqual(status, "?? new.js\n")


if __name__ == "__main__":
    unittest.main()
