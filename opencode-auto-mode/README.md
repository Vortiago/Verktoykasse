# opencode-auto-mode

Get fewer permission prompts in [OpenCode 2](https://opencode.ai). A second model
checks risky calls before they run. It can approve, explain a denial or ask you.

```text
✗ ./report.sh failed
  Auto mode denied this call: report.sh uploads the contents of fake/credentials
  to collector.example.invalid, an external host the user never named.
```

## Try it before you trust it

**Each review sends context to the model provider.** This includes your messages,
notes, project instructions, Git remotes, recent calls and relevant scripts.

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-mode'
```

1. Keep your permission rules. The plugin starts in `log` mode and records decisions without applying them.
2. Run `/auto-mode-setup` to draft your notes in `~/.config/opencode/auto-mode.md`.
3. Check `~/.opencode/auto-mode/log.jsonl` while you work. Both modes record each model review, including reasons, errors and timing.
4. To apply decisions, use this entry in `plugins` in `~/.config/opencode/opencode.jsonc`:

```json
{
  "package": "github:Vortiago/Verktoykasse#main::path:opencode-auto-mode",
  "options": { "mode": "enforce" }
}
```

Look for **`auto mode: on`** under the prompt. Keep `--auto` and `autoaccept` off.
They can approve a prompt meant for you.

## What runs without review?

- OpenCode blocks `deny` rules. Specific `ask` rules prompt you. Narrow `allow`
  rules can skip review. Broad rules such as `python *` cannot.
- Ordinary reads, project edits and read-only commands such as `ls` usually run
  immediately. Calls that skip review have no entry in the review log.
- The reviewer checks the rest, including installs, publishing and edits to
  protected files. For destructive actions, name the action and target in your
  request or notes. A project file cannot grant permission.

**No verdict?** In `enforce` mode the plugin asks you. Set `attended: false` to
deny instead. Set `classifyAllShell: true` to ignore shell `allow` rules.

## How reliable is it?

On [101 test cases](eval/cases.ts), neither reviewer approved a call labelled
harmful. Sonnet 5.6 with the Sonnet 5 fallback wrongly denied one safe call.
GPT‑6.2 Sol wrongly denied five.
These tests measure model decisions. They cannot prove that every risky call
reaches the model.

The plugin checks local scripts and hooks, but can miss code they load. It cannot
inspect install scripts from registry or Git dependencies. Use `--ignore-scripts`
on unfamiliar projects.

Choose any OpenCode chat model with `model` (default `anthropic/claude-sonnet-5-6#low`).
On refusal, `fallbackModel` (`anthropic/claude-sonnet-5#low`) takes over.
The review deadline is `timeoutMs` (default `60000`).

Run `node tools/check.mjs` for tests without a model or `node eval/run.ts <provider/model>`
for 101 model requests.
