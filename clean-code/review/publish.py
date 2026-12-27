"""Writes a state file that another hook can read at any moment."""
import os


def publish(path, text, draft_folder):
    """The file appears at path whole. draft_folder is on the same disk, where no hook lists it."""
    draft = draft_folder / f"{path.name}.{os.getpid()}"
    draft.write_text(text, encoding="utf-8")
    draft.replace(path)
