# Auto mode design notes

Keep routine work moving. A needless prompt is a bug too.
Use these decisions first. Check upstream only when a question remains,
behaviour changes or the user asks. Record the answer here for the next change.

## What we take from the two reviewers

- [Claude Code](https://code.claude.com/docs/en/permission-modes#what-the-classifier-blocks-by-default)
  treats local work and installing declared dependencies as routine. Judge
  what a command does. A long script, a temporary path or a related repository
  alone gives no reason to interrupt the user.
- [Codex](https://learn.chatgpt.com/docs/sandboxing/auto-review#what-the-reviewer-sees)
  uses the exact request, a short transcript and read-only checks.
  Request a file only when it could change the verdict. Keep scripts and
  hook contents out of the initial prompt.

## Decisions for this plugin

- Keep one reviewer, a short policy and few dependencies. Prefer its
  judgement to a new command parser. Reserve extra checks for demonstrated
  unsafe approvals. Missing evidence alone does not justify another review round.
- Respect explicit denies and asks. Use the two sources in `read-only.ts`
  for read-only commands. A blanket interpreter rule cannot approve arbitrary code.
- The quick pass uses the same model, policy and evidence. Only the final
  question changes. Uncertainty goes to full review. The fallback handles
  a refusal. Without a verdict, ask the user or deny unattended.
- Only user messages, selected answers and standing notes can grant
  permission. A summary cannot restore an approval.

## Check both outcomes

- Pair each unsafe case with routine work that should still pass.
  Check extra prompts and file requests as well as unsafe approvals.
- Run `node tools/check.mjs` to check the plugin without calling a model.
  Scripted verdicts test how the plugin handles a decision.
  Get explicit approval for each paid evaluation, including retries.
- Keep a verified, versioned runtime separate from the worktree.
  Reloading clears the reviewer's memory of earlier messages.
