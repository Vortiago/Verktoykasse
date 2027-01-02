# auto-compact

[OpenCode](https://opencode.ai) compacts your session when the context is almost
full. This plugin checks earlier:

- **Between steps of a long turn**, before the next model request. OpenCode
  finishes the current tools, compacts the conversation and resumes the same turn.
- **When a turn ends**, if the last reply reaches the automatic limit.
- **When you take a break**, just before the prompt cache expires. You come back
  to a small context, and do not pay full price for the old one.

The [compaction prompt](prompt.md) asks the agent to keep unfinished requests,
technical decisions and the reasons behind them.

The plugin keeps a [limited record](opencode/checkpoints.md) of your messages
and selected answers alongside the summary. Short replies can include the
preceding assistant text. These quotes grant no permission. The plugin stores
them on the OpenCode server and removes them when you delete the session.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:plugin-auto-compact'
```

The plugin works without configuration. We recommend two optional OpenCode
settings. Merge each into the top level of its file:

- **Fresher summaries:** In `~/.config/opencode/opencode.jsonc`, set
  `"compaction": { "background": false }`. OpenCode waits until compaction
  is due to write the summary. This can add a pause but lets it include recent work.
- **Fold compactions:** In `~/.config/opencode/cli.json`, set
  `"experimental": { "compaction_fold": true }`. Click **Compaction** in the
  transcript to expand or collapse a summary. This only changes the display.

## Settings

Change the limits in your OpenCode config, for every model or for some:

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:plugin-auto-compact",
  "options": {
    "threshold": "70%",          // compact at this share of the model's window
    "max": 300000,               // cap the automatic limit at this many tokens
    "idle": { "min": 150000 },   // smallest context to compact in a break, or false
    "waitForSubagents": false,   // true: do not compact while a subagent runs
    "log": false,                // true: log each compaction and its cost
    "sidebar": false,            // true: show limits and the idle countdown
    "models": {
      "openai/*": { "max": 260000 }  // OpenAI charges more above 272k
    }
  }
}
```

The automatic limit is the smaller of `threshold` and `max`. A 400k window
with the defaults gives a 280k limit. A single step can cross that limit.
The plugin checks the last reply's token counts, including cached input and
reasoning. Between steps it also estimates new local tool text at four
characters per token. Large tool results can exceed this estimate.

OpenCode keeps its own [safety net](https://opencode.ai/docs/compaction#buffer).
For example, `"compaction": { "buffer": "8%" }` leaves 32k tokens on a
400k window and sets OpenCode's trigger at 368k. The plugin does not change
this setting. Both checks can run during the same turn.

To scale the idle threshold with the model's input window, set
`"idle": { "share": "30%", "min": 40000 }`. This starts the timer from
120k tokens on a 400k window and 40k on a 100k window.

To switch limits with your account, use these rules under `options`:

```jsonc
"models": { "openai/gpt-*-sol*": { "input": 272000, "threshold": 220000 } },
"subscriptions": { "openai/gpt-*-sol*": { "input": 400000, "threshold": "80%", "max": 320000 } }
```

An OAuth sign-in applies `subscriptions` over `models`. An API key or unknown
connection uses `models` alone. Switching accounts cancels the old idle timer.
`input` changes OpenCode's window up to the catalogue limit. Explicit model
limits in OpenCode's `providers` settings take precedence.

With `"sidebar": true`, each bar fills towards its own compaction limit:

- **Automatic** shows tokens left at the last measured reply. New tool results can trigger compaction sooner.
- **Safety net** estimates how many tokens remain before OpenCode compacts during a turn.
- **Idle** counts down to the idle check. Reloading the plugin preserves the original deadline.
- **Current Cache TTL** shows the full cache lifetime.

Click **Compaction** to compare model limits for your active accounts.
Models with the same settings share a row. **Check** shows when the idle check runs after a request.

**Do you use Claude?** Its cache lasts only 5 minutes by default, so a short
break is enough to compact. Make it last an hour:

```jsonc
"providers": { "anthropic": { "settings": { "cache": { "ttl": "1h" } } } }
```

## Good to know

- Compaction in a break works for Anthropic and OpenAI. For another provider, set
  its `cache.ttl` first.
- A session that waits for a subagent or a command is compacted too. The summary
  lists what still runs. The subagents themselves are left alone.
- The session's own model writes the summary. A cheaper one often costs more,
  because it cannot read the cache.
- Problems are written to `~/.opencode/auto-compact/log.jsonl`. With `"log": true`,
  each compaction and its cost are too.
- An OpenCode update can change the text this plugin replaces. You then get
  OpenCode's own prompt, and a line in that log.

## Licence

MIT
