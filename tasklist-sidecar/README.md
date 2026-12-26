# tasklist-sidecar

A small model that follows a coding session, keeps its task list, and reminds
the main model of what is open. The main model has no task tools and spends no
tokens on the list.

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
returns changes: `add`, `start`, `complete` or `drop`. The sidecar tries a
failed look again after 2 seconds, and again after 10. In each look the model
also decides again for every open task, so it can close one that an earlier look
missed.

- **Every change needs a quote from the conversation.** A change without one is
  rejected, so an invented task does not reach the list.
- **Only you and the main model can add or drop a task.** Text from a tool, such
  as a file or a web page, counts as proof of a result and nothing else.
- **One look runs at a time in each session.** Triggers that arrive meanwhile
  become one more look, so a slow model looks less often.
- **A failed look loses nothing.** Its messages are part of the next look. A long
  backlog goes to the model in batches, oldest first.
- **A finished list clears** when the user asks for new work.
- **Subagents get no list.** Their work is part of the parent's task.

### Reminders

When a turn ends with open tasks, the main model gets one message that names
them. It goes on with what it can, and says for each other task that it is done,
no longer needed, or what it waits for. The sidecar reads that answer in its next
look.

There is no reminder:

- after two reminders without progress
- after an answer in words alone, until something changes
- when the open work waits for the user, or for background work such as a
  subagent or a CI job
- in the `plan` agent
- after an interrupt or a failure
- when a new turn has already started

### After a compaction

The first model call after a finished compaction gets the list once, as its last
message.

## Files

Each session has these files in `~/.opencode/tasklist-sidecar/`:

- `<sessionID>.json` holds the list and the ids of the messages already read.
- `<sessionID>.log.jsonl` holds one line per decision: the changes applied, the
  changes rejected and why, the reminders, the model, and the time it took. The
  lines quote the conversation.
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
