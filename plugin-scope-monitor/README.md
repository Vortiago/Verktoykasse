# Scope Monitor

Scope Monitor saves your request and checks whether the coding agent still
needs its current work to meet it. Click **Scope** in the footer to inspect
the scope or decide on a proposed change. The plugin runs in
[OpenCode](https://opencode.ai) 2.6.7, independently of Summary, Tasklist,
Auto mode and the coding agent's plan.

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
      "options": { "model": "provider/model", "effort": "low", "github": false }
    }
  ]
}
```

`model` selects the reviewer only. `effort` defaults to `low`. Choose a
variant your reviewer supports. With no `model`, the monitor stays off.
The plugin leaves the primary model and its effort unchanged.

## Decide on a change

The first user request in a coding session sets version 1. Progress reports,
failed attempts and compactions leave it unchanged. The monitor can ask the
agent to reconsider a detour without asking you to decide anything.

If the reviewer sees a reason to extend the task, **Scope: pending (1)**
appears in amber. The agent gets a reminder to continue within the existing
scope, look for a narrower approach and report any remaining dependency.

1. Click **Scope** or select **Show session scope** in the command palette.
2. Compare the proposed addition and its reason with the current scope and quoted work.
3. Choose an action for that change.

| Action | Result |
| --- | --- |
| **Approve** | Add the displayed text to the scope and increase its version. |
| **Reject** | Record the rejection and keep the scope unchanged. |
| **Decide later** | Close the dialog and leave the request pending. **Esc** does the same. |

The dialog reads saved state. Opening it makes no model or GitHub request.
Each decision names a specific proposal and scope version. Other terminals
receive the update. The coding agent receives the decision on its next
model request. An idle session stays idle.

You can also give a direct instruction in chat, such as “Also implement
#43”. The monitor saves recognised English instructions verbatim after
filtering. It can miss indirect wording or misinterpret an imperative.
Status questions and suggestions stay in the conversation. A matching
instruction can settle a pending change. The history shows what the
monitor recorded and when.

Only use the plugin with trusted clients. A connected client with access
to the plugin RPC can read the scope and submit a decision. The plugin
exposes no approval tool to the coding agent. All tool permissions still
apply.

## GitHub issues

Set `"github": true` only if the reviewer may read issues and comments,
including private ones. Install and authenticate `gh` on the OpenCode
server. The default is off.

With lookup enabled, the monitor reads up to three distinct issue references
in the initial request and recognised instructions. Use `#42` in the current
repository, `owner/repo#42` or a GitHub.com issue URL. The monitor ignores
pull requests and references in code spans.

The monitor reads the full issue body and paginated comments with `gh api`.
It sends the filtered text to the reviewer in batches. The reviewer selects
numbered lines for acceptance criteria and exclusions. Each list holds up to
12 excerpts of 360 characters. The dialog marks incomplete results, including
timeouts. Explicit sections such as **Done when** remain useful if the model
fails. The monitor saves the result for the session. Later edits on GitHub
cannot silently change the saved scope.

The reviewer also gets titles and short descriptions of up to eight related
issues per ticket in the same repository. These can include a parent, siblings,
children, dependencies and references from the body and comments. A sibling can explain
why work belongs elsewhere. A dependency may still be necessary. Neither
links nor comments grant permission to expand the task.

## Footer

| Status | Meaning |
| --- | --- |
| `Scope: on` | Monitoring is active. A number after the label counts nudges in this session. |
| `Scope: checking` | The reviewer is working. The coding agent can continue. |
| `Scope: pending (2)` | Two changes await your decision. The dialog shows any check failure. |
| `Scope: error` | A check failed, timed out or returned invalid evidence. The next check can recover. |
| `Scope: off` | The plugin has no configured reviewer. |

The monitor skips Plan, subagents and archived sessions.

## When the monitor speaks

- After six continuations in a turn, the monitor checks for new work.
  It repeats every six continuations, at most once a minute per turn.
- One check runs at a time per session. A check or source read has three minutes.
- A short request without GitHub issues needs no initial model call.
  For a request over 600 characters, the reviewer selects requirements once.
- The reviewer looks for an unrequested responsibility, problems caused by
  the chosen approach or a repeated attempt without new evidence.
- A warning needs exact excerpts from your request and the current work.
  The plugin selects a fixed question. Advice goes into one outgoing
  [model request](https://opencode.ai/docs/build/plugins/server#model-requests)
  and stays out of saved conversation history.
- The monitor waits five minutes after a nudge. It suppresses the same
  kind of warning for 30 minutes. Each distinct proposal gets its own reminder.
  The monitor checks for repeated wording and evidence before asking again.
- New input, a question response, a change of agent or the end of a turn
  cancels pending advice. Advice also expires after 12 more steps or three
  minutes from the start of the check.

The reviewer can make mistakes. It can miss a first edit, changes between
checks or work completed before the next model request.

## What the reviewer sees

The reviewer sees the saved scope, pending changes, recent rejections and
up to ten requests or selected answers. Questions supply context. Later
corrections take precedence.
It excludes known sidecar reminders, messages from other sessions, generated
summaries and hidden reasoning.

The reviewer gets up to eight recent statements or edits. It can also see
earlier rejected approaches and file names from snapshots. With GitHub
lookup off, structured `gh issue view` results from the agent can supply
excerpts from up to two issues you named. File names alone cannot trigger a nudge. Scripts,
concurrent writes and missing snapshots can leave gaps.

The monitor omits common sensitive paths and credential assignments from edit excerpts.
The filters can miss private information. Treat the reviewer as a reader of
your project.

The server saves scope history, selected requirements, pending changes
and decisions in [OpenCode plugin storage](https://opencode.ai/docs/build/plugins/server#storage).
It keeps up to 12,000 characters per saved user instruction.
The dialog shows the latest assessment separately. Recent work, assessments
and counters stay in memory for up to 128 sessions per location.
A reload clears those temporary records. Archive, deletion, a move or a
committed revert clears the saved scope and temporary records for that session.

## Test

From this directory, run `node tools/check.mjs` with Node 24. The gate checks
vendored files, types and scripted tests without calling a model.

To evaluate a reviewer, run `node tools/evaluate.ts 'provider/model#low'`.
This makes six model requests with invented examples. They cover a proposal,
an approval, a detour, a regression test, a later instruction and an unrelated feature.
They test the reviewer's judgements. They cannot measure how often a nudge
prevents wasted work.

Edit shared files in [sidecar-core](../sidecar-core/README.md).

## Licence

MIT
