# Verktøykasse

A toolbox of skills Claude reads and tools I run myself. The vanilla-* skills
carry a zero-dependency, no-build web toolkit whose files are distributed by
copying, never by packaging.

## Language

### Distribution

**Canon**:
The single authoritative copy of a shared file. For the web toolkit it lives in
`vanilla-web`, for the OpenCode and Claude Code sidecars it lives in `sidecar-core`, and every
other copy is derived from it.
_Avoid_: master copy, upstream, source of truth

**Vendored copy**:
A byte-copy of a canon file carried by a consumer (another skill or an app),
identified by its stamp. Edited only by re-copying from canon.
_Avoid_: fork, snapshot, mirror

**Stamp**:
The one-line provenance header on a vendored copy, naming its canon path, a
sha256 of the canon bytes it carries, and the commit it was copied at. The hash
decides stale against forked. The commit is for a human reader.
_Avoid_: banner, watermark

**Stale**:
A vendored copy that is untouched locally but whose canon has since moved.
Resolved by re-copying, and never an error.

**Forked**:
A vendored copy that differs from what its stamp says was copied: a local edit
that violates the `extend-don't-fork` invariant. Always an error.
_Avoid_: diverged, dirty

### Sidecars

**Sidecar**:
A plugin that follows a session beside the main model, often with a small model
of its own.

**Job**:
What a sidecar does with a conversation: its prompt, and how it reads the reply.
It knows nothing about the tool it runs in.

**Look**:
One pass of a sidecar over the messages it has not read yet.
_Avoid_: poll, tick

### Quality

**Gate**:
The set of mechanical checks a session must pass before shipping. One command,
same locally and in CI.
_Avoid_: pipeline, checks, lint suite

**Gate half**:
One member check of the gate (typecheck, a `check-*` script, the test run). The
gate discovers its halves, so adding one is a file drop, not a docs change.

**Pinned environment**:
The single environment whose rendering owns the visual-regression baselines
(this repo: CI). Screenshots taken elsewhere are advisory, never authoritative.

**Explore issue**:
An issue whose resolution requires a prototype or measurement before an
implement/close decision. Not committable work as filed.
_Avoid_: spike (the outcome is a decision recorded on the issue, not code)

### OpenCode coordination

**Coordinator**:
An OpenCode session that delegates work to its own threads. Several
coordinators can work on the same project.

**Area**:
The work a coordinator looks after. An area can cover a whole project or
part of one, such as the dashboard.

**Thread**:
A full OpenCode session that runs in a worker. A thread belongs to at most
one coordinator.

**Worker**:
The isolated environment that runs a thread. The worker can keep running
after the thread finishes a task.

### Web toolkit

**Declarative face**:
The markup-facing way to reach component behaviour (`<vc-*>` elements, invoker
commands, popovers), as opposed to the factory (JS) contract underneath.

**Interaction hold**:
The condition of a host that a person is mid-interaction inside it: a control
focused, a popover/dialog open, or a text selection touching it. A live
re-render must not swap DOM out from under one.
_Avoid_: render skip, debounce

**Held swap**:
A region render deferred by an interaction hold rather than discarded. Exactly
one party owns landing it: the renderer itself, or the caller that asked only to
be told the host was held. It is dropped rather than landed if a later render
proves the DOM has caught up on its own.
_Avoid_: dropped render, skipped render, stale render
