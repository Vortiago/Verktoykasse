"""Finds the code a turn added, by comparing git trees taken at its start and end."""
import ast
import functools
import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path

from publish import publish

SLASH_SUFFIXES = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".cs", ".css", ".java",
                  ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".kt", ".swift", ".php", ".scss"}
HASH_SUFFIXES = {".sh", ".bash", ".ps1", ".psm1", ".py", ".rb"}
CODE_SUFFIXES = SLASH_SUFFIXES | HASH_SUFFIXES
REGULAR_FILE_MODES = {"100644", "100755"}
CODE_PATHSPECS = [f"*{suffix}" for suffix in sorted(CODE_SUFFIXES)]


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

    def __init__(self, repo, request_folder, next_folder=None):
        """A late review ends at the first snapshot of the next request, when there is one."""
        self.repo = repo
        name = hashlib.sha256(str(repo).encode()).hexdigest()
        self.folder = request_folder / name
        self.saved = self.folder / "tree"
        self.next = next_folder / name if next_folder else None
        object_folders = [self._repo_path("objects"), *([str(self.next / "objects")] if self.next else [])]
        self.env = {
            "GIT_INDEX_FILE": str(self.folder / "index"),
            "GIT_OBJECT_DIRECTORY": str(self.folder / "objects"),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": os.pathsep.join(object_folders),
        }

    def _repo_path(self, name):
        path = git(self.repo, "rev-parse", "--git-path", name).strip()
        return str((self.repo / path).resolve())

    def _paths_to_update(self):
        """The changed code, and every conflicted file: git writes no tree while one is unmerged."""
        changed = git(self.repo, "ls-files", "-z", "--modified", "--others", "--exclude-standard")
        conflicted = git(self.repo, "diff", "--name-only", "--diff-filter=U", "-z", "--no-relative")
        code = {path for path in changed.split("\0") if Path(path).suffix in CODE_SUFFIXES}
        return code | set(filter(None, conflicted.split("\0")))

    def take(self):
        (self.folder / "objects").mkdir(parents=True, exist_ok=True)
        index = Path(self._repo_path("index"))
        if index.exists():
            shutil.copyfile(index, self.env["GIT_INDEX_FILE"])
        git(self.repo, "update-index", "--add", "--remove", "-z", "--stdin",
            stdin="".join(f"{path}\0" for path in self._paths_to_update()), env=self.env)
        return git(self.repo, "write-tree", env=self.env).strip()

    def save(self):
        tree = self.take()
        publish(self.saved, tree, self.folder)

    @functools.cached_property
    def end(self):
        """One tree for the whole review, so a line number and its source agree."""
        if self.next and (self.next / "tree").exists():
            return (self.next / "tree").read_text()
        return self.take()

    def read_files(self, paths):
        """{path: source} at the end. A link or a submodule holds no code of its own."""
        if not paths:
            return {}
        entries = git(self.repo, "ls-tree", "-r", "-z", self.end, env=self.env).split("\0")
        blobs = {}
        for entry in filter(None, entries):
            details, path = entry.split("\t", 1)
            mode, _, blob = details.split()
            if mode in REGULAR_FILE_MODES and path in paths:
                blobs[path] = blob
        return {path: git(self.repo, "cat-file", "blob", blob, env=self.env) for path, blob in blobs.items()}

    def diff_since_saved(self, context_lines, excluded=()):
        """Nothing, not an error, for a repo that was not there when the prompt arrived."""
        if not self.saved.exists():
            return ""
        exclusions = [f":(exclude,literal){path}" for path in excluded]
        return git(self.repo, "diff", f"--unified={context_lines}", "--no-color", "--no-ext-diff",
                   "--no-prefix", self.saved.read_text(), self.end, "--", *CODE_PATHSPECS, *exclusions,
                   env=self.env)


def unquote_path(path):
    """Git quotes a name that holds a quote, a backslash or a control character, in C style."""
    return ast.literal_eval(path) if path.startswith('"') else path


def parse_added_lines(diff):
    """{path: set of added line numbers} of a --unified=0 --no-prefix diff."""
    added, path, is_header = {}, None, False
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            is_header = True
        # An added line that starts with ++ looks the same below the header.
        elif is_header and line.startswith("+++ "):
            path = unquote_path(line[4:].rstrip("\t"))
        hunk = re.match(r"@@ -\S+ \+(\d+)(?:,(\d+))? @@", line)
        if hunk:
            is_header = False
            start, length = int(hunk[1]), int(hunk[2] or 1)
            added.setdefault(path, set()).update(range(start, start + length))
    return {path: lines for path, lines in added.items() if lines}
