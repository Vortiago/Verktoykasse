"""Finds the code a turn added, by comparing git trees taken at its start and end."""
import ast
import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path

SLASH_SUFFIXES = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".cs", ".css", ".java",
                  ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".kt", ".swift", ".php", ".scss"}
HASH_SUFFIXES = {".sh", ".bash", ".ps1", ".psm1", ".py", ".rb"}
CODE_SUFFIXES = SLASH_SUFFIXES | HASH_SUFFIXES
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

    def __init__(self, repo, request_folder):
        self.repo = repo
        self.folder = request_folder / hashlib.sha256(str(repo).encode()).hexdigest()
        self.saved = self.folder / "tree"
        self.env = {
            "GIT_INDEX_FILE": str(self.folder / "index"),
            "GIT_OBJECT_DIRECTORY": str(self.folder / "objects"),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": self._repo_path("objects"),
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
        self.saved.write_text(tree)

    def diff_since_saved(self, context_lines, excluded=()):
        """Nothing, not an error, for a repo that was not there when the prompt arrived."""
        if not self.saved.exists():
            return ""
        exclusions = [f":(exclude,literal){path}" for path in excluded]
        return git(self.repo, "diff", f"--unified={context_lines}", "--no-color", "--no-ext-diff",
                   "--no-prefix", self.saved.read_text(), self.take(), "--", *CODE_PATHSPECS, *exclusions,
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
