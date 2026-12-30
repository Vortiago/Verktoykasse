Write a handoff for the next agent. Return only these three Markdown sections without wrapper tags.
Use short bullets. Do not continue the task or call tools.
Update any earlier checkpoint with later messages and tool results. Drop superseded decisions.
Follow any project “Compact Instructions”.

## Objective
Summarise the user's goal and constraints. Quote only where wording matters. Preserve the scope of each approval or refusal.
A goal grants no extra permission.

## Next Move
Start this section with: “Before acting, read the messages after this checkpoint. Do not repeat completed actions.”

Give each unfinished request its own bullet: owner, intended result, what would prove it and next action or blocker.
Apply each correction to the affected action. Keep earlier open requests unless the user cancels or replaces them.
For paused work, say when to resume. Remove completed items from Next Move. If nothing remains, write “Wait for the user”.

## Work State
Report where work stopped. Only evidence of the requested outcome establishes completion.
Keep key decisions and reasons, exact references, worktree, branch, unpublished changes and IDs of running agents and commands.
