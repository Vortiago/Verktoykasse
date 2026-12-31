# Scope Monitor

Scope Monitor checks whether the coding agent still needs its current work
to meet your request. It runs during long turns in [OpenCode](https://opencode.ai)
2.6.7. It works independently of Tasklist, Auto mode and the primary agent's
own plan.

For example, a camera fix might lead the agent to suspend all scripts.
The monitor can quote the request and the proposed change, then ask:

> Which acceptance criterion needs this extra responsibility? Consider a narrower change.

The coding agent decides whether to continue or reconsider. Scope Monitor
cannot block tools, revert changes, grant permission or start a new turn.

## Install

Choose a reviewer you trust with your requests and code. Each check sends
excerpts to that model. A shared model server can queue the coding agent
behind a review.

Add this entry to `plugins` in `opencode.jsonc` on the OpenCode server.
Replace `provider/model` with an ID from `opencode models`.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Vortiago/Verktoykasse#main::path:plugin-scope-monitor",
      "options": { "model": "provider/model", "effort": "low" }
    }
  ]
}
```

`model` selects the reviewer only. `effort` defaults to `low`. Choose a
variant your reviewer supports. With no `model`, the monitor stays off.
The plugin leaves the primary model and its effort unchanged.

## Footer

| Status | Meaning |
| --- | --- |
| `Scope: on` | Monitoring is active. A number after the label counts nudges in this session. |
| `Scope: checking` | The reviewer is working. The coding agent can continue. |
| `Scope: error` | A check failed, timed out or returned invalid evidence. The next check can recover. |
| `Scope: off` | The plugin has no configured reviewer. |

The monitor skips Plan, subagents and archived sessions.

## When the monitor speaks

- After six continuations in a turn, the monitor checks for new work.
  It repeats every six continuations, at most once a minute per turn.
- One check runs at a time per session. A check has three minutes.
- The reviewer looks for an unrequested responsibility, problems caused by
  the chosen approach or a repeated attempt without new evidence.
- A warning needs exact excerpts from your request and the current work.
  The plugin selects a fixed question. Advice goes into one outgoing
  [model request](https://opencode.ai/docs/build/plugins/server#model-requests)
  and stays out of saved conversation history.
- The monitor waits five minutes after a nudge. It suppresses the same
  kind of warning for 30 minutes.
- New input, a question response, a change of agent or the end of a turn
  cancels pending advice. Advice also expires after 12 more steps or three
  minutes from the start of the check.

The reviewer can make mistakes. It can miss a first edit, changes between
checks or work completed before the next model request.

## What the reviewer sees

The monitor keeps the original request and up to nine later requests or
selected answers. Questions supply context. Later corrections take precedence.
It excludes known sidecar reminders, messages from other sessions, generated
summaries and hidden reasoning.

The reviewer gets up to eight recent statements or edits. It can also see
earlier rejected approaches, file names from snapshots and excerpts from
up to two issues you named. Issue details come from structured
`gh issue view` results. File names alone cannot trigger a nudge. Scripts,
concurrent writes and missing snapshots can leave gaps.

The monitor reads the session without opening files or running commands.
It omits common sensitive paths and credential assignments from edit excerpts.
The filters can miss private information. Treat the reviewer as a reader of
your project.

Evidence stays in memory across compactions for up to 128 sessions per
location. Archive, deletion, a move or a committed revert clears that
session's evidence. A reload clears the cache. The next check can recover
only what OpenCode still has in context.

## Test

From this directory, run `node tools/check.mjs` with Node 24. The gate checks
vendored files, types and scripted tests without calling a model.

To evaluate a reviewer, run `node tools/evaluate.ts 'provider/model#low'`.
This makes four model requests with invented examples. They cover a detour,
a regression test, a later change of scope and an unrelated feature.
They test the reviewer's judgements. They cannot measure how often a nudge
prevents wasted work.

Edit shared files in [sidecar-core](../sidecar-core/README.md).

## Licence

MIT
