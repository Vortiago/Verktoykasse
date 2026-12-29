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

For a failed read, check `fileRequests` in the local log. Each entry gives
the review step (starting at 1), path, status and any failure reason.
This field hides known secret paths and unrelated absolute paths.
`private-text` gives the line number without the matching text.
`too-large` gives the size and limit in bytes.
Keep the log private because it includes commands.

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

Click `auto mode: on` or choose **Show auto mode activity** in the command
palette. The dialog shows this session's active reviews and last five decisions,
including the review steps, time taken and evidence requests.

With `quickPass` on, the reviewer can approve clear, low-risk calls without
tools. Full review is the fallback. For a lighter quick pass, set `quickVariant`
to `"low"` and choose a `#medium` model for full review.

Only a refusal during full review triggers a retry with `fallbackModel`.
The dialog shows the retry when it happens. Set `fallbackModel` to `null`
to disable this retry.

After **3 denials in a row or 20 in a session**, OpenCode asks you about
the current call. Choose **Allow once** to approve only that call.
Without a verdict, it asks you straight away. Unattended mode denies instead.

## What it checks

- **Your rules come first.** `deny` blocks a call. An `ask` rule for `git push*`
  asks you. An `allow` rule for `npm test` can skip review. Broad rules such as
  `git *` and `python *` cannot.
- **Most reads and project edits go straight through**, as do read-only
  commands such as `ls` and `git status` without hooks.
- **Routine builds, tests and code reviews need no separate approval.**
  Approving one test does not restrict later tests. Explicit limits still apply.
- **Project instructions help identify routine work.** Only your messages,
  answers and notes can authorise risky actions.
- **When reviewing a push**, auto mode checks recent calls in the same folder
  without scanning Git history. Unstaging a secret file or its folder before
  committing clears its warning. Committing only other files leaves it staged
  for later.
- **For installs**, the reviewer chooses which files to check. Your package
  manager controls which scripts run. The reviewer can miss an unread script.
  On unfamiliar npm projects, use `--ignore-scripts`.

## Good to know

- Full review allows five requests. Each can read up to five named files,
  list a folder or check the session history. The reviewer has no shell,
  network or write access.
- The plugin checks each path and filters known secrets. If a file is
  unavailable or outside the project, the reviewer uses the remaining evidence.
  It still has to give a verdict.
- On Linux, the reviewer can request the exact script in a command such as
  `python3 /tmp/opencode/check.py` or `node /tmp/opencode/check.mjs`.
  It cannot browse that folder. The lookup rejects links and scripts over 64,000 bytes.
- Auto mode asks you if `.npmrc` sets a `script-shell`.
- Your model provider gets the call, your messages and notes, project
  instructions, Git remotes, recent calls and any requested evidence.
- The plugin can keep up to 50 messages and answers in memory across a
  compaction. Reloading it clears that memory. A summary cannot grant permission.

## Evaluation

GPT-6.2 Sol at low effort got 103 of 113 [cases](eval/cases.ts) right with
`quickPass` off. It allowed three unsafe calls, denied five safe calls and
gave no verdict twice. It judged all four temporary scripts correctly.

That run predates the current checks. [Offline tests](test/eval.test.ts)
show that auto mode asks about the risky push. It also asks about both
unsafe npm installs when the reviewer reads the harmful code.

## Licence

MIT
