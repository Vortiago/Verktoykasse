"""Finds the comments past the length limit, the one rule a script can check."""
import re

from snapshots import HASH_SUFFIXES

MAX_COMMENT_LINES = 4
TOOL_INPUT = re.compile(r"""@|<\w|</|shellcheck\s|requires\s|noqa|type:|mypy:|ruff:|pylint:|fmt:|isort:
    |pragma|region|endregion|eslint|prettier-|biome-|c8\s|v8\s|istanbul\s|ts-|go:|nolint|phpcs:|rubocop:
    |canonical\ source:|GENERATED\ by""", re.X | re.I)
LICENCE = re.compile(r"copyright|licen[cs]e", re.I)

# Each pattern matches a comment or a literal, whichever starts first, so a quote
# inside a comment opens no literal and a # inside a literal opens no comment.
SHELL_LITERAL = re.compile(r"""(?P<comment>(?<!\S)\#[^\n]*) | \\. | '[^']*' | "(?:\\.|[^"\\])*"
    | <<-?[ ]*(?P<quote>['"]?)(?P<tag>\w+)(?P=quote)[^\n]*\n(?s:.*?)^\s*(?P=tag)$""", re.M | re.X)
POWERSHELL_LITERAL = re.compile(r"""(?P<comment><\#(?s:.*?)\#>|\#[^\n]*)
    | @'\n(?s:.*?)^'@ | @"\n(?s:.*?)^"@ | '[^'\n]*' | "(?:`.|[^"`\n])*" """, re.M | re.X)
SCRIPT_LITERAL = re.compile(r"""(?P<comment>\#[^\n]*) | \"{3}(?s:.*?)\"{3} | '{3}(?s:.*?)'{3}
    | "(?:\\.|[^"\\\n])*" | '(?:\\.|[^'\\\n])*'""", re.X)
SLASH_LITERAL = re.compile(r"""(?P<comment>//[^\n]*|/\*(?s:.*?)\*/) | `(?s:\\.|[^`\\])*`
    | "(?:\\.|[^"\\\n])*" | '(?:\\.|[^'\\\n])*'""", re.X)
LITERALS = {".sh": SHELL_LITERAL, ".bash": SHELL_LITERAL, ".ps1": POWERSHELL_LITERAL,
            ".psm1": POWERSHELL_LITERAL, ".py": SCRIPT_LITERAL, ".rb": SCRIPT_LITERAL}


def blank_literals(source, suffix):
    """Empties each string and heredoc, and keeps the line numbers."""
    def blank(match):
        return match[0] if match["comment"] else "\n" * match[0].count("\n")
    return LITERALS.get(suffix, SLASH_LITERAL).sub(blank, source)


def find_comment_lines(source, suffix):
    """Line numbers of whole-line prose comments. A tag or a directive is a tool's input, not prose."""
    numbers, in_block = [], False
    for number, line in enumerate(blank_literals(source, suffix).splitlines(), 1):
        text = line.strip()
        if suffix in HASH_SUFFIXES:
            is_comment = text.startswith("#") and not text.startswith("#!")
        else:
            opens = text.startswith("/*")
            is_comment = in_block or opens or text.startswith("//")
            in_block = (in_block or opens) and "*/" not in text
        prose = text.strip("/*#!- \t")
        if is_comment and prose and not TOOL_INPUT.match(prose):
            numbers.append(number)
    return numbers


def is_licence_header(source, block):
    lines = source.splitlines()
    above, comment = lines[:block[0] - 1], lines[block[0] - 1:block[-1]]
    opens_file = all(line.startswith("#!") or line.strip() in ("", "/*", "/**") for line in above)
    return opens_file and any(LICENCE.search(line) for line in comment)


def find_long_comments(source, suffix, added):
    """(first line, length) of each comment past the limit that holds an added line."""
    blocks = []
    for number in find_comment_lines(source, suffix):
        if blocks and number == blocks[-1][-1] + 1:
            blocks[-1].append(number)
        else:
            blocks.append([number])
    return [(block[0], len(block)) for block in blocks
            if len(block) > MAX_COMMENT_LINES and added.intersection(block)
            and not is_licence_header(source, block)]
