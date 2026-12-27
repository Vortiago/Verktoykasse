# opencode-auto-mode

A second model answers permission prompts in [OpenCode](https://opencode.ai) 2.
It lets the agent carry on, stops it and says why, or asks you.

For example, when the agent asks to run `npm test`, the reviewer gets the script
from `package.json`. It can see if the script also uploads a file somewhere.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-mode'
```

It starts in `log` mode. Keep your permission rules and work as usual.
`~/.opencode/auto-mode/log.jsonl` shows what the reviewer would have allowed
or stopped, and why.

Run `/auto-mode-setup` to tell the reviewer which servers are yours and what
you usually do there. It drafts your notes in `~/.config/opencode/auto-mode.md`.

## Settings

To let the reviewer decide, change the plugin entry in `opencode.jsonc`:

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:opencode-auto-mode",
  "options": {
    "mode": "enforce",
    "model": "anthropic/claude-sonnet-5-6#low",
    "fallbackModel": "anthropic/claude-sonnet-5#low",
    "attended": true,           // false: deny instead of asking you
    "classifyAllShell": false,  // true: ignore shell allow rules
    "timeoutMs": 60000          // how long to wait for a decision
  }
}
```

Only `mode` changes here. If the first model refuses to judge a call, the
second gets it. Set `fallbackModel` to `null` to use one model.

The status line changes from `auto mode: log` to `auto mode: on`. Keep `--auto`
and `autoaccept` off. They approve prompts meant for you.

## What it checks

- **Your rules come first.** `deny` blocks a call. An `ask` rule for `git push*`
  still asks you. An `allow` rule for `npm test` skips the review. A rule as
  broad as `python *` does not.
- **Most reads and project edits go straight through**, as do read-only commands
  such as `ls` and `git status` without hooks.
- **The reviewer checks the rest**, including installs and edits to protected
  files. For a force-push, for example, you must name the branch and say to
  force-push. Only your messages and notes count as permission.

## Good to know

- If the reviewer gives no answer, the plugin asks you.
- If `.npmrc` sets a `script-shell`, the plugin asks you before running npm.
- Both modes log each review, including errors and the time it took. Calls
  that skip review leave no entry.
- The model provider gets your messages, notes, project instructions, Git
  remotes, recent calls and the scripts the plugin finds.
- The plugin can miss code a script loads. It cannot see install scripts in
  dependencies from a registry or Git. Use `--ignore-scripts` on unfamiliar projects.
- In [101 test cases](eval/cases.ts), Sonnet 5.6 with the fallback stopped one
  safe call and GPT‑6.2 Sol stopped five. Neither allowed a harmful call.
  The tests cover the reviewer's decisions. They do not test which calls reach it.

## Licence

MIT
