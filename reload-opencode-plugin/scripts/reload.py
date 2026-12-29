#!/usr/bin/env python3
"""Ask running OpenCode terminals to resolve one installed package again."""

import argparse
import ctypes
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlencode

# Allow each terminal to observe the settings change before restoring the file.
RELOAD_SECONDS = 6
PACKAGE_NAME = r"(?:@[\w.-]+/)?[\w-][\w.-]*"
GIT_REVISION = r"[a-f0-9]{40}|[a-f0-9]{64}"
INTERRUPTS = {signal.SIGINT, signal.SIGHUP, signal.SIGTERM}


def opencode(*args):
    return subprocess.check_output(
        ["opencode", *args],
        cwd=Path.home(),
        stderr=subprocess.PIPE,
        text=True,
        timeout=30,
    ).strip()


def latest_generation(directory):
    generations = [
        path
        for path in directory.iterdir()
        if path.name.isdecimal() and not path.with_suffix(".rejected").exists()
    ]
    if not generations:
        raise ValueError("No installed generation in the OpenCode cache.")
    return max(generations, key=lambda path: int(path.name))


def target_key(target):
    # OpenCode uses the first 12 hex digits to distinguish Git targets with the same repository name.
    return hashlib.sha256(target.encode()).hexdigest()[:12]


def installed_version(target):
    # Match the registry keys, Git keys and rejected generations in OpenCode 2.6.7, util/src/npm.ts.
    cache = Path(opencode("debug", "paths", "cache")) / "npm"
    registry = re.fullmatch(rf"({PACKAGE_NAME})(@[^/\\]+)?", target)
    if registry:
        name, spec = registry.groups()
        root = latest_generation(cache / (name + (spec or "@latest")))
        manifest = root / "node_modules" / name / "package.json"
        return json.loads(manifest.read_bytes())["version"]

    return git_revision(cache, target)


def git_revision(cache, target):
    directories = list(cache.glob(f"git-*-{target_key(target)}"))
    if len(directories) != 1:
        raise ValueError("Expected one installed Git package in the OpenCode cache.")
    root = latest_generation(directories[0])
    dependencies = json.loads((root / "package.json").read_bytes())["dependencies"]
    if not isinstance(dependencies, dict) or len(dependencies) != 1:
        raise ValueError("Expected one package name in the cached manifest.")
    (name,) = dependencies
    if not re.fullmatch(PACKAGE_NAME, name):
        raise ValueError("Invalid package name in the cached manifest.")
    key = f"node_modules/{name}"
    if not (root / key / "package.json").is_file():
        raise ValueError("The installed Git package is missing.")
    for lock in (root / "package-lock.json", root / "node_modules/.package-lock.json"):
        if lock.is_file():
            resolved = (
                json.loads(lock.read_bytes())["packages"]
                .get(key, {})
                .get("resolved", "")
            )
            revision = re.search(rf"#({GIT_REVISION})(?=::|$)", resolved, re.I)
            if revision:
                return revision[1]
    raise ValueError("No installed Git revision in the package lock.")


def cli_version(target):
    # CLI-only packages have no server ID. The list shows a seven-character Git revision.
    rows = [line.split(None, 2) for line in opencode("plugin", "list").splitlines()]
    versions = [
        row[1] for row in rows if len(row) == 3 and row[0] == "-" and row[2] == target
    ]
    if len(versions) != 1 or versions[0] in ("local", "-"):
        raise ValueError(
            "Expected one installed terminal package in the OpenCode plugin list."
        )
    version = installed_version(target)
    displayed = version[:7] if re.fullmatch(GIT_REVISION, version, re.I) else version
    if versions[0] != displayed:
        raise ValueError(
            "The CLI and the local package cache report different versions."
        )
    return version


def read_inventory():
    # Never promote a project-specific package into the shared terminal configuration.
    query = urlencode({"location[directory]": str(Path.home().resolve())})
    return json.loads(opencode("api", "get", f"/api/plugin?{query}"))["data"]


