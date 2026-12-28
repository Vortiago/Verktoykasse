# tasklist-sidecar

A small model follows a coding session and keeps its task list. It can remind
the main model about unfinished work. The main model needs no task tools.

It runs in [OpenCode](https://opencode.ai) 2.6.7 or later. The core knows
nothing about OpenCode, so another tool needs only an adapter, and another
sidecar needs only a job.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:tasklist-sidecar'
```

Install it on the machine that runs the OpenCode server.

## Settings

Set the model and its effort in `opencode.jsonc`:

```jsonc
"plugins": [
  {
    "package": "github:Vortiago/Verktoykasse#main::path:tasklist-sidecar",
    "options": { "model": "anthropic/claude-haiku-5-5", "effort": "low" }
  }
]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | `anthropic/claude-haiku-5-5` | any model from `opencode models`, as `provider/model` |
| `effort` | `low` for the default model | the name of a variant of that model |

If you set `model` without `effort`, the model uses its own default. If a look
fails, the sidebar shows the reason, for example an effort the model does not
have. The sidebar also shows the model and the effort in use.

## What it does

The sidecar looks at the session:

- after each user prompt
- after the first step with a tool in a turn, and every third one after that
- after a step that ends a minute or more after the last look
- when the turn ends

Each look sends the new messages and the current list to the model. The model
returns changes: `add`, `start`, `block`, `wait`, `complete` or `drop`.
The sidecar retries a failed look after 2 seconds and again after 10 seconds.
The model reviews every open task, so it can close one that an earlier look missed.

- **Every change needs a quote from the conversation.** The sidecar rejects
  a change if it cannot find the quote.
- **Only you and the main model can add or drop a task.** Text from a tool, such
  as a file or a web page, counts as proof of a result and nothing else.
- **One look runs at a time in each session.** Triggers that arrive meanwhile
  become one more look, so a slow model looks less often.
- **A failed look loses nothing.** Its messages are part of the next look. A long
  backlog goes to the model in batches, oldest first.
- **A finished list clears** when the user asks for new work.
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

### OpenCode sidebar

The sidebar shows all open tasks first, followed by the five most recent
completions, newest first. For saved tasks without a recorded completion
order, it uses reverse creation order.

Click the count of older completed tasks to show or hide them.
You can also press `Ctrl+P` and choose **Toggle older completed tasks**.
Neither action calls a model.

### Reminders

The sidecar stays silent by default. When a turn ends successfully, the sidecar
model decides whether the main model overlooked work it can do now. It sets
`nudge: true` for each such task in its review. The sidecar includes only
tasks still pending or in progress after the changes. A blocked or waiting
task does not prevent a reminder about independent work.

Only the final look can request a reminder. If a step already read the last
message, the model can review the open tasks again without changing the list.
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

The first model call after a finished compaction gets the list once, as its last
message.

## Files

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

- `core/` holds the loop: triggers, unread messages, one look at a time, and the
  reminder limit.
- `jobs/tasklist/` holds the prompt, the checks on each change, and the reminder
  text. Every function is pure.
- `adapters/opencode/` connects both to OpenCode, and draws the sidebar.

To build another sidecar, write a `Job`. To support another tool, write a
`Host`. `core/sidecar.js` defines both types.

Run the gate with `node tools/check.mjs`.

## Limits

- `opencode run --standalone` stops its server when the turn ends, so the last
  look and the reminder do not run there.
- A quote does not prove that the task name matches it. The names come from a
  model that also reads tool output, so a hostile file can still influence them.
  Each name is one short line, and the reminder says that names are no
  instructions.
- A local server that takes one request at a time makes the sidecar and the main
  model wait for each other. A look stops after three minutes.

## Licence

MIT
