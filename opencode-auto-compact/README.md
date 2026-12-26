# opencode-auto-compact

An [OpenCode](https://opencode.ai) 2 plugin that compacts a session at a good
moment, and with a better compaction prompt.

OpenCode compacts when the context is almost full, which is often in the middle
of a turn. This plugin compacts at two other moments:

- **When a turn ends** and the context is large. The agent has finished its
  answer, so nothing is cut off.
- **When a session is idle** and its prompt cache is about to expire. The
  compaction still reads the cache, and your next message starts from a small
  context.

OpenCode's own compaction stays on for a turn that fills the context by itself.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-compact'
```

## Options

Every option has a default. This example shows the defaults, and a lower
maximum for OpenAI, which doubles the input price of a request above 272k tokens:

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:opencode-auto-compact",
  "options": {
    "threshold": "70%",
    "max": 300000,
    "idle": { "min": 150000 },
    "models": {
      "openai/*": { "max": 260000 }
    }
  }
}
```

| Option | Meaning |
| --- | --- |
| `threshold` | The context size that starts a compaction when a turn ends. A share of the model's window, or a token count. |
| `max` | The upper limit for `threshold`, in tokens. |
| `idle.min` | The smallest context that an idle compaction is worth. `"idle": false` turns idle compaction off. |
| `models` | The same options for one model (`provider/model`) or a group (`provider/*`). The longest match wins. |

## Idle compaction

The plugin waits for 90% of the cache lifetime, counted from the last request.
The lifetime is the `cache.ttl` setting of the provider or model. Without that
setting it is 5 minutes for Anthropic and 30 minutes for OpenAI. Another provider
gets no idle compaction until you set `cache.ttl` for it.

With 5 minutes, a short break is enough to compact the session. Set a longer
lifetime for Claude to prevent that:

```jsonc
"providers": { "anthropic": { "settings": { "cache": { "ttl": "1h" } } } }
```

## What it leaves alone

- A subagent, and an archived session.
- A turn that failed or that you interrupted.
- A session that waits for a subagent.

A command that runs in the background does not hold a compaction back, because a
development server would then hold it back for good.

## Compaction prompt

[`prompt.md`](prompt.md) replaces OpenCode's compaction prompt for every
compaction, also the ones you start with `/compact`. It keeps your requests and
corrections word for word, and it records where the work stopped.

OpenCode has no setting for the prompt, so the plugin replaces the text in the
request. When an OpenCode update changes the wording, the plugin does not find
the text. It then writes a warning to the server log, and OpenCode's own prompt is
used.

## Compaction model

A compaction uses the model of the session. OpenCode's `agents.compaction.model`
setting selects another one. A cheaper model often costs more here, because it
cannot read the prompt cache of the session and pays full price for the whole
conversation.

## Log

The plugin writes one line for each compaction to
`~/.opencode/auto-compact/log.jsonl`: what started it, the size before, the cost
and the tokens. A second line holds the size at the first response after it.

## Licence

MIT