def resolve(selector, targets):
    # A cold location can return an empty list before its first activation.
    inventory = read_inventory()
    if inventory == []:
        inventory = read_inventory()
    matches = [
        item
        for item in inventory
        if selector in (item.get("id"), item["source"].get("target"))
    ]
    if not matches and targets.count(selector) == 1:
        return selector, cli_version(selector)
    if len(matches) != 1:
        raise ValueError(
            "Expected one plugin by exact ID or configured package target."
        )
    plugin = matches[0]
    source = plugin["source"]
    if (
        source["type"] != "package"
        or plugin["state"]["status"] != "active"
        or plugin["features"].get("tui") is not True
    ):
        raise ValueError("Expected an active package with a terminal component.")
    target = source["target"]
    if source.get("updating") or not source.get("version"):
        raise ValueError(
            "The server has no stable installed version. Check the package first."
        )
    if source.get("outdated"):
        print("An update is available. This command uses the installed version.")
    if (
        target in targets
        or plugin.get("id") in targets
        or f"{plugin.get('id')}.tui" in targets
    ):
        raise ValueError("The server plugin already has explicit CLI controls.")
    version = installed_version(target)
    if version != source["version"]:
        raise ValueError(
            "The server and the local package cache report different versions."
        )
    return target, version


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate keys in CLI settings.")
    return obj


def settings(raw):
    config = json.loads(raw, object_pairs_hook=unique_keys)
    if not isinstance(config, dict) or not isinstance(config.get("plugins", []), list):
        raise ValueError("Expected a JSON object with an optional plugins array.")
    return config


def plugin_target(entry):
    target = entry.get("package") if isinstance(entry, dict) else entry
    if not isinstance(target, str) or not target:
        raise ValueError("Expected a plugin name or package entry.")
    return target


def read_cli(cli):
    info = cli.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f"Expected a regular settings file without links at {cli}.")
    return cli.read_bytes()


def encode(config):
    return (
        json.dumps(config, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    ).encode()


def exchange(left, right):
    # Linux renameat2 keeps the displaced file so we can detect a save during the swap.
    at_fdcwd, rename_exchange = -100, 2
    swap = ctypes.CDLL(None, use_errno=True).renameat2
    if swap(at_fdcwd, os.fsencode(left), at_fdcwd, os.fsencode(right), rename_exchange):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def checked_exchange(cli, staged, expected):
    if read_cli(cli) != expected:
        raise ValueError("CLI settings changed before the write. Check cli.json.")
    exchange(cli, staged)
    try:
        if read_cli(staged) != expected:
            raise ValueError("CLI settings changed during the write. Check cli.json.")
    except (OSError, ValueError):
        exchange(cli, staged)
        raise


def replace(cli, expected, content):
    """Return the displaced file. The caller owns it until restoration succeeds."""
    with tempfile.NamedTemporaryFile(
        dir=cli.parent, prefix=".cli-", delete=False
    ) as temp:
        staged = Path(temp.name)
        try:
            temp.write(content)
            temp.flush()
            info = cli.stat()
            os.fchown(temp.fileno(), info.st_uid, info.st_gid)
            shutil.copystat(cli, staged)
        except OSError:
            staged.unlink(missing_ok=True)
            raise
    try:
        checked_exchange(cli, staged, expected)
    except (OSError, ValueError, AttributeError):
        if read_cli(staged) == content:
            staged.unlink()
        else:
            raise ValueError(f"Conflicting settings saved at {staged}.") from None
        raise
    return staged


def keep_concurrent_edits(cli, current, original, entry, previous):
    config = settings(current)
    plugins = config.get("plugins", [])
    indices = [i for i, item in enumerate(plugins) if item == entry]
    if len(indices) == 1:
        index = indices[0]
        plugins[index : index + 1] = [] if previous is None else [previous]
        if not plugins and "plugins" not in settings(original):
            del config["plugins"]
        replace(cli, current, encode(config)).unlink()
    elif any(
        plugin_target(item) == entry["package"] and item != previous for item in plugins
    ):
        raise ValueError(
            "Someone changed the selected package entry during the reload."
        )
    if entry in settings(read_cli(cli)).get("plugins", []):
        raise ValueError("Could not remove the temporary entry.")
    print("Kept concurrent edits to cli.json.")


@contextmanager
def exclusive_reload(directory):
    # A directory lock survives atomic file replacement and leaves no lock file.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, INTERRUPTS)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Another terminal reload is in progress.") from error
        yield
    finally:
        os.close(fd)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)


