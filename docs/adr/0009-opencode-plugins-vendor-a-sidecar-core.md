# 0009: OpenCode plugins vendor a shared sidecar core

- Status: Proposed
- Date: 2026-12-29
- Deciders: Atle

## Context

The OpenCode plugins grew side by side and repeated each other: the takeover after a
reload, the read-and-follow loop of the sidebar, click handling, dialogs, log files, RPC
schemas and the gate script. The copies had drifted. Only two of four click handlers ignored a
drag that ends in an ordinary release, and only two of three plugins with a session loop
stopped an older copy after a reload.

`summary-sidecar` already vendored five files from `tasklist-sidecar/core/`. That made one
plugin the owner of code that is not about task lists.

OpenCode installs a plugin from its Git subdirectory alone
(`github:Vortiago/Verktoykasse#main::path:<plugin>`), so an import from a sibling directory
does not resolve on the user's machine.

## Decision

- `sidecar-core/` is the canon for what the OpenCode plugins share. It is no plugin itself.
- Each plugin carries a committed vendored copy in `<plugin>/sidecar-core/`, with the stamp
  of ADR 0005. `sidecar-core/tools/vendor.mjs` writes the copies.
- The stamp says `@generated`, so linters and reviewers can skip a copy. The root
  `.gitattributes` makes GitHub collapse the copies in a diff.
- The imports of a plugin decide which files it carries, directly or through another core
  file. There is no list to maintain, and a file that nothing imports any more is drift.
- Each plugin's gate fails on drift, and so does the gate of the core.
- `tools/gate.mjs` is imported from the core and not vendored, because the gate only runs in
  a full checkout.
- The Claude Code sidecars use the same canon. What only they need sits in
  `sidecar-core/claude-code/`, and a copy keeps that folder. One plugin directory serves both
  tools: the job is shared, and each tool has its own folder, `opencode/` or `claude-code/`.
- A file that `auto-mode` uses types OpenCode by its structure. That plugin
  has no runtime packages, and its type check installs none of OpenCode's.

## Consequences

- A fix lands in the core once and reaches every plugin in the same commit.
- A change to the core shows up in the diff once per plugin that carries the file.
- The registry that `ownership.ts` keeps on `globalThis` is a contract between plugin
  versions, because an old and a new copy can run in one process.

## Alternatives considered

- **An npm package.** Rejected: every fix needs a release and a version bump in each plugin.
- **A Git dependency on the core's subdirectory.** Rejected: it adds a network fetch to every
  install, and a plugin at one commit could run with a core from another.
- **A framework that owns the whole plugin.** Rejected: the plugins differ in which
  events they follow and in what order. The core offers parts, and each plugin keeps its
  own event loop.
