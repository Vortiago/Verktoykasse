"""Takes a worktree inventory for OpenCode. Only permitted files return as source or numbered additions."""
import json
import os
import re
import stat
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

from generated_files import is_generated
from long_comments import find_long_comments
from snapshots import CODE_PATHSPECS, CODE_SUFFIXES, git, is_work_tree

# Keep one large file or a directory of build output out of the server's memory.
MAX_FILE_BYTES = 512_000
MAX_BATCH_BYTES = 4_000_000
# Each added line becomes both a numbered excerpt and a key for checking quotes.
MAX_FILE_LINES = 20_000
MAX_BATCH_LINES = 60_000
CONTEXT_LINES = 10
PRIVATE_NAME = re.compile(r"^(credentials?|secrets?|tokens?|passwords?|private[-_]?key|id_(rsa|dsa|ecdsa|ed25519))(\.|$)", re.I)
PRIVATE_TEXT = re.compile(r"\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|://[^/\s]+:[^/\s]+@|bearer\s+\S+|"
                          r"""(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\S""", re.I)
LOCAL_GIT = {"GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_NO_REPLACE_OBJECTS": "1",
             "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}
INDEX_ENTRY = re.compile(
    r"(\d+) ([0-9a-f]+) (\d)\t([^\0]+)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n"
    r"  dev: [^\n]+\n  uid: [^\n]+\n  size: (\d+)\tflags: [^\n]*\n")


def source_path(name):
    return (Path(name).suffix in CODE_SUFFIXES and not re.search(r"[:\\\x00-\x1f\ufffd]", name)
            and all(part and not part.startswith((".", "~")) and not PRIVATE_NAME.match(part)
                    and part != "node_modules" for part in name.split("/")))


def stamp(info):
    if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= MAX_FILE_BYTES:
        return f"{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}:{info.st_mtime_ns}:{info.st_size}"
    return None


def index_entries(output):
    """Git's --modified can feed source to a clean filter before OpenCode permits the read."""
    offset = 0
    while offset < len(output):
        match = INDEX_ENTRY.match(output, offset)
        if not match:
            raise ValueError("expected Git index timestamps, got an unknown ls-files format")
        offset = match.end()
        mode, blob, stage, name, created, nanos, modified, fraction, size = match.groups()
        times = (int(created) * 10**9 + int(nanos), int(modified) * 10**9 + int(fraction), int(size))
        yield name, (blob if mode.startswith("100") and stage == "0" else None, times)


def code_entries(repo):
    def listed(*options):
        return git(repo, "-c", "core.fsmonitor=false", "ls-files", "-z", *options, "--", *CODE_PATHSPECS, env=LOCAL_GIT)

    entries = dict(index_entries(listed("--stage", "--debug")))
    for name in listed("--others", "--exclude-standard").split("\0"):
        if name:
            entries[name] = (None, None)
    return entries


def inventory(repo):
    """The index pins clean contents across commits. Only dirty files need a copy before an edit."""
    if not is_work_tree(repo):
        return {}
    files = {}
    for name, (blob, times) in code_entries(repo).items():
        if not source_path(name):
            continue
        try:
            info = (repo / name).lstat()
        except OSError:
            continue  # Deleted between the index and the working tree.
        version = stamp(info)
        clean = times == (info.st_ctime_ns, info.st_mtime_ns, info.st_size)
        # Keep an inaccessible baseline distinct from a file that did not exist.
        files[name] = {"stamp": version, "blob": blob if version and clean else None,
                       "bytes": info.st_size, "modified": info.st_mtime_ns // 1_000_000}
    return files


def read_source(repo, name, version):
    """A lookup must see the same regular file as the end of the turn, or nothing."""
    path = repo / name
    if not version or not source_path(name) or path.resolve() != path or stamp(path.lstat()) != version:
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as file:
        if stamp(os.fstat(file.fileno())) != version:
            return None
        raw = file.read(MAX_FILE_BYTES + 1)
        if stamp(os.fstat(file.fileno())) != version:
            return None
    text = raw.decode("utf-8").replace("\r\n", "\n")
    return None if PRIVATE_TEXT.search(text) or is_generated(text) else text


def read_sources(repo, files):
    sources = {}
    remaining = MAX_BATCH_BYTES
    for name, entry in files.items():
        version = entry["stamp"]
        if not version:
            continue
        remaining -= entry["bytes"]
        if remaining < 0:
            break
        try:
            text = read_source(repo, name, version)
        except (OSError, UnicodeError, RuntimeError):
            continue  # A missing file, binary data or a link loop makes this lookup unavailable.
        if text is not None:
            sources[name] = text
    return sources


def readable_blobs(repo, sources, before):
    blobs = {before[name]["blob"] for name in sources if name in before and before[name]["blob"]}
    if not blobs:
        return set()
    try:
        output = git(repo, "cat-file", "--batch-check", stdin="\n".join(blobs) + "\n", env=LOCAL_GIT)
    except subprocess.CalledProcessError:
        return set()  # Dirty originals are still available if Git cannot check the object store.
    return {blob for blob, size in re.findall(r"^([0-9a-f]+) blob (\d+)$", output, re.M)
            if int(size) <= MAX_FILE_BYTES}


def original(repo, entry, dirty, blobs):
    if entry is None:
        return ""
    text = dirty
    blob = entry["blob"]
    if blob:
        if blob not in blobs:
            return None
        try:
            text = git(repo, "cat-file", "blob", blob, env=LOCAL_GIT)
        except subprocess.CalledProcessError:
            return None  # The original can disappear during a checkout or garbage collection.
    return None if text and text.startswith("version https://git-lfs.github.com/spec/") else text


def current_positions(changes, watched):
    """Map the original line numbers before grouped opcodes trim the unchanged regions."""
    positions = {}
    for action, old_start, old_end, start, _ in changes.get_opcodes():
        for number in watched:
            if old_start <= number - 1 < old_end:
                positions[number] = start + number - old_start if action == "equal" else start + 1
    return positions


def additions(name, previous, lines, source, watched=()):
    # The default heuristic drops repeated lines as anchors at 200 lines, inflating a one-line edit.
    changes = SequenceMatcher(None, previous, lines, autojunk=False)
    positions = current_positions(changes, watched) if watched else {}
    visible = set()
    for number in positions.values():
        visible.update(range(max(0, number - 1 - CONTEXT_LINES), min(len(lines), number + CONTEXT_LINES)))
    added = {}
    for group in changes.get_grouped_opcodes(CONTEXT_LINES):
        for action, _, _, start, end in group:
            visible.update(range(start, end))
            if action != "equal":
                added.update((index + 1, lines[index]) for index in range(start, end))
    excerpt = [f"{'+' if index + 1 in added else ' '}{index + 1} {lines[index]}" for index in sorted(visible)]
    numbers = set(range(1, len(lines) + 1)) if watched else set(added)
    comments = [{"line": min(numbers.intersection(range(start, start + length))), "length": length}
                for start, length in find_long_comments(source, Path(name).suffix, numbers)]
    result = {"added": added, "excerpt": "\n".join(excerpt), "comments": comments}
    if watched:
        result["positions"] = positions
    return result


def analyse(repo, files, before, dirty, recheck=None):
    changed = {name: entry for name, entry in files.items() if entry != before.get(name)}
    sources = read_sources(repo, changed)
    blobs = readable_blobs(repo, sources, before)
    result = {}
    partial = recheck is not None and len(sources) != len(changed)
    remaining = MAX_BATCH_LINES
    for name, source in sources.items():
        old = original(repo, before.get(name), dirty.get(name), blobs)
        if old is None:
            partial = True
            continue
        if old == source or is_generated(old):
            continue
        previous, lines = old.splitlines(), source.splitlines()
        if max(len(previous), len(lines)) > MAX_FILE_LINES:
            partial = True
            continue
        remaining -= len(lines)
        if remaining < 0:
            partial = True
            break
        watched = (recheck or {}).get(name, ())
        change = additions(name, previous, lines, source, watched)
        if change["added"] or watched:
            result[name] = change
    return {"changes": result, "partial": partial}


if __name__ == "__main__":
    actions = {"inventory": inventory, "read": read_sources, "analyse": analyse}
    print(json.dumps(actions[sys.argv[1]](Path.cwd(), **json.load(sys.stdin)), ensure_ascii=False))