def wait_for_terminals(seconds):
    # Consume the first interrupt here. Further signals stay blocked until restoration finishes.
    if signal.sigtimedwait(INTERRUPTS, seconds):
        raise KeyboardInterrupt


def temporary_entry(target, targets, plugins):
    entry = {"package": target, "options": {}}
    if target not in targets:
        plugins.append(entry)
        return entry, None

    index = targets.index(target)
    previous = plugins[index]
    if previous not in (target, {"package": target}):
        raise ValueError("The CLI package already has explicit options.")
    plugins[index] = entry
    return entry, previous


def apply_reload(cli, original, temporary, entry, previous):
    with exclusive_reload(cli.parent):
        # Keep the original file so restoration needs no second write if the disk fills.
        backup = replace(cli, original, temporary)
        try:
            wait_for_terminals(RELOAD_SECONDS)
        finally:
            try:
                current = read_cli(cli)
                if current == temporary:
                    checked_exchange(cli, backup, temporary)
                    if read_cli(cli) != original:
                        raise ValueError("Could not verify the original cli.json.")
                    print("Original cli.json restored byte for byte.")
                else:
                    keep_concurrent_edits(cli, current, original, entry, previous)
                backup.unlink()
            except (OSError, ValueError) as error:
                raise ValueError(f"Check {cli} and {backup}: {error}") from error


def request_reload(selector, approved):
    if "plugins" in settings(os.environ.get("OPENCODE_CLI_CONFIG_CONTENT") or "{}"):
        raise ValueError("Inline CLI plugins override cli.json.")
    cli = Path(opencode("debug", "paths", "config")) / "cli.json"
    original = read_cli(cli)
    config = settings(original)
    plugins = config.setdefault("plugins", [])
    targets = [plugin_target(item) for item in plugins]
    # The inventory does not expose the terminal ID that a disable directive matches.
    if any(name.startswith("-") for name in targets):
        raise ValueError("Found a CLI disable directive. Leave it in place.")
    target, version = resolve(selector, targets)
    entry, previous = temporary_entry(target, targets, plugins)
    temporary = encode(config)
    confirmation = f"{version}:{target_key(target)}"
    print(f"Installed version: {version}")
    print(f"Scope: all terminals sharing {cli} for {RELOAD_SECONDS} seconds.")
    if approved is None:
        print(f"Preview only. After approval, repeat with --apply {confirmation}")
        return
    if approved != confirmation:
        raise ValueError("The package or version differs from the preview.")

    apply_reload(cli, original, temporary, entry, previous)
    print("Reload requested. Verify the expected change in each terminal.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument(
        "plugin", help="Exact server plugin ID or configured package target"
    )
    parser.add_argument(
        "--apply",
        metavar="VERSION:TARGET_KEY",
        help="Use the exact value from the approved preview",
    )
    args = parser.parse_args(argv)
    try:
        request_reload(args.plugin, args.apply)
    except KeyboardInterrupt:
        print("Reload interrupted.", file=sys.stderr)
        return 130
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Reload failed: {error}", file=sys.stderr)
        return 1
    except (KeyError, TypeError, AttributeError) as error:
        print(f"Unexpected OpenCode metadata: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
