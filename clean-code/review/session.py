"""What the hook remembers between the events of one Claude Code session."""
import contextlib
import os
import shutil
import tempfile
import time
from pathlib import Path

from publish import publish

STATE_ROOT = Path.home() / ".cache" / "verktoykasse" / "clean-code-review"
STATE_LIFETIME_SECONDS = 7 * 24 * 3600


class Request:
    """One message from the user, and the work the agent does for it."""

    def __init__(self, folder):
        self.folder = folder
        self._text = folder / "text"
        self._stopped = folder / "stopped"
        self._claimed = folder / "claimed"
        self._next = folder / "next"

    def start(self, text):
        self.folder.mkdir(parents=True, exist_ok=True)
        self._text.write_text(text, encoding="utf-8")

    def end_at(self, newer):
        publish(self._next, newer.folder.name, self.folder)

    def next_folder(self):
        """The request after this one, or None. Its first snapshot shows how this one left the code."""
        return self.folder.with_name(self._next.read_text()) if self._next.exists() else None

    def text(self):
        return self._text.read_text(encoding="utf-8")

    def resume(self):
        self._stopped.unlink(missing_ok=True)

    def stop(self):
        self._stopped.touch()

    def is_stopped(self):
        return self._stopped.exists()

    def claim_review(self):
        """False when this request already had its one review."""
        try:
            self._claimed.touch(exist_ok=False)
        except FileExistsError:
            return False
        return True


class Session:
    """Finds a request by prompt_id: a background Stop can run after the next message arrived."""

    def __init__(self, session_id):
        self.folder = STATE_ROOT / session_id
        self._prompts = self.folder / "prompts"
        self._held = self.folder / "held"
        self._prompts.mkdir(parents=True, exist_ok=True)
        self._held.mkdir(exist_ok=True)
        # A write inside a subfolder leaves this time alone, and remove_old_sessions reads it.
        os.utime(self.folder)
        self._newest = self.folder / "newest"

    def _request(self, request_id):
        return Request(self.folder / "requests" / request_id)

    def start_request(self, prompt_id, text):
        request = self._request(prompt_id)
        request.start(text)
        if self._newest.exists():
            self._request(self._newest.read_text()).end_at(request)
        (self._prompts / prompt_id).write_text(prompt_id)
        publish(self._newest, prompt_id, self.folder)
        return request

    def resume_newest_request(self, prompt_id):
        """For a prompt that Claude Code sent itself: the agent goes on with the user's request."""
        if self._newest.exists():
            newest = self._newest.read_text()
            (self._prompts / prompt_id).write_text(newest)
            self._request(newest).resume()

    def find_request(self, prompt_id):
        """None when the hook was installed after this prompt."""
        prompt = self._prompts / prompt_id
        return self._request(prompt.read_text()) if prompt.exists() else None

    def is_working(self):
        return not self._request(self._newest.read_text()).is_stopped()

    def hold(self, request, note):
        publish(self._held / request.folder.name, note, self.folder)

    def take_held(self):
        """Every held note, oldest first: reviews of several requests can overlap."""
        with tempfile.TemporaryDirectory(dir=self.folder) as claimed:
            for path in self._held.iterdir():
                # A rename succeeds for one hook only, so two that stop together share no note.
                with contextlib.suppress(FileNotFoundError):
                    path.rename(Path(claimed, path.name))
            notes = sorted(Path(claimed).iterdir(), key=lambda path: path.stat().st_mtime)
            return "\n\n".join(path.read_text(encoding="utf-8") for path in notes)


def remove_old_sessions():
    oldest = time.time() - STATE_LIFETIME_SECONDS
    for session in STATE_ROOT.glob("*"):
        # The hook of another session can remove the same folder first.
        with contextlib.suppress(FileNotFoundError):
            if session.stat().st_mtime < oldest:
                shutil.rmtree(session, ignore_errors=True)
