# ocfleet decisions

## 29 December 2026: who owns the work

Atle uses [Claude Code Projects](https://code.claude.com/docs/en/claude-projects#how-a-project-is-organized) as the reference.
The coordinator stays in the conversation. Each independent task goes to a full OpenCode thread in a rootless Podman container.
The thread owns investigation, implementation, tests and delivery. Route follow-ups to the original thread.
On a launch-only request, confirm the thread and stop. If the launch fails, report the blocker. Never substitute local work or subagents.
Closing the terminal leaves delegated work running within approved limits. Permission changes still require approval.

## 30 December 2026: the Coordinator agent

The [server plugin](https://opencode.ai/docs/build/plugins/server#agent) registers [Coordinator](coordinator/agent.ts) as an optional [primary agent](https://opencode.ai/docs/agents).
Keep the current model, default agent and any existing agent with the same ID. The session owns the threads across agent switches.
The [instructions](coordinator/instructions.md) give investigation and delivery to the thread. Build keeps the ocfleet skill for occasional delegation.

OpenCode 2.6.7 gives new agents broad [permissions](https://opencode.ai/docs/permissions). The last matching rule wins.
Deny all actions first. Allow questions, the four thread tools and the four [Coordinator tools](coordinator/tools.ts).
Approved restricted launches default to unattended sandbox work. Launches require a human prompt in the current turn and still honour host permission rules. Filter the model's tools and check each call before execution.
Keep the plan and decisions in plugin storage under the session ID. The model cannot choose a host path.

The [review commands](coordinator/review.sh) check the owner and thread session. Conversation pages omit tool logs and mark shortened messages.
Each review page holds up to 24,000 characters. The next byte offset starts at the next complete UTF-8 character.
Run Git inside the worker against its starting revision. Take the GitHub repository from the host profile and the branch from the worker ID.
A branch can have several pull requests. Prefer its open pull request and exclude forks.

OpenCode presents [synthetic messages](https://opencode.ai/docs/build/plugins/server#sessions) to the model as user input.
Record when a session uses Coordinator. After an agent switch, check the stored message types since the last idle marker or switch.
An automatic update gets no tools. A new user prompt restores the selected agent's tools.
The [private server test](test/coordinator-server.mjs) checks the actual model requests and the approval prompt with a local provider.

## 30 December 2026: activity and resolution

Atle follows the [Idle and Resolved distinction in Claude Code Projects](https://code.claude.com/docs/en/claude-projects#see-what-needs-you-in-overview).
A normal turn ends in **Idle**, including a reply with no checklist. Only an explicit decision marks the assignment **Resolved**.
Keep the container status, thread activity, checklist and assignment resolution separate. A pull request has no effect on resolution.
Use OpenCode's execution, inbox and permission APIs for current activity. A sidecar can be stale even when it still has a useful title or checklist.
Count only admitted user prompts in the inbox; permission waits take precedence over active or queued work.
Missing live evidence gives Unknown. Keep the last reply separately and recheck live evidence under the launcher lock before resolving.
Stream inbox and permission data privately and reduce them before listing threads. Label cached replies as stale in `thread_result`.
The plain `result` command returns null if it cannot extract the current finished turn.
A verified failed or interrupted turn can be resolved explicitly without changing its outcome.

The host saves `resolvedAt` in the worker's record. The timestamp is in Unix milliseconds. A missing or null value leaves the assignment open.
`monitor`, `list --threads` and `result WORKER --thread` expose the same activity and resolution.
The dashboard reads the listing and groups resolved threads by `resolvedAt`. Working threads and permission waits stay visible.
An accepted follow-up clears the timestamp. A failed send or a retry of the original launch keeps it.

OpenCode displays a [queued prompt](https://opencode.ai/docs/build/plugins/server/#sessions) from another coordinator as a pending user message until the current turn ends.
Check the published result directly for routine status updates. Use `steer` for a requested report so the next model step receives it.

## 30 December 2026: thread names

A checkout called `main` can contain many assignments. A follow-up can change the summary headline while the assignment stays the same.
Give the OpenCode session a short assignment title at launch. A retry keeps the existing name, including any manual rename.
Use the summary headline when there is no title, then the current task or project name.
Only the owning coordinator gets titles and summaries from `monitor` and `list_threads`. Keep the public listing free of conversation text.
The terminal calls the sessions **Threads**. A worker is the container that runs a thread. Keep `/workers` as an alias for `/threads`.

## 29 December 2026: model and repository access

Atle chose the signed-in host OpenCode for model calls. Keep provider credentials on the host.
Pass the requested model and effort to the thread independently of the coordinator and the model used by the software it builds.
The worker runs its own tools. It receives no general access to the host OpenCode service, login database or Podman socket.

OpenCode can evict the proxy location after an idle hour. The container and the port in `relay.json` survive, but the listener closes.
On 30 December, the host logged `location services evicted` before the watcher thread lost both Git and model access.
Request the location's plugin list before a follow-up or approval. Wait for the proxy to report `active` before submitting anything.
This restores the existing relay without replaying prompts. A rejection remains possible if the proxy cannot start.

Atle wants normal Git commands in every thread. The host proxy binds the thread to the attached GitHub repository and its own branch.
Allow fetch and pull from the repository's branches. Allow ordinary pushes only to the thread branch.
Reject branch deletion, history rewrites and changes to other branches. Keep GitHub credentials on the host.
Commit and push often. Record the last confirmed remote commit. An unpushed commit is at risk if the worker disappears.

## 29 December 2026: permissions and web access

Atle approved sandbox edits and shell commands for the PR watcher thread. Keep permissions specific to each thread.
The goal is native OpenCode auto mode inside the container, with the host controlling outbound requests.
Allow package downloads, SearXNG searches and public web reads. Limit external writes to specific approved operations.
Atle suggested using the auto-mode reviewer as a library in the proxy. A model verdict cannot grant access outside those limits.
The host reuses the [policy](../opencode-auto-mode/prompt.ts) and [verdict parser](../opencode-auto-mode/verdict.ts).
Send only the proposed public URL or query to the configured reviewer. Require an explicit low-risk approval.
Keep the reviewer in the host profile. Public examples use a placeholder so each host can choose its own model and effort.
For `test/test-profile.sh PROJECT BRANCH --local-review`, set `OCBOX_MODEL` to the worker ref and `OCBOX_REVIEW_MODEL` to the approved reviewer ref.
SearXNG needs a trusted base URL. Keep search disabled until the project supplies one.

The proxy constructs each request. It never forwards arbitrary worker headers, redirects or web request bodies.
The npm registry, model and Git operations have fixed destinations. GitHub draft creation requires `draftPR: true` and a human's separate `--allow-draft-pr` launch flag.
The host supplies the repository and branch. Returning the existing pull request prevents duplicate drafts.

## 30 December 2026: unattended work

Atle expects routine actions in an approved sandbox to proceed without permission prompts, including loading skills.
The first real thread waited on the `opencode` skill while its sidecar reported a busy session.
The monitor now gives pending permissions priority over the sidecar. It exposes no command or file contents.

OpenCode 2.6.7 offers `--auto` in the [CLI](https://opencode.ai/docs/cli/commands/).
The worker image reports “Unrecognized flag” for `opencode serve --auto`, `--yolo` and `--sandbox`.
Use [session permissions](https://opencode.ai/docs/build/plugins/server/#permissions) for the default work policy in approved restricted threads. `allowWork:false` (`--ask-work`) opts out. Retrying a request preserves its original work policy.
Allow reads, searches, edits, shell commands, container directories, skills and `execute`. OpenCode checks nested tools separately.
Refuse unsupported tools immediately. Use `ask_question` for structured choices, plain text for other blockers, and the host proxy for approved network operations.
Keep the host, other workers and dedicated provider sessions outside the permission change. The human-only `allow-work` action can replace an owned thread's standard ask-only policy in place; it preserves custom rules and the relay route. Policy changes affect new checks only; pending requests still need individual human decisions.
The opt-in live smoke test `OCBOX_MODEL=provider/model#effort bash test/test-sol.sh` checks the default work policy and fails on a single permission request.

The non-root worker owns `/tmp/opencode` inside each container. OpenCode 2.6.7 ships the directory under root ownership.
The [temporary script tests](https://github.com/Vortiago/Verktoykasse/blob/676c48afaee0833374eefbea780c16bb4c5b1919/opencode-auto-mode/test/temporary-script.ts) use that exact directory even when `TMPDIR` points elsewhere.
Check directory creation in the image and isolation across two workers.

## 29 December 2026: retries

The [coordinator tools](threads.ts) take ownership from the caller. A request ID identifies one task within that session.
Store the task and branch before sending the prompt. An uncertain admission requires checking the original worker.
Keep a launch lock until OpenCode accepts the prompt. Close the descriptor for Podman so the running container cannot retain it.

## Recovery

The task survives a failed run. Keep its goal, source revision, branch, decisions and last confirmed result outside the container.
Check the remote tip and any pull request before replacing an interrupted worker. Preserve the branch and avoid duplicate work.
The [runner checklist](https://github.com/mattpocock/skills/blob/558baad362af1352fb24c7998d758ba15ed8d581/skills/in-progress/software-factory/RUNNERS.md#the-questions-that-decide-the-slot)
and the [coordinator guide](https://github.com/mattpocock/skills/blob/558baad362af1352fb24c7998d758ba15ed8d581/skills/in-progress/ea/SKILL.md) informed this decision.

Keep the README short. It describes current behaviour and usage. Track pending work and evidence in the local ocfleet plan.

## 30 December 2026: background thread reports

Opt in with one host `ocbox.sh reports` process.
It discovers host worker records and calls a location-scoped [plugin RPC](https://opencode.ai/docs/build/plugins/rpc) for each owned thread.
Each scan can reload an evicted Coordinator location. The worker's loopback OpenCode API is independent of the inference relay.
`send_thread` retains its existing relay activation.

On first start, record the report cutoff. Skip waits already present on first contact: OpenCode 2.6.7 permission records have no timestamp.
Reconcile idle markers and pending permission IDs. Ignore worker sidecar turns.
Keep the scan cursor and separate space for 32 observed turn reports and 32 permission notices in the host worker record.
Keep existing observations when a queue fills. Record an overflow notice and leave an unqueued turn eligible for a later scan.
Hold reports while another agent is selected. Return up to four at a time, preserving order within the thread.
Use the launcher's worker record for owner, container and session checks. Recheck the binding before delivery.
Report a history gap when native idle markers show a missed turn outside the readable window.

Buffer at most 4 MiB of JSON per worker API response, with a five-second timeout for each read.
Try up to 64 recent messages and shrink oversized pages to 16, 4, 2 or 1 message.
Follow up to two more native cursor pages to recover recent unread turns. Stop at the saved cursor or if a page exceeds the cap.
Keep the smaller limit for a minute before retrying a wider page. If one message still exceeds the cap, look for the newest idle marker by itself.
For a turn that began before the page, look back up to 16 user messages and 32 idle markers to find its opening prompt.
Turns outside the resulting window can be missed, as can successful replies whose final text will not fit.
Track up to 32 simultaneous permission waits. A wait that clears between scans is not replayed.

The [OpenCode V2 API](https://opencode.ai/docs/build/api) accepts caller-supplied IDs for idempotent synthetic admissions.
Use a stable ID per worker, session, owner and event with `delivery: "steer"`. Keep the notice pending until it leaves the native inbox.
In 2.6.7, a retry returns an already-pending steer without waking an idle session.
Cancel only that undelivered item and re-admit the same ID. If it arrived during recovery, cancellation is a no-op and re-admission deduplicates.

Use the report ID for answers during report-only Coordinator turns. Validate the original turn against the current idle marker.
A resolution retires earlier automatic replies, even after reopening. A generic automatic reply never reopens work itself.
An automatic answer's completion can be reported, but cannot trigger another automatic answer.
Human-directed turns keep ordinary follow-up IDs and metadata, even when a report arrives mid-turn.
Include the worker, session and branch in both text and metadata. Quote up to 1,600 characters of the reply. Omit permission resources and raw errors.

The API has no conditional-agent field for synthetic admission. Recheck the registered restricted Coordinator and selected agent before admission.
If an agent switch races admission, the [server context hook](https://opencode.ai/docs/build/plugins/server#model-requests) aborts a report-only request.
A human turn in another agent continues without the report text. A raced admission can still appear in the original session transcript.
No report wakes a session that has never used ocfleet's restricted Coordinator agent.
The private server tests exercise provider calls, delivery, follow-ups and retries against OpenCode 2.6.7.

## Question cards

Use the trusted host's `/threads` conversation and the OpenCode Coordinator composer.
The [TUI plugin](https://opencode.ai/docs/build/plugins/cli) shows one line per card above the native composer. It does not replace it.
While open, prefilter by the local owner record and refresh up to eight owned workers per scan through the existing loopback API, skipping the conversation already open. Reads recheck the full binding and do not wake a model.
Keep saved cards available when a worker is unreachable. Hold earlier reports ahead of newer questions.
The worker's `ask_question` returns ordinary tool output. It does not use a form, ask for permission, or access a new host endpoint.
The host reconciles that output from the already-bound worker session. Native worker prompts provide no trusted human authorship.

The host binds the record to the owner, worker and original session. Lock the same record as launcher resolution before accepting a choice.
The first eligible choice wins. Record its author and admit its worker submission with a stable ID, so retries do not resume twice.
Send the complete human instruction with the choice, without asking for the text again or replacing the original Coordinator prompt.
Only an admitted Coordinator user prompt can answer through implicit chat. The pre-admission hook marks a candidate without sending anything.
Use a subject or named card, and require explicit codes for bulk Coordinator replies. A trusted thread draft keeps the card group visible when typing began.
Keep ambiguous instructions in the original conversation. Process admitted Coordinator replies in turn order, including while the model is busy. A Coordinator tool cannot resend a forwarded reply; distinct follow-ups can still go through.

A Coordinator answer cites a complete decision for the exact subject or named card. A shared subject needs a card code. Missing or superseded decisions and access requests stay open. A verified checkout branch answers only a question about the current checkout.
Store the evidence in the host record; do not send it to the worker. A question whose origin is uncertain needs the user.
A follow-up question to an automatic reply needs the user. If the bounded worker history suggests a prior answer that the host cannot verify, withhold automation for that card and flag the uncertainty. Worker receipts never establish an answer's author, and unrelated questions remain eligible.
An explicit resolution retires open cards. Reopening does not revive them. Pending worker submissions cannot cross a later resolution.

Keep up to 64 cards per assignment, pruning the oldest closed cards first. The Coordinator composer shows up to four open cards at once.
The trusted thread conversation shows the retained cards and up to twenty recent visible text messages, counted after tool and reasoning parts are removed. Reconciliation uses its existing bounded native message window.

## Thread exchange history

Record admitted assignments and up to 32 Coordinator follow-ups on the host under the worker lock. Bind these receipts to the owner, worker, original session and container. A direct CLI launch proves an assignment but not its sender; ordinary CLI sends and direct human chat stay in Conversation.
For older threads, recover the launch receipt and scan up to six pages of 24 owner assistant messages when Exchange opens. Keep only verified admissions for this thread. Retry a failed page in place and stop polling once the scan finishes.
Read at most four mixed worker pages plus small filtered input and turn-end pages. The filtered boundaries can link a completed reply to its opening prompt even when hundreds of tool steps separate them. Native shell completions can continue that turn; unrelated input and idle markers break the link. Show gaps and shortened text; do not infer sender from worker metadata or show tool output or reasoning. Display reads never send or retry prompts.
