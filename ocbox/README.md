# ocfleet

Delegate a task from the OpenCode terminal to a full OpenCode session in rootless Podman.
The launcher copies the current commit and its files into a private Git repository at `/workspace` on a new branch.
Your checkout, uncommitted changes and earlier commits stay on the host.

## Attach a project

Use Linux with OpenCode 2.6.7, rootless Podman, `pasta` with `--splice-only`, cgroup v2, Bash, Git, `flock`, jq, curl, tar and GNU coreutils.
Keep the full Verktoykasse checkout. Sign in to OpenCode and configure Git on the host.

Add the absolute path of `ocbox` to `plugins` in `~/.config/opencode/opencode.jsonc`.
One entry supplies the **Coordinator** agent, [skill](skills/ocfleet/SKILL.md), tools and sidebar.

```json
{ "plugins": ["/path/to/Verktoykasse/ocbox"] }
```

Review the project's `.opencode/Containerfile` or adapt [this example](../.opencode/Containerfile).
Save a trusted profile as `~/.config/ocbox/projects/Demo.json`:

```json
{
  "directory": "/path/to/Demo",
  "repository": "owner/Demo",
  "reviewModel": "provider/reviewer#low"
}
```

Remove any legacy worker `model` from profiles; it is ignored. Keep `reviewModel` if you use reviewed web requests.
Choose an exact `provider/model#effort` per launch. Coordinator uses `list_threads` with `modelQuery` (display name or ID); Build uses native `tools.opencode.models`.
The selected model must be available to relay locations, enabled and tool-capable, with a named native variant.
Relays support uncompressed streaming HTTP: `@opencode/ai/providers/openai-compatible` (Chat Completions) and `@opencode/ai/providers/openai/responses` (including the OpenAI adapter's Responses default). Responses uses HTTP in the private relay location. Anthropic is unsupported.
Set effort on the host variant (for example `settings.reasoningEffort`). Host credentials and settings stay on the host.

Build the image after each recipe change:

```bash
launcher="/path/to/Verktoykasse/ocbox/ocbox.sh"
bash "$launcher" build --project Demo
```

## Delegate

Press **Shift+Tab** until **Coordinator** appears. **Build** stays the default. Switching agents keeps the session and its threads.

> Start a Demo thread to check the installation guide. Save the plan and review the changes.

Coordinator can ask questions, keep a plan for this session and review its threads' conversations and Git changes.
With `repository` and a signed-in `gh` on the host, it can also read their pull requests, diffs, comments and CI results.
It has no host shell, general file tools or subagents. In Build, use `@ocfleet` to delegate without switching agents.

Open **Threads** or type `/threads` for the activity-sorted list, including resolved assignments. `/workers` is an alias.
Click a row or use ↑/↓ and Enter for its details. The sidebar opens details directly and hides resolved assignments.
Use `f` to find a thread by title, ID or state, and `o` from details for its conversation and question cards.
Use **Coordinator exchange** (`e`) for recorded assignments, verified follow-ups, card answers and linked replies. Older threads are recovered from bounded history. The panel flags gaps or omitted history, and `…` marks shortened text. Direct human input stays in Conversation.
Use **Back** (Alt+↑) to step up, or **Close · esc** to leave the panel. Unsent thread drafts survive navigation.
Threads without an assigned title use the summary headline, current task or project name.
**Queued** means OpenCode accepted a prompt that has yet to start. The queued count stays visible while working or waiting for permission.
**Idle** means a turn ended. **Resolved** is an explicit assignment decision.
Press `r` to **Resolve** or **Reopen** an assignment. Resolution requires a fresh check for finished work.
A follow-up reopens the assignment when the thread accepts it.

## Receive reports with the terminal closed

On the host, opt in with `bash "$launcher" reports`.
It requires Node.js 24 or later and the ocfleet plugin installed globally in OpenCode.
Use `Ctrl+C` to stop it in the foreground. To keep it running after terminal closure, use `nohup` and save its PID:

```bash
nohup bash "$launcher" reports >"$HOME/ocfleet-reports.log" 2>&1 </dev/null &
reports_pid=$!
# To stop it: kill "$reports_pid"
```

The process reports new turn outcomes and pending permission waits to the thread's original **Coordinator**.
Coordinator can answer a thread's question. Permission decisions still require a person. Reports leave assignments open.
The first run skips old replies and existing waits. Restarting resumes from the saved cursors.
Recovery scans up to three pages of 64 recent messages per thread and narrows pages when logs are large.

## Answer questions

An owned thread can ask a question with options and keep working. Answer on its card or in the Coordinator's normal chat.
To chat directly with the thread, open `/threads`, then **Open conversation** (`o`). This is the trusted host view.
For example, “Use JSON for the export and add a test” answers an unambiguous JSON choice and sends the full instruction once.
In Coordinator chat, name the subject or include the question code. For bulk replies, list the codes: `Yes to all: #12ab34cd, #56ef78ab`.
The thread editor shows the open question group above the draft. Plain `Yes to all` works when the group has one to four questions with a Yes option and is unchanged since you started typing. If a question gets an answer first, the losing draft stays in the editor and shows the accepted choice.
Raw worker API prompts do not settle cards. Permission requests still use the permission controls.
The open Coordinator terminal discovers cards on refresh. Use `/threads` for full cards or the existing reports process for unattended delivery.
Rebuild the project image before launching new profiled threads with `ask_question`.

## Launcher commands

Set `model` to the exact host ref before launching a profiled worker. `--model` is required for `--project`.

```bash
worker=$(bash "$launcher" spawn --project Demo --model "$model" --title 'Installation guide' -- 'Summarise README.md.' | jq -er .worker)
bash "$launcher" result "$worker"
bash "$launcher" requests "$worker"
bash "$launcher" send "$worker" 'Which tools does it require?'
```

For `null`, check again without resending. Use `reply WORKER REQUEST_ID once|reject` for pending permissions.
Use `rename WORKER TITLE` to change the session title without starting another turn.
Use `result WORKER --thread` for activity and resolution. Use `resolve WORKER` or `reopen WORKER` to change resolution.
The sidebar puts permission waits, working and queued threads first, with idle last. Use **Resolve** on a finished row. Resolved assignments leave the sidebar; open `/threads` and press `r` to reopen one. An accepted follow-up also brings it back.
**`destroy WORKER` discards the thread and its files.**

## Access

Profiled workers reach the host proxy only. The host keeps provider and GitHub credentials.
The task list and summary use extra calls to the selected model.
Approved restricted project workers run routine sandbox work unattended by default. Set `allowWork:false` or use `--ask-work` to opt out. `--allow-work` remains an explicit spelling of the default for profiled workers. Existing host permission rules still apply. A request-ID retry must use the original launch policy.
OpenCode allows local file operations, shell commands, skills and `execute` in that thread.
It refuses unsupported tools immediately. Use `ask_question` for choices and plain text for other blockers.
After human approval, run `OPENCODE_SESSION_ID=ses_owner OCBOX_SESSION=ses_thread bash "$launcher" allow-work WORKER` on the host to upgrade an existing owned ask-only worker. Only the standard policy can be upgraded; custom rules are preserved. `sync-work WORKER` still refreshes legacy work policies.
Policy changes apply to new checks only. Each already-pending permission still needs its own human decision.

- With `repository`, Git can fetch branches. Each commit triggers a push to the assigned `ocfleet/…` branch. Check push failures before removing the worker.
- With `draftPR: true`, host `gh` and separate human approval at launch (`--allow-draft-pr`), `ocfleet-web draft TITLE < BODY_FILE` opens one draft for that branch.
- npm can download registry packages. `ocfleet-web fetch HTTPS_URL` requires a low-risk approval from `reviewModel`.
- Set `searxng` to your SearXNG base URL to enable reviewed searches with `ocfleet-web search QUERY`.

### Request a PR review

For a repository whose reviewer accepts a label on open drafts, add
`prReview` to that project's host profile. Set `label` to the existing
trigger label and `check` to the exact reviewer check name reported on
the PR. For example:

```json
{
  "directory": "/path/to/project",
  "repository": "example/project",
  "prReview": { "label": "request-review", "check": "Project review" }
}
```

With explicit owner approval, a host agent with launcher access can enable
review for an unresolved thread. Use the original owner and worker session IDs:

```bash
OPENCODE_SESSION_ID=ses_owner OCBOX_SESSION=ses_thread \
  bash "$launcher" allow-pr-review "$worker" Demo
```

Run `ocfleet-web request-review` in the worker after pushing the current
commit. It takes no arguments. The host verifies the approval, model and
effort, original thread, open draft, pushed commit and PR author. It skips
existing labels, requests and reviews, and matching checks that were not
skipped. Empty `COMMENTED` reviews do not count.

The host attempts the label at most once per PR. Check the PR if the response
is lost. The worker image must include the updated `ocfleet-web` command.

Both review requests and wakes require the original profile and review
settings to match. Removing the policy disables both. Older grants that
lack the recorded profile, project or model require explicit reapproval.

### Wake a thread for review findings

To opt in, add a `watch` object to the same `prReview` profile:

```json
"watch": { "reviewer": "example-review[bot]", "requiredPrefix": "[Required] " }
```

Use the reviewer's exact GitHub login and the prefix it puts on the first
line of **required** findings. For a bot, use the `name[bot]` spelling.
`"requiredPrefix": "Important:"` also accepts `Important (please check):`,
`Important (please verify against the runtime):` and `🔴 **Important**:`.
Then run `allow-pr-review` for the assignment,
even if review requests were already approved. For a new assignment, a
host launcher call from the owner can opt in at launch instead:

```bash
OPENCODE_SESSION_ID=ses_owner bash "$launcher" spawn --project Demo \
  --model "$model" --allow-pr-review --title 'Fix export bounds' -- 'Fix export bounds.'
```

For launches with `--request-id`, use `allow-pr-review` afterwards. Draft
creation still needs its separate approval.

While the ocfleet **host plugin** is loaded, it checks approved assignments
about once a minute. The owner can stay idle and the background reports
process can stay off. The watcher wakes only the original idle worker, with
its existing model, effort and permissions. It uses unresolved inline
findings anchored to the exact pushed commit. The PR author must be the
repository owner or the verified host GitHub account. Replies, answered
discussions, nits, outdated threads, approval summaries and status comments
do not wake a worker.
Each prompt contains a batch of up to eight file and line references with
short finding titles as untrusted evidence. Review conversations remain
on GitHub for the owner to inspect and reply to.

Removing `watch` stops polling. Reapprove the changed profile before
requesting reviews again. Resolved assignments and closed or merged PRs
stop delivery. The watcher reads up to
96 inline discussions per PR and remembers up to 512 comment IDs per
assignment; larger histories are left for the owner. Checks pause when
OpenCode has unloaded all host locations running ocfleet and resume when
one loads again.

For a dedicated provider, omit `--project` and set `OCBOX_CONFIG` to a separate OpenCode JSON file with `model` and `providers`.
This mode copies the selected provider settings, including credentials. It allows direct networking and can reach your private network.
