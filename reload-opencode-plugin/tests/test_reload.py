"""Exercise the reload command with an isolated home and a fake OpenCode inventory."""

import io
import json
import os
import shutil
import signal
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from scripts import reload

SUMMARY = "github:Vortiago/Verktoykasse#main::path:summary-sidecar"
TASKS = "github:Vortiago/Verktoykasse#main::path:tasklist-sidecar"
REVISION = "ba2359d6d73502f2314081fa22828dfa170b5ba2"
SUMMARY_KEY = "f3e4bf703691"
TASKS_KEY = "99f05ce4e668"
SUMMARY_APPROVAL = f"{REVISION}:{SUMMARY_KEY}"
TASKS_APPROVAL = f"{REVISION}:{TASKS_KEY}"
OTHER = {"package": "/plugins/local", "options": {"label": "blå"}}


def package(name, target, version=REVISION):
    return {
        "id": name,
        "source": {"type": "package", "target": target, "version": version},
        "features": {"tui": True},
        "state": {"status": "active"},
    }


class ReloadTests(unittest.TestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"HOME": str(home)}))
        os.environ.pop("OPENCODE_CLI_CONFIG_CONTENT", None)
        self.cli = home / "custom config" / "cli.json"
        self.cli.parent.mkdir()
        self.original = b'{"mouse":false, "plugins":[{"package":"/plugins/local","options":{"label":"bl\\u00e5"}}]}\r\n'
        self.cli.write_bytes(self.original)
        self.cli.chmod(0o640)
        self.cache = home / "cache"
        self.inventory = [
            package("summary-sidecar", SUMMARY),
            package("tasklist-sidecar", TASKS),
        ]
        self.summary = self.install(
            f"git-Verktoykasse-{SUMMARY_KEY}", "summary-sidecar"
        )
        self.install(f"git-Verktoykasse-{TASKS_KEY}", "tasklist-sidecar")
        self.listing = ""
        self.command = self.enterContext(
            patch.object(reload, "opencode", side_effect=self.opencode)
        )
        self.wait = self.enterContext(patch.object(reload, "wait_for_terminals"))

    def install(self, key, name, generation="9", version="0.1.0"):
        root = self.cache / "npm" / key / generation
        directory = root / "node_modules" / name
        directory.mkdir(parents=True)
        (directory / "package.json").write_text(
            json.dumps({"name": name, "version": version})
        )
        (root / "package.json").write_text(json.dumps({"dependencies": {name: "*"}}))
        resolved = f"git+ssh://git@github.com/owner/project.git#{REVISION}::path:{name}"
        lock = {"packages": {f"node_modules/{name}": {"resolved": resolved}}}
        (root / "package-lock.json").write_text(json.dumps(lock))
        return root

    def opencode(self, *args):
        if args[:2] == ("api", "get") and args[2].split("?")[0] == "/api/plugin":
            return json.dumps({"data": self.inventory})
        if args == ("debug", "paths", "config"):
            return str(self.cli.parent)
        if args == ("debug", "paths", "cache"):
            return str(self.cache)
        if args == ("plugin", "list"):
            return self.listing
        self.fail(f"Unexpected OpenCode operation: {args}")

    def run_script(self, *args, success=True):
        output = io.StringIO()
        with redirect_stderr(output), redirect_stdout(output):
            code = reload.main(list(args))
        self.assertEqual(code == 0, success, output.getvalue())
        return output.getvalue()

    def settings(self):
        return json.loads(self.cli.read_bytes())

    def test_preview_reports_revision_and_scope_without_writing(self):
        stat = self.cli.stat()
        output = self.run_script("summary-sidecar")
        self.assertIn(f"--apply {SUMMARY_APPROVAL}", output)
        self.assertIn("terminals", output)
        self.assertNotIn("/plugins/local", output)
        self.assertEqual(self.cli.stat().st_mtime_ns, stat.st_mtime_ns)
        self.assertEqual(self.cli.stat().st_ino, stat.st_ino)
        self.wait.assert_not_called()

    def test_each_sidebar_uses_its_exact_target_and_restores_bytes_and_permissions(
        self,
    ):
        for selector, target, approval in [
            ("tasklist-sidecar", TASKS, TASKS_APPROVAL),
            (SUMMARY, SUMMARY, SUMMARY_APPROVAL),
        ]:
            with self.subTest(selector=selector):

                def check(seconds, expected=target):
                    self.assertEqual(seconds, 6)
                    self.assertEqual(self.cli.stat().st_mode & 0o777, 0o640)
                    self.assertEqual(
                        self.settings(),
                        {
                            "mouse": False,
                            "plugins": [OTHER, {"package": expected, "options": {}}],
                        },
                    )

                self.wait.side_effect = check
                output = self.run_script(selector, "--apply", approval)
                self.wait.assert_called_once()
                self.wait.reset_mock()
                self.assertIn("restored", output)
                self.assertEqual(self.cli.read_bytes(), self.original)
                self.assertEqual(self.cli.stat().st_mode & 0o777, 0o640)
                self.assertEqual(list(self.cli.parent.iterdir()), [self.cli])

    def test_scoped_registry_package_without_a_plugins_array(self):
        self.inventory = [package("notes", "@team/notes@^2", "2.3.1")]
        self.install("@team/notes@^2", "@team/notes", version="2.3.1")
        self.cli.write_bytes(b"{}")
        self.wait.side_effect = lambda _: self.assertEqual(
            self.settings(), {"plugins": [{"package": "@team/notes@^2", "options": {}}]}
        )
        self.run_script("notes", "--apply", "2.3.1:d4fa4a970d71")
        self.wait.assert_called_once()
        self.assertEqual(self.cli.read_bytes(), b"{}")

    def test_cli_only_package_requires_a_listed_tui_and_keeps_its_position(self):
        target = "@team/panel"
        original = json.dumps({"plugins": [target, OTHER]}).encode()
        self.cli.write_bytes(original)
        self.run_script(target, "--apply", "1.0.0:912397d775a4", success=False)
        self.wait.assert_not_called()
        self.listing = f"ID   VERSION   SOURCE\n-    1.0.0     {target}\n"
        self.install("@team/panel@latest", target, version="1.0.0")
        self.wait.side_effect = lambda _: self.assertEqual(
            self.settings()["plugins"], [{"package": target, "options": {}}, OTHER]
        )
        self.run_script(target, "--apply", "1.0.0:912397d775a4")
        self.wait.assert_called_once()
        self.assertEqual(self.cli.read_bytes(), original)

    def test_existing_cli_only_options_survive(self):
        self.cli.write_text(
            json.dumps({"plugins": [{"package": "panel", "options": {"dark": True}}]})
        )
        original = self.cli.read_bytes()
        self.listing = "ID  VERSION  SOURCE\n-   1.0.0    panel\n"
        self.install("panel@latest", "panel", version="1.0.0")
        self.run_script("panel", "--apply", "1.0.0:320e00e73a7d", success=False)
        self.wait.assert_not_called()
        self.assertEqual(self.cli.read_bytes(), original)

    def test_truncated_registry_version_is_not_an_installed_version(self):
        self.cli.write_text('{"plugins":["panel"]}')
        self.listing = "ID  VERSION   SOURCE\n-   1.0.123   panel\n"
        self.install("panel@latest", "panel", version="1.0.1234")
        self.run_script("panel", "--apply", "1.0.1234:320e00e73a7d", success=False)
        self.wait.assert_not_called()

    def test_a_cold_inventory_gets_a_second_read(self):
        self.command.side_effect = [
            str(self.cli.parent),
            '{"data":[]}',
            json.dumps({"data": self.inventory}),
            str(self.cache),
        ]
        self.assertIn(REVISION, self.run_script("summary-sidecar"))

    def test_a_different_revision_requires_new_approval(self):
        self.run_script(
            "summary-sidecar", "--apply", f"older:{SUMMARY_KEY}", success=False
        )
        self.wait.assert_not_called()
        self.assertEqual(self.cli.read_bytes(), self.original)

    def test_same_version_from_a_different_package_requires_a_new_preview(self):
        output = self.run_script("summary-sidecar")
        approval = output.partition("--apply ")[2].split()[0].rstrip(".")
        self.assertIn(REVISION, approval)
        self.inventory = [package("summary-sidecar", TASKS)]
        self.run_script("summary-sidecar", "--apply", approval, success=False)
        self.wait.assert_not_called()
        self.assertEqual(self.cli.read_bytes(), self.original)

    def test_another_reload_holds_the_lock_across_the_write(self):
        def parallel_request(_):
            before = self.cli.read_bytes()
            output = self.run_script(
                "tasklist-sidecar", "--apply", TASKS_APPROVAL, success=False
            )
            self.assertIn("in progress", output)
            self.assertEqual(self.cli.read_bytes(), before)

        self.wait.side_effect = parallel_request
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.wait.assert_called_once()
        self.assertEqual(self.cli.read_bytes(), self.original)

    def test_matching_entry_added_by_someone_else_before_the_write_is_kept(self):
        updated = self.settings()
        updated["plugins"].append({"package": SUMMARY, "options": {}})
        new_bytes = json.dumps(updated).encode()

        def edit_during_preview(*args):
            if args == ("debug", "paths", "cache"):
                self.cli.write_bytes(new_bytes)
            return self.opencode(*args)

        self.command.side_effect = edit_during_preview
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.wait.assert_not_called()
        self.assertEqual(self.cli.read_bytes(), new_bytes)

    def test_only_one_active_packaged_tui_can_match(self):
        plugin = self.inventory[0]
        for inventory in [
            [self.inventory[1]],
            [plugin, plugin],
            [{**plugin, "state": {"status": "failed"}}],
            [{**plugin, "features": {"server": True}}],
            [{**plugin, "source": {"type": "local", "path": "/local"}}],
            [{**plugin, "source": {**plugin["source"], "updating": True}}],
            [{**plugin, "source": {"type": "package", "target": SUMMARY}}],
        ]:
            with self.subTest(inventory=inventory):
                self.inventory = inventory
                self.run_script(
                    "summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False
                )
                self.assertEqual(self.cli.read_bytes(), self.original)
        self.wait.assert_not_called()

    def test_newest_accepted_generation_must_match_the_server(self):
        newer = self.install(self.summary.parent.name, "summary-sidecar", "10")
        lock = newer / "package-lock.json"
        lock.write_text(lock.read_text().replace(REVISION, "1" * 40))
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.wait.assert_not_called()
        newer.with_suffix(".rejected").touch()
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.wait.assert_called_once()

    def test_missing_package_is_never_installed(self):
        self.summary.rename(self.summary.with_name(".staging-9"))
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.wait.assert_not_called()

    def test_refuses_disabled_plugins_overrides_and_invalid_settings(self):
        for raw in [
            b'{"plugins":["-summary-sidecar.tui"]}',
            b'{"plugins":["-*"]}',
            b'{"plugins":["-summary-sidecar.*"]}',
            b'{"plugins":["summary-sidecar.tui"]}',
            json.dumps({"plugins": [SUMMARY]}).encode(),
            json.dumps(
                {"plugins": [{"package": SUMMARY, "options": {"colour": "red"}}]}
            ).encode(),
            b'{"plugins":null}',
            b'{"plugins":[{}]}',
            b'{"plugins":[],"plugins":[]}',
            b"[]",
            b"{",
        ]:
            with self.subTest(raw=raw):
                self.cli.write_bytes(raw)
                self.run_script(
                    "summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False
                )
                self.assertEqual(self.cli.read_bytes(), raw)
        self.wait.assert_not_called()

    def test_inline_plugin_settings_override_the_file(self):
        os.environ["OPENCODE_CLI_CONFIG_CONTENT"] = '{"plugins":[]}'
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.wait.assert_not_called()

    def test_missing_or_linked_settings_are_left_alone(self):
        original = self.cli.with_name("original")
        self.cli.rename(original)
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.assertFalse(self.cli.exists())
        self.cli.symlink_to(original)
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.assertTrue(self.cli.is_symlink())
        self.assertEqual(original.read_bytes(), self.original)
        self.wait.assert_not_called()

    def test_interrupt_restores_the_original(self):
        self.wait.side_effect = KeyboardInterrupt
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.wait.assert_called_once()
        self.assertEqual(self.cli.read_bytes(), self.original)

    def test_restoration_needs_no_free_space_for_a_second_copy(self):
        original = self.cli.stat()

        def no_more_space(_):
            self.enterContext(
                patch.object(
                    tempfile, "NamedTemporaryFile", side_effect=OSError("disk full")
                )
            )

        self.wait.side_effect = no_more_space
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.assertEqual(self.cli.stat().st_ino, original.st_ino)
        self.assertEqual(self.cli.read_bytes(), self.original)

    def test_interrupts_stay_blocked_until_restoration(self):
        def check(_):
            blocked = signal.pthread_sigmask(signal.SIG_BLOCK, [])
            self.assertTrue({signal.SIGINT, signal.SIGHUP, signal.SIGTERM} <= blocked)

        self.wait.side_effect = check
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.wait.assert_called_once()

    @unittest.skipUnless(shutil.which("setfacl"), "Requires Linux ACL tools")
    def test_settings_keep_their_access_control_list(self):
        subprocess.run(["setfacl", "-m", "u:12345:r", self.cli], check=True)
        acl = os.getxattr(self.cli, "system.posix_acl_access")
        self.wait.side_effect = lambda _: self.assertEqual(
            os.getxattr(self.cli, "system.posix_acl_access"), acl
        )
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.assertEqual(os.getxattr(self.cli, "system.posix_acl_access"), acl)

    def test_save_during_the_final_swap_survives(self):
        saved = b'{"mouse":true}'
        read = reload.read_cli
        reads = 0

        def save_after_check(path):
            nonlocal reads
            before = read(path)
            if path == self.cli:
                reads += 1
            if reads == 2 and path == self.cli:
                self.cli.write_bytes(saved)
            return before

        def edit_on_restore(_):
            self.enterContext(
                patch.object(reload, "read_cli", side_effect=save_after_check)
            )

        self.wait.side_effect = edit_on_restore
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False)
        self.assertEqual(self.cli.read_bytes(), saved)

    def test_other_settings_and_plugins_edited_during_the_wait_survive(self):
        def edit(_):
            current = self.settings()
            current["mouse"] = True
            current["plugins"].append("another")
            self.cli.write_text(json.dumps(current))

        self.wait.side_effect = edit
        self.run_script("tasklist-sidecar", "--apply", TASKS_APPROVAL)
        self.assertEqual(
            self.settings(), {"mouse": True, "plugins": [OTHER, "another"]}
        )

    def test_unreadable_concurrent_edit_is_reported_and_kept(self):
        self.wait.side_effect = lambda _: self.cli.write_bytes(b'{"partial":')
        output = self.run_script(
            "summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False
        )
        self.assertIn("cli.json", output)
        self.assertEqual(self.cli.read_bytes(), b'{"partial":')

    def test_an_edit_to_the_temporary_entry_needs_review(self):
        new = {"plugins": [OTHER, {"package": SUMMARY, "options": {"compact": True}}]}
        self.wait.side_effect = lambda _: self.cli.write_text(json.dumps(new))
        output = self.run_script(
            "summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False
        )
        self.assertIn("cli.json", output)
        self.assertEqual(self.settings(), new)

    def test_distinct_entry_for_the_same_target_survives(self):
        new = {"package": SUMMARY, "options": {"compact": True}}

        def edit(_):
            current = self.settings()
            current["plugins"].append(new)
            self.cli.write_text(json.dumps(current))

        self.wait.side_effect = edit
        self.run_script("summary-sidecar", "--apply", SUMMARY_APPROVAL)
        self.assertEqual(self.settings()["plugins"], [OTHER, new])

    def test_command_failure_does_not_disclose_configuration(self):
        self.command.side_effect = subprocess.CalledProcessError(
            1, "opencode", stderr="private"
        )
        output = self.run_script(
            "summary-sidecar", "--apply", SUMMARY_APPROVAL, success=False
        )
        self.assertNotIn("private", output)
        self.assertEqual(self.cli.read_bytes(), self.original)
