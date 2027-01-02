# Verktøykasse

[![gate](https://github.com/Vortiago/Verktoykasse/actions/workflows/gate.yml/badge.svg)](https://github.com/Vortiago/Verktoykasse/actions/workflows/gate.yml)

*Verktøykasse*: Norwegian for **toolbox**.

My skills for [Claude Code](https://claude.com/claude-code) and
[OpenCode](https://opencode.ai), and my terminal tools.

A **skill** contains instructions and helper code for an agent. By default,
`install.sh` links it into `~/.claude/skills/`.

A **tool** is a program I run myself. It runs from where it sits.

A directory is a skill when it holds a `SKILL.md`.

## Skills

- **[reload-opencode-plugin](reload-opencode-plugin/SKILL.md)**: reload an
  installed OpenCode terminal plugin when a window still shows the old version.
  The Python script previews the installed version. With approval, it requests
  one reload across terminals that share `cli.json` and restores the settings.
  Install with `./install.sh --target opencode reload-opencode-plugin`.

- **[vanilla-web](vanilla-web/SKILL.md)**: how websites get built here:
  vanilla ES modules, HTML `<template>` components loaded by JS (no HTML
  strings in JS), `@scope` CSS with `light-dark()` tokens and container
  queries, interaction-safe re-renders (`renderRegion`), SSE for live data,
  AbortController view lifecycle, native `<dialog>`/popover overlays, hash
  routing with view transitions, zero-dep node server, JSDoc+tsc gate.
  Ships three canonical skeletons: `templates.js`, `shell.js`, `serve.mjs`.

- **[vanilla-components](vanilla-components/SKILL.md)**: a concrete component
  library built *on* the `vanilla-web` conventions (the "what" to its "how"):
  copy-verbatim atoms (`panel`, `stat-card`, `chip`, `status-dot`, `tooltip`),
  shell components (`app-bar`, `side-nav` with a numbered "journey" variant,
  `view-header`), and controls (`button`, `field`, `progress`, `kv-row`,
  `empty-state`, `dialog`, `segmented-control`), and layout (`table-shell`,
  `checklist-row`) on the create-factory + `@scope` contract, plus a unified
  `light-dark()` design-token set extracted from across GitLandscape, Slipestein
  and TapScribe. No build, no deps, and each part is copied into an app
  (`vendor.sh` stamps provenance). Ships a runnable preview catalogue (`node serve.mjs` →
  `/preview.html`).

- **[statusline](statusline/SKILL.md)**: the status line for all my Claude Code
  sessions. A generic core renders fixed regions: `project ⎇ branch (worktree)`,
  two core-owned link regions (GitHub issue/PR, then services / running code),
  then a per-project status segment. Links are full URLs, clickable even where OSC-8 is
  stripped (tmux over ssh). `gh` lookups are background-cached so renders stay
  instant. A project adds an *extension* that declares links (`cl_addlink`) and
  prints status, sharing `lib.sh`. It lives committed at `.claude/statusline-ext.sh`
  (inert without the core) or personal at `~/.config/claude-statusline/projects/<project>.sh`.
  User-invocable as `/expand-statusline`, with a worked example at
  [`.claude/statusline-ext.sh`](.claude/statusline-ext.sh) (a live `🧰 skills` count).

- **[worktrees](worktrees/SKILL.md)**: git worktrees in the bare+sibling
  layout (`<repo>/.git` bare, working trees as siblings like `<repo>/main`).
  A layout-detecting `WorktreeCreate` hook handles bare+sibling *and* ordinary
  repos, PR-ref worktrees (`#123`), and `.worktreeinclude` file copying.
  The `clone-bare.sh` / `new-worktree.sh` helpers drive it. User-invocable as
  `/worktrees [repo] [branch]`.

- **[conventional-commits](conventional-commits/SKILL.md)**: Conventional
  Commits enforced machine-wide, zero deps. A POSIX-sh `commit-msg` hook wired
  globally through git 2.54 config-based hooks (`hook.conventional-commits`)
  validates every commit header (standard 11 types, `!`/`BREAKING CHANGE`,
  optional scope, and merge/revert/fixup allow-listed). Because PRs squash-merge,
  the PR title is the moniker that ships, so a Claude `PreToolUse(Bash)` hook
  validates `gh pr create` titles, blocks an empty PR body, and flags a
  breaking-change under-report against the branch, pointing at the reflow
  workflow. Both hooks share one `validate.sh`. User-invocable as
  `/conventional-commits`.

- **[verify-prd-implemented](verify-prd-implemented/SKILL.md)**: verify a PRD
  (epic / umbrella issue / spec) is *actually* done before closing it: map every
  user story to the code that delivers it AND the single assertion that guards
  it, then **mutation-check** each guard: break the behaviour, confirm the named test
  goes red, revert. The premise is that a green suite is not evidence of coverage
  (coverage is proven per-story, by an assertion watched go red), so it hunts the
  plausible-but-vacuous test with a bad-test catalogue (tautology /
  passes-with-zero / shape-only / passes-for-the-wrong-reason) in a disclosed
  [`test-patterns.md`](verify-prd-implemented/test-patterns.md), and returns a
  per-story matrix + a close / do-not-close verdict. Scales to a fan-out workflow
  for large PRDs. User-invocable as `/verify-prd-implemented`.

## Tools

- **[matrix](matrix/README.md)**: every open Claude Code session as Matrix rain
  in a terminal. One lane per session, coloured by status (green working, amber
  idle, red waiting), under a header with the name, status age, and opening
  prompt. It runs on Windows, Linux and macOS. Each platform brings its own
  console layer and terminal backend: the Windows console API with Windows
  Terminal, or termios with Konsole or tmux. On macOS tmux is the only terminal
  backend, and the rain still draws every lane outside tmux. `-ThisWindow` scopes
  the lanes to the terminal window the rain starts in, or to the tmux session
  under tmux. `-Click` raises a session's tab on click. `-Remote` and
  `-ExposeOnSSH` show the sessions on every machine you ssh to, over the
  forward on the login you already typed. `install-terminal-profile.ps1` adds a
  Windows Terminal profile for it. PowerShell 7, and Pester 5 or later for the
  tests.

- **[simplified-technical-english](simplified-technical-english/ste-rules.md)**:
  writing rules for documentation, based on ASD-STE100 Simplified Technical
  English. Guidance, not enforcement, and deliberately not a skill: it is two
  files. [`ste-rules.md`](simplified-technical-english/ste-rules.md) is the single
  source of the rules, symlinked to `~/.claude/rules/`, where it loads in every
  session, in any project. It governs four surfaces: a markdown file, a plan
  file, a commit or PR body, and Claude's own replies. It carries no `paths:`
  frontmatter, because a shell edit does not load a path-scoped rule and a reply
  or a commit body matches no path
  ([ADR 0003](docs/adr/0003-ste-rules-adopt-a-subset.md)).
  [`ste-review.md`](simplified-technical-english/ste-review.md) is a subagent that
  reviews on demand (`@ste-review`), covering markdown, **code comments and
  docstrings**, commit messages and PR bodies, and judging the things no pattern
  can catch, above all one term per concept. Nothing else references the file
  yet, so no other skill depends on it while it is new. The rules it does not
  adopt from the standard, and why, live in
  [ADR 0003](docs/adr/0003-ste-rules-adopt-a-subset.md).

- **[clean-code](clean-code/clean-code-rules.md)**: rules for comments, names,
  functions, files, errors and tests. Claude Code, OpenCode and Codex can load
  the same rules in every session. The rules end with four questions the agent
  checks against its diff. [ADR 0004](docs/adr/0004-clean-code-rules-adopt-a-subset.md)
  explains which rules the file takes from Clean Code.

  The [Claude Code hook](clean-code/review/hook.py) reviews a turn in the
  background when it adds at least ten lines of code. It makes one Sonnet call.
  Set `CLEAN_CODE_REVIEW_MODEL` under `env` in `~/.claude/settings.json` to
  choose another model.

  The optional [OpenCode plugin](clean-code/README.md) reviews code after
  a successful turn by any primary agent. It can read permitted source and search for
  callers. It uses the session model and variant unless you choose another.
  Click `review:` in the terminal status bar to see the result. Neither
  reviewer adds a message on a clean turn.

- **[plan-accept](plugin-plan-accept/README.md)**: an OpenCode 2
  plugin for plan-first work. One command, `/accept`, compacts the session,
  switches to the build agent, and starts building. Install it with
  `opencode plugin add` from the path in its
  [README](plugin-plan-accept/README.md).

- **[auto-mode](plugin-auto-mode/README.md)**: an OpenCode 2 plugin
  where a model you choose reviews risky tool calls. It allows the call, denies
  it with a reason, or asks you. `/auto-mode-setup` drafts standing notes for the
  reviewer. The plugin starts in a log mode that applies no verdict.
  Install it with `opencode plugin add` from the path in its
  [README](plugin-auto-mode/README.md).

- **[tasklist-sidecar](plugin-tasklist/README.md)**: a small model that follows
  an OpenCode 2 or Claude Code session, keeps its task list beside it, and reminds the
  main model of what is open. The main model has no task tools. The model and
  its effort are plugin options. Install it with
  `opencode plugin add` from the path in its
  [README](plugin-tasklist/README.md).

- **[summary-sidecar](plugin-summary/README.md)**: a headline, a
  short pitch and any measured results describe the current work, in a Claude Code
  pane or behind one line in the OpenCode 2 sidebar. The summary updates after your message and at the end of
  the turn. Click **Refresh** for an update during a long turn.

- **[pullrequests-sidecar](plugin-github-pullrequests/README.md)**:
  follow the pull requests that an OpenCode or Claude Code session creates, open
  them from the sidebar, and get review and CI updates in the session.

- **[sidecar-core](sidecar-core/README.md)**: the code that the OpenCode
  and Claude Code sidecars share, and the steps to add a new sidecar. Not a plugin itself: each
  plugin carries a vendored copy of the files it uses
  ([ADR 0009](docs/adr/0009-opencode-plugins-vendor-a-sidecar-core.md)).

- **[auto-compact](plugin-auto-compact/README.md)**: an OpenCode 2
  plugin that checks context size between steps and at the end of a turn.
  It also compacts idle sessions before the prompt cache expires and replaces
  the compaction prompt. The limits can differ for each model. Install it with
  `opencode plugin add` from the path in its
  [README](plugin-auto-compact/README.md).

## Install

```sh
./install.sh              # every skill, and both rules directories
./install.sh worktrees    # just one skill
```

Symlinks each skill into `~/.claude/skills/<name>`. Idempotent, and a real
directory already at a live path is backed up to `<path>.pre-verktoykasse`. With
no arguments it also installs the two rules directories,
`simplified-technical-english` and `clean-code`, whose files go to
`~/.claude/rules/` and `~/.claude/agents/` instead.

`--target opencode` and `--target codex` install the skills as plain symlinks
with no hook wiring. The two rules directories go where each CLI loads its
instructions from ([ADR 0010](docs/adr/0010-rules-reach-opencode-and-codex.md)):

| Target | Skills | Rules |
| --- | --- | --- |
| `claude` | `~/.claude/skills` | symlinks in `~/.claude/rules` |
| `opencode` | `~/.config/opencode/skills` | symlinks in `~/.config/opencode/rules`, named by `instructions` in `opencode.json` |
| `codex` | `~/.agents/skills` | a marked copy in `~/.codex/AGENTS.md` |

Codex holds a copy, so run `./install.sh --target codex` again after a change to
a rules file. `./install.test.sh` tests both targets.

For background review in OpenCode, [install the plugin](clean-code/README.md#install)
separately. The rules installer leaves your plugin list alone.

Claude Code loads rules through symlinks under `~/.claude/rules/`. Cowork
desktop sessions skip a symlinked rules file that points outside the working
directory, so the pattern is inert there.

A skill may ship its own `<skill>/install.sh` for extra wiring. For example
`worktrees` also symlinks its hook into `~/.claude/hooks/`, links the helper
scripts into your repos root (it prompts for the path, and you override with
`REPOS_ROOT=…`), and registers the `WorktreeCreate` hook in `settings.json`.

### Without a clone: Claude Code on the web

`bootstrap.sh` installs on a machine that has no clone, such as a Claude Code
web session. It fetches only the directories you name, plus the files at the
repo root, into `~/.local/share/verktoykasse`, and runs `install.sh` with the
same arguments. Put this in the environment's setup script:

```sh
curl -fsSL https://raw.githubusercontent.com/Vortiago/Verktoykasse/main/bootstrap.sh \
  | bash -s -- clean-code simplified-technical-english
```

A web session has only what its setup script installed. Without this line, no rule
and no hook reaches Claude there.

Name what to install. Any skill name works too. Set `VERKTOYKASSE_REF` to a
branch, tag or full commit SHA to pin a version, and `VERKTOYKASSE_DIR` to move
the checkout. The installed files are symlinks into the checkout. The script
expects a new container: where a clone lives on, use it and `install.sh`. For
`worktrees`, set `REPOS_ROOT` too, because its default is relative to the
checkout.
