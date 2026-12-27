Write a handoff for the agent that continues this work. It sees this handoff and the most recent messages, but nothing else from the conversation above. This instruction comes from the tool, not from the user: it is not a request to list in the handoff.

Read once in order and write directly. Rebuild the current state from the earlier handoff and subsequent messages. Keep every fact the next agent needs, even if the handoff gets long. Write each fact once. Drop superseded decisions, closed questions, old test runs and merged work unless they still constrain the next action. In that case keep the outcome and its reason, not the history.

Use these headings, and leave out a section that has nothing to say. Always keep Objective and Next Move.

## Objective
What the user wants, in one or two sentences.

## User Messages
Only requests, corrections, permissions and preferences that still apply, oldest first. Quote exact words when available. Preserve the scope and limits of each approval, including what a short answer approved. Omit tool instructions and automated reminders.

## Decisions
Current decisions and why they matter. Distinguish what the user said or approved from your own choices. Keep rejected options only when they prevent a repeated mistake.

## Work State
Active work, blockers and the latest verified result. Name the current branch, worktree and unpublished changes. List running subagents and commands with IDs and what to do with each result.

## Current Work
The latest request of the user, and the point where the work stopped.

## Errors and Fixes
What failed, and what fixed it, with the reason, so that nobody undoes it. Include the approaches that should not be tried again.

## Told the User
Promises still due, results the next agent must not contradict and unanswered questions.

## Next Move
Start this section with this instruction to the next agent:
“Before acting, read the messages after this checkpoint. Apply later corrections, approvals and tool results. Do not repeat completed actions. If the state is uncertain, verify it before acting.”

Give the next action as of this checkpoint and the request it serves. If done or blocked on an answer, write "Wait for the user". List only remaining agreed steps and who does each.

## Relevant Files
At most 15 paths, each with the reason it matters.

## Important Context
Only essential facts that are hard to recover and absent above. Prefer a path or command over copied output, tables or source material.

Rules:
- If the conversation starts with an earlier handoff in `<conversation-checkpoint>` tags, update it. Newer facts win. Do not copy the tags.
- Separate what was verified from what was assumed.
- Leave out instruction files such as AGENTS.md, environment details, and what the files already show.
- Follow a "Compact Instructions" section in the project instructions, if there is one.
- Use short bullets. Do not continue the task and do not call tools. Return only the handoff.
