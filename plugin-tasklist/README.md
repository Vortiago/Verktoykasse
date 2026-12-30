# tasklist-sidecar

A small model follows a coding session and keeps its task list. It can remind
the main model about unfinished work. The main model needs no task tools.

It runs in Claude Code and in [OpenCode](https://opencode.ai) 2.6.7 or later.
The job knows nothing about either tool. Each tool has its own adapter.

## Install

### Claude Code

```sh
claude plugin marketplace add Vortiago/Verktoykasse
claude plugin install tasklist-sidecar@verktoykasse
```

### OpenCode

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:plugin-tasklist'
```

Install it on the machine that runs the OpenCode server.

## Settings

### Claude Code

Open `/config` and set **Model** to `haiku`, `sonnet` or `opus`. The default is
`haiku`. The sidecar runs on your Claude Code login at low effort.

### OpenCode

Set the model and its effort in `opencode.jsonc`:

```jsonc
"plugins": [
  {
    "package": "github:Vortiago/Verktoykasse#main::path:plugin-tasklist",
    "options": { "model": "anthropic/claude-haiku-5-5", "effort": "low" }
  }
]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | `anthropic/claude-haiku-5-5` | any model from `opencode models`, as `provider/model` |
| `effort` | `low` for the default model | the name of a variant of that model |

If you set `model` without `effort`, the model uses its own default.
The sidebar shows the model and effort in use.

## What it does

The sidecar looks automatically when OpenCode delivers a user message and when a turn ends.
Tool steps, automatic reminders and notices wait for the next look.
Before compaction, the sidecar keeps unread results in memory for that look.
Compaction alone does not call the sidecar model.

Each look sends one standalone prompt. Fixed instructions and earlier messages
come first so the model server can reuse the unchanged part.
The omitted message count, new messages, previous wait and task list follow.
The list includes all open tasks and up to 100 recent completions.
The model returns changes: `add`, `start`, `block`, `wait`, `complete` or `drop`.
The model reviews every open task, so it can close one that an earlier look missed.

- **Every change needs a quote from the conversation.** The sidecar rejects
  a change if it cannot find the quote.
- **Only you and the main model can add or drop a task.** Text from a tool, such
  as a file or a web page, counts as proof of a result and nothing else.
- **One look runs at a time in each session.** Automatic triggers that arrive meanwhile
  share one more look. A manual refresh can wait alongside it.
- **A failed look leaves its messages unread.** The running sidecar keeps them
  in memory across compaction until it saves a successful update.
  It sends each message once per attempt, in batches if needed, oldest first.
- **Completed tasks stay in the session** across new requests and compactions.
  The sidecar can reopen a task that needs more work. It can drop only open tasks.
  If you ask to repeat finished work, it can add a new task with the same name.
- **Subagents get no list.** Their work is part of the parent's task.

### Task statuses

| Sidebar | Status | Meaning |
| --- | --- | --- |
| ⬜ | `pending` | Work has yet to start. |
| 🔄 | `in_progress` | The assistant is working on it. |
| 🚫 | `blocked` | Someone must act first, for example to grant permission. |
| ⏳ | `waiting` | A command, CI job or subagent is running. |
| ✅ | `completed` | The conversation confirms the result. |

Blocked and waiting tasks stay open. Each status needs a quote from a new message.
To resume one with `start`, the model must quote a later new message that shows work can continue.
It can also complete or drop the task directly.
The sidecar learns about results from the conversation. It does not poll CI.

### Check the list yourself

The OpenCode sidebar and the Claude Code pane have two actions:

- **Refresh** asks the sidecar to review the saved list, even if nobody has spoken since its last look.
  It can find a missed request or mark work complete from an earlier result.
  The review includes up to 48,000 characters of earlier conversation, compared with 12,000 for an automatic look.
  Unread messages keep their own budget of 24,000 characters per batch.
  Refresh cannot send a reminder or use an old request to reopen completed work.
- **Send open tasks** asks the main agent for a brief status update on each pending, in-progress, blocked or waiting task.
  It uses the latest saved list, even during a refresh. It skips completed tasks and sends nothing when the list has no open work.
  The request waits for the main agent to finish its current turn. It asks for a report only.

Refresh uses the conversation the app still has. After compaction, a summary can confirm a result.
Only a request from you or a plan from the assistant can add a task.

### OpenCode sidebar

During an automatic model call, the model row shows **updating**.
The **Refresh** button shows **Refreshing…** while a manual review waits or runs.
Both actions also appear under `Ctrl+P` as **Refresh task list** and **Send open tasks to main agent**.

The sidebar shows all open tasks first, followed by the five most recent
completions, newest first. For saved tasks without a recorded completion
order, it uses reverse creation order.

The sixth completion adds a heading, **▸ 1 older completed task**.
Click the heading to show or hide older tasks.
You can also press `Ctrl+P` and choose **Toggle older completed tasks**.
Neither action calls a model.

### Claude Code pane

The sidecars share one pane, beside the conversation in the fullscreen
layout. It opens with the session in a terminal of 144 columns or more.
Each plugin also works alone.

- The pane groups tasks as the OpenCode sidebar does.
- **Updating…** replaces **Refresh** while the sidecar works.
- **Send open tasks** appears when there is open work. It shows **Sending…** until Claude Code accepts or declines the request.
- Click **▸ older completed tasks** to show or hide older tasks.
- `/tasklist` opens the pane at any width.

### Slow or failed updates

Each update has nine minutes, including retries. A slow request can keep its
place in a busy local model's queue. If a call fails earlier, the sidecar
retries after 2 seconds and again after 10 seconds. When time runs out,
the next trigger starts a fresh update.

If the update times out or all attempts fail, the sidebar keeps the saved
tasks and shows the reason until the next successful update.

### Reminders

The sidecar stays silent by default. When a turn ends successfully, the sidecar
model decides whether the main model overlooked work it can do now. It sets
`nudge: true` for each such task in its review. The sidecar includes only
tasks still pending or in progress after the changes. A blocked or waiting
task does not prevent a reminder about independent work.

Only the final look can request a reminder. If a delayed delivery already
included the last message, the model can review open tasks again without changing the list.
The sidecar never saves permission to send a reminder in a later turn.

The sidecar checks that OpenCode is still idle before it queues the reminder.
If work starts during submission, OpenCode holds the message until the turn
ends. A queued reminder cannot steer a running turn.

There is no reminder:

- when the model omits a decision, gives an invalid review or reports a wait for the whole session
- when a change fails its evidence check
- when OpenCode reports background work, such as a command or a subagent
- when OpenCode does not confirm that the same turn is still idle
- when new input arrives or the main model resumes work
- after two reminders without progress
- after an answer in words alone, until something changes
- in the `plan` agent
- after an interrupt or a failure

Progress depends on the full list of open tasks. Selecting different tasks
for a reminder does not reset the limit. An answer that reports a wait keeps
the remaining reminders available when the result arrives.

### After a compaction

The first model call after a finished compaction gets all open tasks and the
100 most recent completions once, as its last message.
The saved list and sidebar keep all completions.

## In Claude Code

The parts above hold in Claude Code too, with these differences:

- The list is saved with the session. It survives a resume, and `/clear` starts a new list.
- There is no reminder in plan mode, or while background work or a scheduled wake-up is pending.
- A run without a person, such as `claude -p`, has no sidecar.
- There are no log or state files.

## Files

OpenCode only.


Each session has these files in `~/.opencode/tasklist-sidecar/`:

- `<sessionID>.json` holds the list and the ids of the messages already read.
- `<sessionID>.log.jsonl` records the model, the time each look took, and the
  changes it accepted or rejected. The lines quote the conversation.
  `report.waiting` shows the wait in effect. `report.invalidWaiting` means
  the model omitted the wait or returned an unknown value.
  `report.nudge` lists the task IDs selected after validation. A separate
  `reminder` entry confirms that OpenCode accepted the message.
- `sessions/<sessionID>.json` holds the state of the session and its subagents as
  a tree, for a dashboard. An archived or deleted session loses this file, within
  a minute when another OpenCode server deleted it.

## Layout

- `sidecar-core/` holds vendored copies of the files that the sidecars share,
  such as the loop. Edit them in [`sidecar-core`](../sidecar-core/README.md).
- `jobs/tasklist/` holds the prompt, the checks on each change, and the reminder
  text. Every function is pure.
- `opencode/` connects both to OpenCode, and draws the sidebar.
- `claude-code/` connects both to Claude Code, and draws the card in the pane.

To build another sidecar, follow the steps in
[`sidecar-core`](../sidecar-core/README.md).

Run the gate with `node tools/check.mjs`.

## Limits

- `opencode run --standalone` stops its server when the turn ends, so the last
  look and the reminder do not run there.
- Reloading the plugin clears the backlog in memory. The next update can still
  read any unread messages that OpenCode keeps in context.
- A quote does not prove that the task name matches it. The names come from a
  model that also reads tool output, so a hostile file can still influence them.
  Each name is one short line, and the reminder says that names are no
  instructions.
- A local server that takes one request at a time makes the sidecar and the main
  model wait for each other.

## Licence

MIT
