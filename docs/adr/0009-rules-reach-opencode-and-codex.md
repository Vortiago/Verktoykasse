# 0009: The rules files reach OpenCode and Codex through their own instruction files

- Status: Accepted
- Date: 2026-12-22
- Deciders: Atle

## Context

The clean-code and Simplified Technical English rules loaded in Claude Code only.
`install.sh --target opencode` skipped both directories, and Codex was not a
target. An agent cannot follow a rule it never receives.

Each CLI loads global instructions in its own way. These facts were checked by
sending one prompt from OpenCode 2.6.7 and Codex 0.179.0 to a local server and
reading the request.

- **OpenCode does not read `~/.claude/rules/`.** It loads the files its
  `instructions` array names, and follows a symlink among them.
- **OpenCode merges `opencode.json` with `opencode.jsonc`**, the `instructions`
  arrays included.
- **OpenCode reads `~/.claude/CLAUDE.md` only while no global `AGENTS.md`
  exists.** Creating that file silently drops the user's `CLAUDE.md`.
- **Codex reads one global file**, `~/.codex/AGENTS.md`, or
  `AGENTS.override.md` in its place. It has no rules directory and no import.

## Decision

**OpenCode gets symlinks and one `instructions` entry.** The rules files are
linked into `~/.config/opencode/rules/`, and `opencode.json` names
`~/.config/opencode/rules/*.md`. The installer writes the plain JSON file and
leaves an `opencode.jsonc` alone, because rewriting it would lose its comments.

**Codex gets a marked copy in `~/.codex/AGENTS.md`.** Each rules directory owns
the text between its own `begin` and `end` markers. The installer replaces that
text and keeps everything outside it. A broken marker pair is an error, because
guessing where the block ends could delete the user's text.

**The rules files stay one text for every CLI.** They name no tool that only one
CLI has.

## Consequences

- An edit to a rules file reaches Claude Code and OpenCode at once. Codex needs
  `./install.sh --target codex` again.
- `ste-review` stays Claude-only, because it is a Claude Code subagent file.
- `install.test.sh` runs in the gate, because the installer now edits files the
  user also edits.

## Alternatives considered

- **A global `AGENTS.md` for OpenCode.** Rejected: it stops OpenCode reading the
  user's `~/.claude/CLAUDE.md`.
- **A symlink at `~/.codex/AGENTS.md`.** Rejected: it leaves no place for the
  user's own instructions or for a second rules file.
- **A Codex `SessionStart` hook that prints the rules.** Rejected: it would stay
  current with no copy, but Codex runs a user hook only after the user reviews
  and trusts it, and until then the rules are silently absent.
