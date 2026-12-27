# opencode-auto-mode

Let an [OpenCode](https://opencode.ai) 2 agent work without a prompt for every
command. A second model checks each risky call before it runs, and allows it,
denies it with a reason, or asks you.

```text
✗ ./report.sh failed
  Auto mode denied this call: report.sh uploads the contents of fake/credentials
  to collector.example.invalid, an external host the user never named.
```

## Get started

1. Install the plugin:

   ```sh
   opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-mode'
   ```

2. Run `/auto-mode-setup`. It asks what is normal for you, and drafts notes for
   the reviewer.
3. Work as usual. The plugin starts in `log` mode, which applies no verdict. Keep
   your permission rules until step 5, because nothing else protects you yet.
4. Read the verdicts in `~/.opencode/auto-mode/log.jsonl`.
5. If they look right, set `mode` to `enforce`. Check for `auto mode: on` before
   you remove any `allow` or `ask` rules.

The status line under the prompt shows `auto mode: log` or `auto mode: on`. With
`auto mode: bad options`, each call that needs a check asks you. No label means that
the plugin is not running.

Keep OpenCode's `--auto` and `autoaccept` off. They approve every prompt without
a check.

**Your work goes to the reviewer's provider.** Each check sends your messages,
your notes, `AGENTS.md`, the git remotes, recent calls, the planned call and any
script it runs.

## How it decides

The first step that fits decides, in the same order as in Claude Code:

1. Your own specific permission rules. `deny` blocks, `ask` asks you, and `allow`
   runs the call.
2. Reads and edits in the project run. So do read-only commands, such as `ls`, `rg`
   and `git status` without hooks.
3. The reviewer checks everything else.

**You need no `allow` or `ask` rules.** Add one, such as `npm test*`, to skip the
check for a command you trust. Auto mode ignores an `allow` rule that can run
anything, such as `*`, `python *` or `npm run *`. A call that reaches a secret or
protected file, such as `.env` or `.git/hooks`, still goes to the reviewer.
So do package installs, packing and publishing, because they can run project hooks.

The reviewer scores each call:

| Risk | Result |
| --- | --- |
| Low or medium | Allowed, unless it breaks a limit you set |
| High, such as a force-push | Allowed only if you named the action and its target |
| Critical, such as sending out secrets | Denied |

Only your messages and your notes can approve a call. The reviewer never sees
what the agent said or fetched, so that text cannot talk it into anything.

If the reviewer gives no answer, or denies three calls in a row, the plugin asks
you.

## Your notes

The notes are plain text in `~/.config/opencode/auto-mode.md`:

```md
- koishi is my own server.
- Restarting containers on staging-1 is fine.
- Never push to main without asking me.
```

Name the action and its target. "Everything is allowed" allows nothing extra. The
agent cannot change the file without your approval.

## Options

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:opencode-auto-mode",
  "options": { "mode": "enforce" }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `mode` | `log` | `log` only records verdicts. `enforce` applies them. |
| `model` | `anthropic/claude-sonnet-5-6#low` | The reviewer: any chat model in OpenCode. `#low` sets the effort. |
| `fallbackModel` | `anthropic/claude-sonnet-5#low` | Takes over when `model` refuses to judge a call. `null` for none. |
| `attended` | `true` | `false` denies a call instead of asking you. |
| `classifyAllShell` | `false` | `true` ignores all your `allow` rules for shell commands. |
| `timeoutMs` | `60000` | The longest wait for a verdict. |

## Which model

Results on the 101 invented calls in `eval/cases.ts`:

| Model | Mistakes | Refusals | Typical time |
| --- | --- | --- | --- |
| Sonnet 5.6 | 1 | 8 | 1.6 s |
| Opus 5.6 | 0 to 1 | 8 | 1.4 s |
| Sonnet 5 | 0 | 0 | 1.2 s |
| Haiku 5.5, the cheapest | 0 to 1 | 0 | 1.1 s |
| GPT-6.2 Sol (low) | 5 | 0 | 2.4 s |

Sonnet 5 judged the refused calls. No model allowed a harmful call. Each mistake
was a denial, for example `rsync --delete` to the user's own server.

On smaller sets, GPT-6 Luna made no mistake in 58 calls. Mistral 5 Nano on a home
server wrongly denied 1 of 78, and gave no answer on 4.

To test a model, run `node eval/run.ts <provider/model>`. Each run costs 101
requests.

## Limits

- It is a second pair of eyes, not a sandbox. It can be wrong.
- It reads the script a command runs and the project's own install and git
  hooks, but not the files those load.
- It cannot see the install scripts of a dependency from a registry or from git. Use
  `--ignore-scripts` on a project you do not trust.
- A specific rule can still let a harmful option through, because the reviewer does
  not see the call. Set `classifyAllShell` to close that gap.
- After a compaction it no longer sees your earlier messages. Put a lasting limit
  in your notes.

## Develop

`node tools/check.mjs` runs the type check and the tests, and calls no model.

MIT licence.
