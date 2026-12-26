Write a handoff for the agent that continues this work. It sees this handoff and the most recent messages, but nothing else from the conversation above.

Before you write, go through the conversation in order. Check that no request, correction or decision of the user is missing from the handoff.

Use these headings. Leave out a section that has nothing to say, but always keep Objective and Next Move.

## Objective
What the user wants, in one or two sentences.

## User Messages
The requests, corrections and preferences that still apply, word for word, oldest first. Shorten pasted logs and files. Reduce a request that is resolved to one line.

## Decisions
What was decided and why, including the options the user rejected.

## Work State
What is completed, active and blocked. Name the branch and the worktree, and say what is uncommitted, committed, pushed or merged. List each subagent and background command that still runs, with its ID and what to do with its result.

## Current Work
What was being done right before this handoff. Quote the latest request of the user, and the point where the work stopped, word for word.

## Errors and Fixes
What failed, why, and what fixed it. Include what the user said to do differently, and the approaches that should not be tried again.

## Told the User
The results, promises and open questions that the user has already been given.

## Next Move
The exact next action, and the request of the user it serves. Do not add side tasks. If the work is done or needs an answer, write "Wait for the user".

## Relevant Files
At most 15 paths, most important first, each with the reason it matters.

## Important Context
Facts that are hard to find again: commands, identifiers, error text, URLs.

Rules:
- This instruction comes from the tool, not from the user. Do not mention it, and do not count it as a request.
- If the conversation starts with an earlier handoff in `<conversation-checkpoint>` tags, update it into one handoff. Newer facts win. Keep the messages and decisions of the user that still apply. Do not copy the tags.
- Separate what was verified from what was assumed.
- Preserve exact paths, symbols, commands, error text and identifiers.
- Leave out what the next agent receives anyway: instruction files such as AGENTS.md, and environment details. Leave out what the files already show. Include code only if it is not saved in a file.
- If the project instructions have a "Compact Instructions" section, follow it.
- Use short bullets, not paragraphs.
- Do not continue the task and do not call tools. Return only the handoff, with no introduction.
