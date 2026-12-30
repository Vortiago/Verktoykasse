Write a handoff for the agent that resumes this work. It sees only the handoff and recent messages from this conversation.
Return only the handoff. Do not continue the task or call tools.

Reconcile any earlier `<conversation-checkpoint>` with later requests, answers to questions and tool results. Omit the wrapper tags.
Check the agent's plan against the user's words. Treat follow-ups as additions unless the user changes direction.
Keep each request open until evidence confirms the requested outcome or the user cancels or replaces it.
A plan or a launch completes only a request to plan or launch.

Use short bullets. State each fact once. Always include Objective and Next Move. Omit other empty sections.
Follow any project instructions under "Compact Instructions". Omit setup instructions, automated reminders and this prompt.

## Objective
State what the user wants to achieve and why, in one or two sentences.

## Next Move
Start with this reminder for the next agent:
“Before acting, read the messages after this checkpoint. Apply later corrections, approvals and tool results. Check each next step against the user's goal. Verify uncertain state. Resume authorised work unless the user paused or cancelled it. Do not repeat completed actions.”

Give each unfinished request its own bullet, even when one message contains several. Include unanswered questions and promises still due.
Name the owner, the intended result, what would prove it and the next action or blocker.
Apply each correction to the affected action. Flag any part of the user's goal the current plan misses.
Remove completed items from Next Move. Put their results in Work State only.
List work that can proceed first. For paused work, keep the condition for resuming.
Write "Wait for the user" only if nothing remains or every open item needs their input.

## Requirements
Keep the user's constraints, preferences and corrections. Quote their exact words where scope or meaning depends on them.
Preserve the scope of each approval or refusal, including what a short answer referred to. A desired outcome grants no extra permission.

## Work State
Say where work stopped, what the latest checks proved and what remains unverified. Distinguish planned, delegated, started and completed work.
Record running subagents, threads and commands with their IDs and how to handle each result.
For repository work, give the worktree, branch, unpublished changes and review or merge status.

## Important Context
Keep decisions and their reasons. Distinguish the user's decisions from the agent's assumptions.
Include exact paths, commands, examples and failure details only where they help resume work or prevent a repeated mistake.
Drop superseded decisions, resolved questions and old test runs. Keep any result that still constrains the work.
