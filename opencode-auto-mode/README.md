# opencode-auto-mode

A second model checks what your [OpenCode](https://opencode.ai) agent wants to
do against what you asked for. It lets the agent carry on, stops it and says
why, or asks you.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-auto-mode'
```

It starts in `log` mode. `~/.opencode/auto-mode/log.jsonl` shows what the
reviewer would allow or stop, why, which model decided and how long it took.
Calls that skip review leave no entry.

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
    "quickPass": false,         // start with a yes or no check
    "attended": true,           // false: deny instead of asking you
    "classifyAllShell": false,  // true: ignore shell allow rules
    "timeoutMs": 60000          // how long to wait for a decision
  }
}
```

The status line changes from `auto mode: log` to `auto mode: on`. Keep `--auto`
and `autoaccept` off. They approve prompts meant for you.

With `quickPass` on, the reviewer first checks for a reason to block the call.
Only a clear `no` lets it through. The same model reviews flagged calls in
full, with the same policy and evidence. If it refuses the full review,
`fallbackModel` gets the call. Set `fallbackModel` to `null` to turn that off.

After **3 denials in a row or 20 in a session**, OpenCode asks you about
the current call. Choose **Allow once** to approve only that call.
Without a verdict, it asks you straight away. Unattended mode denies instead.

## What it checks

- **Your rules come first.** `deny` blocks a call. An `ask` rule for `git push*`
  asks you. An `allow` rule for `npm test` can skip review. Broad rules such as
  `git *` and `python *` cannot.
- **Most reads and project edits go straight through**, as do read-only
  commands such as `ls` and `git status` without hooks.
- **Routine builds and tests need no separate approval.** The reviewer can
  check project files, earlier answers, shell results and recent tool inputs
  when a fact could change its decision.
- **Only your messages, answers and notes count as permission.** Later limits
  apply. An automatic task reminder cannot approve a call.

## Good to know

- The reviewer gets up to three lookups. It has no shell, network or write
  access. The plugin checks read permissions and filters known secrets.
- On Linux, the reviewer can request the exact script in a command such as
  `python3 /tmp/opencode/check.py` or `node /tmp/opencode/check.mjs`.
  It cannot browse that folder. The lookup rejects links and scripts over 20,000 bytes.
- If `.npmrc` sets a `script-shell`, the plugin asks you before running npm.
- Your model provider gets the call, your messages and notes, project
  instructions, Git remotes, recent calls and any requested evidence.
- The plugin can keep up to 50 messages and answers in memory across a
  compaction. Reloading it clears that memory. A summary cannot grant permission.
- The reviewer can miss code a script loads, including install scripts in
  dependencies from a registry or Git. Use `--ignore-scripts` on unfamiliar projects.

An earlier policy ran on 101 [test cases](eval/cases.ts). Neither setup
allowed a harmful call or refused to judge one. The Luna experiment used
two models. The current `quickPass` has not been benchmarked.

| Reviewer, low effort | Wrong denials | No verdict | Median | 95th percentile |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.2 Sol | 6 | 5 | 2.4 s | 6.6 s |
| GPT-6 Luna first, then Sol | 7 | 4 | 4.2 s | 12.1 s |

## Licence

MIT
