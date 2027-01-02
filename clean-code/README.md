# Clean-code review for OpenCode

The plugin reviews code after any primary agent finishes your request. A clean
review adds no message. If it finds a problem, it sends the agent one note
with the file, line, rule and suggested fix. **The note can start another turn.**
The agent checks the finding against your request before making a correction.

## Install

The server needs Git and `python3` on its `PATH`. The plugin uses the
experimental idle and generation APIs in OpenCode 2.6.7.

If the agent does not already load the [rules](clean-code-rules.md), run this
from the repository root:

```sh
./install.sh --target opencode clean-code simplified-technical-english
```

To enable background review, install the plugin on the OpenCode server:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:clean-code'
```

For a local checkout, use the absolute path to its `clean-code` directory as
the package. Keep the directory in place while OpenCode uses it.
Remove the plugin entry to stop background review. The rules stay installed.

## Review status

Click the review status in the terminal or choose **Show clean-code review**
from the command palette. Opening the dialog makes no model call.

The footer uses your theme. These colours apply to the default dark theme.
New pending edits turn a green result amber again.

| Status | Colour | Meaning |
| --- | --- | --- |
| `review: on` | Muted | The plugin is ready. No review result is available for this request. |
| `review: pending` | Amber | The reviewer waits for the agent and its background tasks to finish. |
| `review: skipped` | Muted | The comparison found no eligible additions. Neither check ran. |
| `review: 34s` | White | The review has run for 34 seconds, including time in the model queue. |
| `review: B1 · 34s` | White | The first backup is active. The clock includes time on the primary. `B2` indicates the second backup. |
| `review: ✓` | Green | The model and local check finished with no findings in the reviewed lines. |
| `review: local` | Muted | Only the local comment check ran. It found nothing. |
| `review: 2 findings` | Green | The plugin queued two findings for the agent to verify. |
| `review: cancelled` | Muted | The request stopped or the session or files changed during the review. |
| `review: ⚠` | Red | A check failed, timed out or was incomplete. The warning stays red even if the plugin queued a finding. |

The first successful `edit`, `write` or `patch` in a tracked Git worktree
sets `pending`. The plugin checks eligibility and detects shell changes
when the agent finishes. The timer and file list appear only when a review starts.

To leave room for Auto Mode, the status bar shows `review…` at 86 to 93
columns and `R…` below 86 columns. Both open the same pending review.

### Review dialog

The header shows the current agent, review step and elapsed time.
It stays visible while you scroll with the arrow keys or mouse.
Use `Home` or `End` for a long review. Press `Esc` to close.

- **Pending:** see whether the reviewer is waiting for the agent or background
  tasks. The review clock starts after the file comparison.
- **In progress:** distinguish a model wait from a lookup, a final file check
  or delivery. **This call** measures the current wait, not generation progress.
- **Result:** see eligible files, added lines, model calls and lookups.
  The file list shows additions per file. An incomplete review can cover
  fewer lines than this list shows.
- **Findings:** inspect the file, line, rule, reason and suggested fix.
  A queued note does not mean the agent has applied a fix.
- **Idle:** check the review thresholds and, with history enabled, the last result.

**Primary** and **Backup** show the configured models, timeouts and schedule.
**Running** identifies the current request. **Used** identifies the model
that answered. **Last request** identifies a failed or cancelled call.
**Attempts** shows timeouts, rejected routes, elapsed time and token counts
when available. OpenCode 2.6.7 returns text without token counts.

Open a warning to distinguish an incomplete review, an invalid reply, a timeout
and a note that the plugin could not deliver.

The plugin keeps the latest details in memory for up to 64 sessions per
location. A new request clears those details. A plugin reload clears them
for all sessions.

## Review history

History is off by default. Set `"history": true` in the plugin options to
see **Review history (UTC)** in the review dialog. The newest result appears
first. OpenCode stores the last 20 results per top-level session at that location.
They survive new requests and plugin reloads.

The summary counts completed model reviews, local checks, skips, cancellations
and incomplete reviews separately. A timeout counts as a model call, not a
completed review. The reviewer does not count requests blocked before dispatch.

Each row shows the finish time, duration, outcome, last model used and call
count. When available, it includes file, line and lookup counts. A cancellation
can show why the reviewer stopped, for example a new request or changed files.
Other rows show how many findings the reviewer queued. Pending edits alone add no row.

The history omits filenames, source, prompts, replies, error details and finding
text. Turning history off hides saved rows and stops further reads and writes.
With history enabled, the plugin removes the rows when it receives a session
deletion event. Recording starts when you enable it.

## Choose a reviewer

By default, the reviewer uses the model and variant that the primary agent used. To
choose a separate reviewer, edit the entry in `plugins` in `opencode.jsonc`:

```jsonc
{
  "package": "github:Vortiago/Verktoykasse#main::path:clean-code",
  "options": {
    "model": "provider/model#low",
    "timeoutMs": 240000,
    "history": false
  }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | `"session"` | `provider/model` uses that model's default variant. `provider/model#variant` selects a variant, for example `provider/model#low`. |
| `timeoutMs` | `240000` | Primary budget for calls and lookups together, including time in a provider queue. |
| `profile` | none | Name of a [shared model profile](../sidecar-core/README.md#model-profiles). |
| `backups` | `[]` | Up to two ordered backups, each with its own model, timeout and optional schedule. |
| `schedule` | none | Time windows that replace the primary model. |
| `allowedProviders` | no extra restriction | Exact provider IDs. Use only your local providers for local-only review. |
| `history` | `false` | Set to `true` to keep review summaries in OpenCode plugin storage. |

The reviewer rejects unknown options at setup. This prevents a misspelt
provider restriction from silently allowing a request.

**Choose a provider you trust with the project's source.** A fixed model
receives code even when the primary agent uses a different provider. The reviewer receives
the bundled rules, numbered additions, nearby lines and any permitted lookup
results. It receives no conversation history.

### Use a backup on timeout

Use the [shared example](../sidecar-core/README.md#model-profiles) for a
60-minute primary and a five-minute backup that changes by time of day.
Reference it in the plugin options:

```json
{ "profile": "review", "history": true }
```

Direct options take precedence. Remove `model` and `timeoutMs` to inherit both.
You can also put the example's `model`, `timeoutMs` and `backups` directly
in the plugin options without a profile file.

**A backup receives the same numbered additions and any permitted lookup results
already in the pending request.** Each timeout cancels the previous request.
The next tier gets its own time budget but no extra lookups or review rounds.
OpenCode does not report generation progress. A timeout measures elapsed time,
not inactivity. A slow lookup, provider error, invalid reply or cancellation
cannot trigger a backup.

## What triggers a review

- A top-level session must finish a user request successfully and become idle.
  The plugin waits for background work. Build, Plan and custom primary agents
  use the same checks with their own permissions. Discussion and plan documents
  alone need no model review. Subagents, task reminders and the review's own
  follow-up cannot start a review.
- The plugin records a baseline before the first edit, write, patch or shell
  command in each of the first four Git worktrees. The session can start
  above those worktrees.
- A turn can commit its changes. The comparison keeps earlier staged and
  unstaged edits out of the additions. For shell tools, the plugin recognises
  the working directory and a literal `cd` at the start of the command.
  A script that writes to another worktree can escape review.
- A shell command can affect any file in its worktree. If two tracked turns
  overlap there, the plugin skips that worktree when either runs a shell
  command or both name the same file. Edits outside OpenCode can still appear
  in the comparison.
- A local check measures prose comments over four lines. At ten added lines
  across the reviewed files, the plugin also asks the model. It accepts a
  model finding only with an exact quote from a numbered addition.
- A newer request, an interruption or a changed worktree can cancel the review.
  The plugin checks the session and worktree again before it queues a note.
  The note grants no permissions.

## Limits

The reviewer can request a line range or search for a literal identifier.
It has no shell, network or write tools. The plugin checks OpenCode permissions
and skips reads that need approval. When a patch moves a file, every path
in the move must permit the read. Other permission plugins still apply.
For example, Auto Mode can ask its own model to check a caller search.

- At most three review rounds, three lookups and five findings per review.
  Each configured backup permits one extra call after a model timeout.
  Model calls can incur charges. The agent can also use tokens to check a note.
  If the reviewer shares a queue with the agent, each can delay the other.
- Up to 100,000 characters of numbered source. Each lookup returns at most
  8,000 characters. A range covers up to 80 lines. A search checks up to
  300 files per worktree and returns at most 12 matches.
- Only recognised code files in the session directory are eligible. The plugin
  skips ignored untracked files, generated files, hidden paths, links and
  files over 512,000 bytes. Each batch covers at most 300 files or
  4,000,000 bytes. Comparison covers up to 20,000 lines per file and 60,000
  lines per batch. A size limit or overlapping work can leave the review incomplete.
- The plugin filters common secret names and values. It can miss secrets.
  Set a `read` permission of `deny` for sensitive paths.
- If a model fails, times out or returns an invalid answer, measured comments
  can still reach the agent. If a baseline fails or takes over five seconds,
  the agent continues without review.

## Test

Run `node tools/check.mjs` from `clean-code` with Node 24, npm, Git and
Python 3. The gate checks the TypeScript, Python adapter and plugin.

Run `npm run smoke` with `opencode` on `PATH` to test the installed server.
The test uses a temporary home and a local provider with scripted replies.
With `tmux` on `PATH`, it also clicks the status bar in an isolated terminal
and checks that the dialog updates when the review finishes.
