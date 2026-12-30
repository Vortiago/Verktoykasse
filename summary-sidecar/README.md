# summary-sidecar

A small model describes the whole session in one line and a short pitch.

- **Claude Code** shows both in a pane beside the conversation.
- **[OpenCode](https://opencode.ai)** shows the line in the sidebar. Click it to open **Elevator pitch**.

The pitch leads with the main finding, decision or goal of the session in
**bold**. One bullet follows for each main piece of work, oldest first.
A last line that starts with "Now:" names the work that is still open.
Confirmed outcomes replace earlier plans.

The headline is the title of the session. It stays the same until you move the
session to another subject.

The headline and pitch describe the work in a neutral voice. An investigation
describes the symptom and what remains unknown. A proposal explains what
would change. A request for status keeps the focus on the underlying work.

The model aims for 80 to 120 words. The pitch can be shorter when little is
known. The sidecar rejects a pitch of more than 250 words.
The pitch uses *italics* for caveats and `inline code` for technical names.
OpenCode renders this Markdown in the dialog with your current theme.
The sidebar headline and the **Results** table use plain text.

When the session has measurements, **Results** can show up to four metrics
for one or two alternatives. The model includes the sample size when known
and marks preliminary results. The sidecar checks figures against the text
it sent to the model. It leaves out a row that it cannot confirm. Check the interpretation against the original results.

## Install

### Claude Code

```sh
claude plugin marketplace add Vortiago/Verktoykasse
claude plugin install summary-sidecar@verktoykasse
```

### OpenCode

Install the plugin on the machine that runs OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:summary-sidecar'
```

The plugin runs independently of `tasklist-sidecar`.

## Settings

### Claude Code

Open `/config` and set **Model** to `haiku`, `sonnet` or `opus`. The default is
`sonnet`. Haiku costs less, but its summary drifts to the newest work in a long
session. The sidecar runs on your Claude Code login at low effort.

### OpenCode

The default model is `koishi/current` at `low` effort. If you use another
provider, choose a model from `opencode models`. Set the options on the
plugin entry in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Vortiago/Verktoykasse#main::path:summary-sidecar",
      "options": { "model": "koishi/current", "effort": "low", "timeoutMinutes": 15 }
    }
  ]
}
```

`effort` names a variant of the selected model. If you set `model` without
`effort`, the provider chooses its default variant. The dialog shows the
model and effort.

`timeoutMinutes` sets the time limit for each automatic check and manual
refresh, including time in the model queue. The default is 15 minutes.
Use a whole number from 1 to 35,791. For example, `"options": { "timeoutMinutes": 30 }`
allows 30 minutes and keeps the default model and effort.

## Claude Code pane

The two sidecars share one pane, beside the conversation in the fullscreen
layout. It opens with the session in a terminal of 144 columns or more.
Each plugin also works alone.

- Click **Refresh** for a fresh check.
- `/summary` opens the pane at any width.
- The time limit is five minutes.
- The summary is saved with the session. It survives a resume, and `/clear` removes it.
- A run without a person, such as `claude -p`, has no sidecar.

## When it updates

The sidecar checks the summary when a turn ends, at most once every five
minutes. A turn is everything between a message and the end of the answer.
Turns that end sooner share the next check. An interrupted or failed turn
counts too.

- **While you are away**, background jobs can keep a session busy. Each check
  without a new message from you makes the wait longer, up to the time you have
  been away. Your next message ends that.
- **In Claude Code**, a check also waits until the card is on the screen.
- **A check that fails** counts too. The next one waits just as long.

Click **Refresh** for a check at once, even during a long turn. In OpenCode,
opening the dialog reads the saved summary. Press **Esc** or click **Close**
to return to the session.

Each check revises the previous summary with what happened since. The summary
covers the whole session, not only the last turn.

**Updated** shows when the summary last changed, in your local time.
If a later check confirms the same summary, **Checked** shows how long ago.
The age changes while the dialog is open. A failed check leaves both times
unchanged. Older summaries show **Update time unknown** until the next
successful check.

Your messages, tool calls, compaction, task reminders and opening a session
do not trigger checks. In Claude Code, opening a session with unread messages
does trigger one. Subagents have no summary. Each session runs one check
at a time and combines changes that arrive during a check.

## Slow or failed checks

The sidecar sends at most one request per check. An automatic retry
would send a slow request to the back of the queue.

If a check fails, the dialog keeps the last valid summary and both times.
It reports a timeout, a failed model request, an invalid summary or a
problem reading the conversation or saving the summary. Click **Refresh**
to try again, or wait for the next automatic check. A successful check
clears the warning.

## What the model sees

Each check sends the saved summary, your last request and a bounded excerpt
of the new conversation to the configured model. The excerpt can include a
compaction summary and output from successful shell commands. It excludes
reasoning, system messages and tool inputs. The sidecar writes nothing to the
conversation.

One reply updates the headline, pitch and results together. The model can
keep an accurate pitch that follows the format and voice. Each check asks
the model to rewrite first-person narration and progress reports, even
when the facts stay the same.

The server saves the summary, both times and the IDs of messages it has read in
`~/.opencode/summary-sidecar/<sessionID>.json`. It removes that file when
OpenCode deletes the session or commits a revert. The next check uses the
remaining conversation.

## Development

- `jobs/summary/` holds the prompt and the checks. It knows nothing about the tool.
- `jobs/summary/vendor/` holds [marked](https://github.com/markedjs/marked) 18.4.4,
  because a Claude Code plugin cannot import a package.
- `adapters/opencode/` and `adapters/claude-code/` connect it to each tool.

Run `node tools/check.mjs` with Node 24. The gate checks the types and runs
the tests without calling a model.

The Git subdirectory must install on its own. `sidecar-core/` contains
vendored copies of the files that the sidecars share. Edit them in
[`sidecar-core`](../sidecar-core/README.md) and run
`node sidecar-core/tools/vendor.mjs` from the repo root.

## Licence

MIT
