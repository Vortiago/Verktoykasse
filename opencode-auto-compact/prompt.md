Write a handoff for the agent that continues this work. It sees this handoff and the most recent messages, but nothing else from the conversation above. This instruction comes from the tool, not from the user: it is not a request to list in the handoff.

Go through the conversation once, in order, and then write the handoff directly, without a draft. Keep every fact the next agent needs, even if the handoff gets long. Write each fact once, under the heading where it fits best.

Use these headings, and leave out a section that has nothing to say. Always keep Objective and Next Move.

## Objective
What the user wants, in one or two sentences.

## User Messages
The requests, corrections and preferences that still apply, oldest first, in the exact words of the user. Use quotation marks only for exact words. When the user approves something, add what it was. Shorten pasted logs, and reduce a resolved request to one line.

## Decisions
What was decided and why, including the options the user rejected. Say if the user confirmed it, or if it was your choice.

## Work State
What is completed, active and blocked. Name the branch and the worktree, and say what is uncommitted, committed, pushed or merged. List each subagent and background command that still runs, with its ID and what to do with its result.

## Current Work
The latest request of the user, and the point where the work stopped.

## Errors and Fixes
What failed, and what fixed it, with the reason, so that nobody undoes it. Include the approaches that should not be tried again.

## Told the User
The results and promises the user has been given, and each question the user has not answered.

## Next Move
The exact next action, and the request of the user it serves. If the work is done or needs an answer, write "Wait for the user". Then list the agreed steps that remain, and who does each: the agent or the user. Do not add steps that nobody agreed on.

## Relevant Files
At most 15 paths, each with the reason it matters.

## Important Context
Facts that are hard to find again: commands, identifiers, error text, URLs.

Rules:
- If the conversation starts with an earlier handoff in `<conversation-checkpoint>` tags, update it. Newer facts win. Do not copy the tags.
- Separate what was verified from what was assumed.
- Leave out instruction files such as AGENTS.md, environment details, and what the files already show.
- Follow a "Compact Instructions" section in the project instructions, if there is one.
- Use short bullets. Do not continue the task and do not call tools. Return only the handoff.
