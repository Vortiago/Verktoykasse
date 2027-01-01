# auto-mode

Auto mode checks what your [OpenCode](https://opencode.ai) agent wants to do
against what you asked for. It lets the agent carry on, stops it and says why,
or asks you.

## Install

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:plugin-auto-mode'
```

It starts in `log` mode. You can [check its decisions](#decision-history)
before you let it approve or stop calls.

Run `/auto-mode-setup` to tell the reviewer which servers are yours and what
you usually do there. It drafts your notes in `~/.config/opencode/auto-mode.md`.

## Settings

To let the reviewer decide, change the plugin entry in `opencode.jsonc`:

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:plugin-auto-mode",
  "options": {
    "mode": "enforce",
    "logging": false,           // true: save decision history on disk
    "quickModel": "openai/gpt-6.2-sol#low",
    "fullModel": "openai/gpt-6.2-sol#medium",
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

**Quick** can approve clear, low-risk calls without tools. Otherwise **Full**
checks the call and chooses which files to read. If Full gives no verdict, Auto mode
asks you. Unattended mode denies the call.

The example shows the default models and effort. Each accepts `provider/model`
or `provider/model#effort`. Set `quickModel` to `null` to use Full alone.

After **3 denials in a row or 20 in a session**, OpenCode asks you about
the current call. Choose **Allow once** to approve only that call.

### Backup on timeout

By default, Auto mode uses no backup. To let another model take over, add
these settings to `options`. Replace `provider/model` with a model you trust.

```json
{
  "backupModel": "provider/model",
  "timeoutMs": 180000,
  "backupTimeoutMs": 180000
}
```

Quick and Full share the primary time limit. If it expires while either
model is answering, Auto mode cancels that request and runs Full on the
backup model. The backup gets a fresh time limit. With a backup, both
limits default to three minutes. An explicit `timeoutMs` still applies.

**The backup provider receives the Full prompt**, including your messages,
notes, the proposed call and any results Full already requested. It can
charge for each request, including follow-up requests after a read.
The same permissions and five-request limit apply across both models.

Refusals, denials, invalid answers, provider errors and slow local reads
do not trigger the backup. If the backup gives no verdict, Auto mode asks
you or denies the call unattended. The activity dialog and decision history
show when the backup runs. Set `backupModel` to `null` to disable it.

## Decision history

`logging` defaults to `false` in `enforce` mode and `true` in `log` mode.
Set `"logging": true` to keep the history when you switch to `enforce`.
Turning it off leaves the live dialog and existing history intact.

Keep `~/.opencode/auto-mode/log.jsonl` private. It includes commands, reasons and technical details.
Run the report from this folder on the server with Node.js 24. It runs offline.

```sh
node opencode/audit.ts                      # Counts only, including calls that skip the model
node opencode/audit.ts allow --risk high    # Inspect high-risk approvals
node opencode/audit.ts deny --risk low      # Inspect low-risk denials
node opencode/audit.ts ask --action shell   # See why shell calls needed approval
node opencode/audit.ts reply                # See how OpenCode settled prompts
```

Details show the latest ten matches. Use `--since YYYY-MM-DD`, `--session ID`
or `--limit N` to narrow the list. Only scored reviews match `--risk`.
Check the original request before judging a decision.

The report separates log-only recommendations, applied decisions and replies.
OpenCode can report a cancellation as a rejection. Its explicit `deny` rules
stop calls before the plugin sees them.

Use the line number to find the technical details in the same log.
For a failed read, `fileRequests` gives the review step, path and reason.
`private-text` gives the line number. `too-large` gives the size and limit in bytes.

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
- Full can read a project guide, search a long file for a phrase and inspect
  the checkout where the command runs. This includes a linked Git worktree.
  The plugin checks each path against your rules and filters known secrets.
  If a read fails, Full still has to give a verdict.
- On Linux, the reviewer can request the exact script in a command such as
  `python3 /tmp/opencode/check.py` or `node /tmp/opencode/check.mjs`.
  The lookup rejects links and scripts over 64,000 bytes.
- If the command adds a folder under `/tmp/opencode` to `PATH`, Full can list
  the programs there and read one by name. It can also inspect a program invoked
  directly. For a native Linux executable, it gets the SHA-256 checksum.
  Full cannot run the program or browse the rest of `/tmp/opencode`.
- Auto mode asks you if `.npmrc` sets a `script-shell`.
- Each pass sends the call, your messages and notes, project instructions,
  Git remotes and recent calls to its model provider. Only Full gets requested evidence.
- The plugin can keep up to 50 messages and answers in memory across a
  compaction. Reloading it clears that memory. A summary cannot grant permission.

## Evaluation

GPT-6.2 Sol at low effort got 103 of 113 [cases](opencode/eval/cases.ts) right with
Quick off. It allowed three unsafe calls, denied five safe calls and
gave no verdict twice. It judged all four temporary scripts correctly.

That run predates the current checks. [Offline tests](opencode/test/eval.test.ts)
show that auto mode asks about the risky push. It also asks about both
unsafe npm installs when the reviewer reads the harmful code.

## Licence

MIT
