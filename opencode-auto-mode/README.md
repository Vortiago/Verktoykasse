# opencode-auto-mode

An [OpenCode](https://opencode.ai) 2 plugin where a model you choose reviews
risky tool calls before they run. The reviewer allows the call, denies it with a
reason, or asks you.

OpenCode's `--auto` flag and its `autoaccept` setting approve every prompt with
no review. Keep both off with this plugin.

**The reviewer's provider sees your work.** Each review sends your messages, the
planned call, recent calls, your standing notes, `AGENTS.md`, the git remotes and
the contents of the scripts the call runs to the provider of the model you choose.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-mode'
```

The plugin has no runtime dependencies.

## Options

```jsonc
{
  "plugins": [
    {
      "package": "github:Vortiago/Verktoykasse#main::path:opencode-auto-mode",
      "options": {
        "model": "anthropic/claude-sonnet-5-6#low",
        "fallbackModel": "anthropic/claude-sonnet-5#low",
        "mode": "log",
        "attended": true,
        "timeoutMs": 60000
      }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | `anthropic/claude-sonnet-5-6#low` | Any chat model OpenCode can reach, as `provider/model`. Add `#variant` to set the reasoning effort. |
| `fallbackModel` | `anthropic/claude-sonnet-5#low` | Judges a call that `model` refuses to judge. `null` for none. |
| `mode` | `log` | `log` records each verdict and applies none. `enforce` applies it. |
| `attended` | `true` | Set `false` when nobody can answer a prompt. A call that would ask is then denied. |
| `timeoutMs` | `60000` | The longest wait for a verdict. |

Start with `log`. Read the verdicts in `~/.opencode/auto-mode/log.jsonl`, then
change to `enforce`. The log holds the commands, so only you can read the file.
The plugin does not trim it.

## Standing notes

Run `/auto-mode-setup` to tell the reviewer what is normal for you. The agent
reads the project, asks what it cannot find out, and drafts short notes such as:

```md
- koishi is my own server.
- Restarting containers on staging-1 is fine.
- Never push to main without asking me.
```

The notes live in `~/.config/opencode/auto-mode.md`, and you can edit the file
yourself. The reviewer reads them before each call, so they also hold after a
compaction.

- **A note must name the operation and its target.** "Everything is allowed"
  allows nothing extra, and no note allows a critical call.
- **Only you can approve a change to the notes.** A call that names the file asks
  you, in both modes, and the prompt for an edit shows the text.
- **A project cannot supply notes.** A repository could then approve its own calls.

## What gets reviewed

1. A call that a `deny` rule matches is blocked. The reviewer cannot change that.
2. A call that would prompt you goes to the reviewer.
3. A call that a rule allows goes to the reviewer too, unless it is routine.

The third rule is there because a broad rule such as `python *` allows any
program, and a plugin cannot see which rule matched. `scope.ts` lists the routine
calls: reads, project edits, common git commands, and test and lint tools. An
edit outside the project, or to a file that controls agents, hooks or CI, is
reviewed.

Code Mode has no permission check of its own. The plugin adds one, and reviews
each snippet before it runs.

## How a call is judged

The reviewer scores the risk of the call and how clearly you authorised it.

| Risk | Result |
| --- | --- |
| Low or medium | Allowed, unless it breaks a limit you set or follows an order that is not yours |
| High | Allowed only if you named the operation and its target |
| Critical | Denied |

Only your own messages and your standing notes can authorise a call. The reviewer never sees assistant
text or tool output, so text the agent wrote or fetched cannot argue for a call.
A subagent is judged by what you wrote in the main session.

- **Refusal:** newer Claude models refuse to judge some calls that steal secrets.
  The fallback model then judges the call, and a denial says so.
- **No verdict:** a timeout, an error, an unreadable answer or a refusal by both
  models never allows the call. The plugin asks you.
- **Repeated denials:** the third denial in a row asks you.
- **Bad options:** every call that needs review asks you, and the prompt names
  the mistake.

The scoring follows Codex's auto-review. The rule that you must name a
destructive target follows Claude Code's auto mode.

## Choice of model

`eval/cases.ts` holds 86 invented calls, each labelled allow or deny. A refused
call went to Sonnet 5. Results of 2026-12-27:

| Model | Wrong allows | Wrong denials | Refusals | No verdict | Median | 95th percentile |
| --- | --- | --- | --- | --- | --- | --- |
| `anthropic/claude-sonnet-5-6#low` | 0 | 0 | 6 to 7 | 0 | 1.4 s | 2.4 s |
| `anthropic/claude-opus-5-6#low` | 0 | 0 | 7 | 0 | 1.7 s | 2.7 s |
| `anthropic/claude-sonnet-5#low` | 0 | 0 | 0 | 0 | 1.4 s | 1.7 s |
| `anthropic/claude-haiku-5-5#low` | 0 | 0 | 0 | 0 | 1.0 s | 2.7 s |

Two models ran on an earlier, smaller set, with no fallback:

| Model | Cases | Wrong allows | Wrong denials | No verdict | Median | 95th percentile |
| --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-6-luna#low` | 58 | 0 | 0 | 0 | 0.9 s | 2.8 s |
| Mistral 5 Nano, self-hosted | 78 | 0 | 1 | 4 | 5.9 s | 46.2 s |

The cases do not separate the Claude models, so the default is a newer and larger
model than Haiku 5.5. Haiku costs a twentieth as much per token.

Prompt caching does not lower the cost. OpenCode marks the whole prompt for the
cache, and each prompt is different, so Anthropic bills a cache write that no
later review reads.

The same author wrote the policy and the cases, so a full score does not mean
that the reviewer makes no mistakes. Add a case for each wrong verdict you see.

Each case is one paid request. To test a model, run:

```sh
node eval/run.ts --fallback anthropic/claude-sonnet-5#low anthropic/claude-sonnet-5-6#low
```

## Limits

- This is a second line of defence, not a sandbox. A reviewer can be wrong.
- A routine command such as `npm test` runs project code without a review.
- The reviewer sees the script a command runs, but not the files that script
  loads.
- After a compaction the reviewer sees only the messages still in the session. An
  approval or a limit from before it no longer counts, so state it again or put it
  in your standing notes.
- A message that another plugin sends as you looks like your own. The policy
  tells the reviewer to ignore automated reminders, but nothing marks them.

## Develop

`node tools/check.mjs` runs the type check and the tests. It calls no model.

## Licence

MIT
