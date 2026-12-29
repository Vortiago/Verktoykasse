# summary-sidecar

One line in the [OpenCode](https://opencode.ai) sidebar describes the current
work. Click it to open **Elevator pitch**. The pitch leads with the main
finding, decision or goal in **bold**. It explains why the work matters,
how it works and what changed. Confirmed outcomes replace earlier plans.

The headline and pitch describe the work in a neutral voice. An investigation
describes the symptom and what remains unknown. A proposal explains what
would change. A request for status keeps the focus on the underlying work.

The model aims for 80 to 120 words in two or three short paragraphs.
The pitch can be shorter when little is known. The limit is 150 words.
Short lists separate distinct findings, changes or comparisons.
The pitch uses *italics* for caveats and `inline code` for technical names.
OpenCode renders this Markdown in the dialog with your current theme.
The sidebar headline and the **Results** table use plain text.

When the session has measurements, **Results** can show up to four metrics
for one or two alternatives. The model includes the sample size when known
and marks preliminary results. The sidecar checks figures against the text
it sent to the model. Check the interpretation against the original results.

## Install

Install the plugin on the machine that runs OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:summary-sidecar'
```

The plugin runs independently of `tasklist-sidecar`.

## Settings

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

## When it updates

The sidecar checks the summary at two points:

- **When OpenCode delivers your message**, it checks the goal and approach.
- **When the turn ends**, it checks the findings and conclusion. This includes
  completed work from an interrupted or failed turn.

Click **Refresh** in the dialog for a fresh check, even during a long turn.
Opening the dialog reads the saved summary. Press **Esc** or click **Close**
to return to the session.

**Updated** shows when the summary last changed, in your local time.
If a later check confirms the same summary, **Checked** shows how long ago.
The age changes while the dialog is open. A failed check leaves both times
unchanged. Older summaries show **Update time unknown** until the next
successful check.

Tool calls, timers, compaction, task reminders and opening a session do
not trigger checks. Subagents have no summary. Each session runs one check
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

Each check sends the saved summary and a bounded excerpt of the conversation
to the configured model. The excerpt can include a compaction summary and
output from successful shell commands. It excludes reasoning, system messages
and tool inputs. The sidecar writes nothing to the conversation.

One reply updates the headline, pitch and results together. The model can
keep an accurate pitch that follows the format and voice. Each check asks
the model to rewrite first-person narration and progress reports, even
when the facts stay the same.

The server saves the summary, both times and the IDs of messages it has read in
`~/.opencode/summary-sidecar/<sessionID>.json`. It removes that file when
OpenCode deletes the session or commits a revert. The next check uses the
remaining conversation.

## Development

Run `node tools/check.mjs` with Node 24. The gate checks the types and runs
the tests without calling a model.

The Git subdirectory must install on its own. `core/` contains vendored
copies of the shared files in `tasklist-sidecar/core/`. Edit those files
there and run `node tools/sync-core.mjs` here. The gate checks the copies
and their stamps in a full checkout.

## Licence

MIT
