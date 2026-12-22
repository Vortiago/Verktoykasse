"""Finds the comments past the length limit, the one rule a script can check."""
from snapshots import HASH_SUFFIXES

MAX_COMMENT_LINES = 4


def find_comment_lines(source, suffix):
    """Line numbers of whole-line prose comments. A tag or a directive is a tool's input, not prose."""
    numbers, in_block = [], False
    for number, line in enumerate(source.splitlines(), 1):
        text = line.strip()
        if suffix in HASH_SUFFIXES:
            is_comment = text.startswith("#") and not text.startswith(("#!", "#requires"))
        else:
            opens = text.startswith("/*")
            is_comment = in_block or opens or text.startswith("//")
            in_block = (in_block or opens) and "*/" not in text
        prose = text.strip("/*#<!- \t")
        if is_comment and prose and not prose.startswith("@"):
            numbers.append(number)
    return numbers


def find_long_comments(source, suffix, added):
    """(first line, length) of each comment past the limit that holds an added line."""
    blocks = []
    for number in find_comment_lines(source, suffix):
        if blocks and number == blocks[-1][-1] + 1:
            blocks[-1].append(number)
        else:
            blocks.append([number])
    return [(block[0], len(block)) for block in blocks
            if len(block) > MAX_COMMENT_LINES and added.intersection(block)]
