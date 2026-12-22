#!/usr/bin/env python3
"""Tests for self_check.py. Run: python3 clean-code/self_check_test.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import self_check

HOOK = Path(__file__).with_name("self_check.py")
TEN_LINES = "".join(f"const n{i} = {i};\n" for i in range(10))


class FindLongComments(unittest.TestCase):
    def find(self, source, suffix, added=None):
        lines = range(1, source.count("\n") + 2)
        return self_check.find_long_comments(source, suffix, set(added or lines))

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


class ParseAddedLines(unittest.TestCase):
    def test_reads_added_lines_of_code_files_only(self):
        diff = "+++ a.js\n@@ -0,0 +3,2 @@\n+x\n+y\n+++ b.md\n@@ -1 +1 @@\n+z\n+++ c.sh\n@@ -4,2 +3,0 @@\n"
        self.assertEqual(self_check.parse_added_lines(diff), {"a.js": {3, 4}})


class Hook(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home, self.repo = Path(folder.name, "home"), Path(folder.name, "work", "repo")
        self.home.mkdir()
        self.repo.mkdir(parents=True)
        self.git("init", "-q")
        (self.repo / "old.js").write_text(TEN_LINES)
        self.commit()

    def git(self, *args):
        subprocess.run(["git", "-C", self.repo, "-c", "user.name=t", "-c", "user.email=t@t",
                        "-c", "core.hooksPath=/dev/null", *args], check=True, capture_output=True)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "test: x")

    def fire(self, event, cwd=None, **fields):
        payload = {"hook_event_name": event, "session_id": "s", "cwd": str(cwd or self.repo), **fields}
        result = subprocess.run([sys.executable, HOOK], input=json.dumps(payload), text=True,
                                capture_output=True, env={**os.environ, "HOME": str(self.home),
                                                          "USERPROFILE": str(self.home)})
        self.assertEqual(result.stderr, "")
        if not result.stdout:
            return ""
        return json.loads(result.stdout)["hookSpecificOutput"]["additionalContext"]

    def test_asks_after_a_new_uncommitted_file(self):
        self.fire("UserPromptSubmit")
        (self.repo / "new.js").write_text(TEN_LINES)
        self.assertIn("You added 10 lines", self.fire("Stop"))

    def test_asks_after_the_turn_committed_its_work(self):
        self.fire("UserPromptSubmit")
        (self.repo / "new.js").write_text(TEN_LINES)
        self.commit()
        self.assertIn("You added 10 lines", self.fire("Stop"))

    def test_names_the_file_and_line_of_a_long_comment(self):
        self.fire("UserPromptSubmit")
        (self.repo / "blå.sh").write_text("x=1\n" + "# a\n" * 5)
        self.assertIn("blå.sh:2: 5 lines", self.fire("Stop"))

    def test_finds_a_repo_below_the_session_folder(self):
        self.fire("UserPromptSubmit", cwd=self.repo.parent)
        (self.repo / "new.js").write_text(TEN_LINES)
        self.assertIn("You added 10 lines", self.fire("Stop", cwd=self.repo.parent))

    def test_is_silent_about_work_from_before_the_turn(self):
        (self.repo / "new.js").write_text(TEN_LINES)
        self.fire("UserPromptSubmit")
        self.assertEqual(self.fire("Stop"), "")

    def test_is_silent_after_a_deleted_file(self):
        self.fire("UserPromptSubmit")
        (self.repo / "old.js").unlink()
        self.assertEqual(self.fire("Stop"), "")

    def test_is_silent_on_the_second_stop(self):
        self.fire("UserPromptSubmit")
        (self.repo / "new.js").write_text(TEN_LINES)
        self.assertEqual(self.fire("Stop", stop_hook_active=True), "")

    def test_leaves_the_repo_as_it_was(self):
        (self.repo / "new.js").write_text(TEN_LINES)
        self.fire("UserPromptSubmit")
        status = subprocess.run(["git", "-C", self.repo, "status", "--porcelain"],
                                capture_output=True, text=True).stdout
        self.assertEqual(status, "?? new.js\n")


if __name__ == "__main__":
    unittest.main()
