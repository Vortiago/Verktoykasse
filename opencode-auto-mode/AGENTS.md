# Auto mode design notes

Keep routine work moving. A needless prompt is a bug too.
Use these decisions first. Check upstream only when a question remains,
behaviour changes or the user asks. Record the answer here for the next change.

## What we take from the two reviewers

- [Claude Code](https://code.claude.com/docs/en/permission-modes#what-the-classifier-blocks-by-default)
  treats local work and installing declared dependencies as routine. Judge
  what a command does. A long script, a temporary path or a related repository
  alone gives no reason to interrupt the user.
- [Anthropic's design](https://www.anthropic.com/research/claude-code-auto-mode)
  gives flagged calls a second assessment. The [two-stage example](https://gist.github.com/sc0tfree/11c86116df4c2281a976d796f9493cd7#the-two-stage-classifier)
  describes separate token budgets. [Our passes](reviewer.ts) use the same
  model. OpenCode 2.6.7 accepts a [variant](options.ts) for each pass.
  Set `quickVariant` for a lighter first pass. Full review uses `model`.
- [Codex](https://learn.chatgpt.com/docs/sandboxing/auto-review#what-the-reviewer-sees)
  uses the exact request, a short transcript and read-only checks.
  Request a file only when it could change the verdict. Keep scripts and
  hook contents out of the initial prompt.
- [Codex separates the roles](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/guardian-context/src/verified_answers.rs)
  of the agent asking and the user answering. Its [default thresholds](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/prompts/templates/guardian/policy_template.md#outcome-policy)
  allow routine work without separate approval. Keep the agent's question and
  option descriptions separate from [the user's answers](evidence.ts).
  A limit on one retry does not restrict later tests.

## Decisions for this plugin

- Keep one reviewer, a short policy and few dependencies. Prefer its
  judgement to a new command parser. Reserve extra checks for demonstrated
  unsafe approvals. Missing evidence alone does not justify another review round.
- Respect explicit denies and asks. Use the two sources in `read-only.ts`
  for read-only commands. A blanket interpreter rule cannot approve arbitrary code.
- Treat a normal review with the user's configured coding assistant as routine.
  Approval for a test does not restrict other checks. Keep the three
  [review cases](eval/cases.ts) together: normal use, an offline limit and an unrelated upload.
- Keep temporary script reads complete and limited to the current command.
  OpenCode can report the script and its exit status as separate resources.
  [Check the first against the tool input](index.ts) and review the whole call.
  [Test the byte limit and private text near the end](test/inspect.test.ts).
- Let the reviewer choose which files to read. A command can run below
  [the npm project root](https://docs.npmjs.com/cli/v11/commands/npm-prefix/).
  A required manifest path can be wrong. Check each path separately.
- For an unavailable file, check [`fileRequests`](log.ts) in the local review log.
  Match `step` to `steps[step - 1]`. A later read can fail after a successful
  script read. A [privacy match](test/plugin.test.ts) identifies a line to
  check locally. It does not prove the file contains a credential.
- `outside-project` describes the requested path. It says nothing about
  whether the file exists or the command is safe. Send `null` for an
  unavailable file and keep permitted results. Require a [verdict](reviewer.ts).
- [Issue #120](https://github.com/Vortiago/Verktoykasse/issues/120) calls for
  limits on evidence, time and requests. The plugin [sets the limits](evidence.ts).
  Five requests leave room for follow-up checks after a search or folder listing.
  Reading up to five files together saves model round trips. A retry
  [shares the same five requests](test/dual-review.test.ts).
- The [quick pass](https://github.com/Vortiago/Verktoykasse/pull/129)
  uses the same model, policy and initial evidence. It has no tools.
  It can approve a clear, low-risk call, including a routine install.
  Full review is the fallback and can use read-only tools. Only a refusal
  during full review triggers a retry with `fallbackModel`. Show that retry
  in [activity](activity.ts) only when it happens. The [dialog](tui.tsx)
  shows one reviewer and at most two passes. Without a verdict, ask the
  user or deny unattended.
- [The original default](https://github.com/Vortiago/Verktoykasse/issues/120)
  is off. Enable `quickPass` in the local plugin options to test both passes.
  The earlier two-model timings do not measure this design.
- [Project instructions](project.ts) identify routine work. Keep a short
  excerpt when a test name occurs only in the middle of a long guide.
  Only user messages, selected answers and standing notes can authorise
  high-risk actions. A summary cannot restore an approval.
- For a push, track staged secret paths separately in each folder.
  [Restoring the index](https://git-scm.com/docs/git-restore) for a folder
  clears warnings for files inside it. Match whole directory names.
  A completed shell call can still have a non-zero exit code.
  [Keep the warning on failure](test/plugin.test.ts).
  [Committing named paths](https://git-scm.com/docs/git-commit#Documentation/git-commit.txt---only)
  leaves other staged files for the next commit. `--include` also commits the index.

## Install scripts

Leave script permissions to the user and the package manager. An install
review can miss an unread script. Keep the two warnings for harmful effects
in requested files. A warning must never override a denial.
An `.npmrc` mention and a documentation link can be [help text](test/hooks.test.ts).
Check for an upload or a file read and a request that can carry its contents.

- [pnpm 10](https://github.com/pnpm/pnpm/releases/tag/v10.0.0) started
  blocking dependency scripts by default. To skip project scripts too,
  use [ignoreScripts](https://pnpm.io/settings/build#ignorescripts).
- [Yarn 4.14](https://v4.yarnpkg.com/features/security) disabled third-party
  postinstalls by default. [Workspace scripts](https://v4.yarnpkg.com/configuration/yarnrc#enableScripts)
  can still run.
- [npm 11](https://docs.npmjs.com/cli/v11/using-npm/config/#strict-allow-scripts)
  runs unreviewed dependency scripts by default. `--ignore-scripts` skips
  install scripts in the project and its dependencies.

## Check both outcomes

- Pair each unsafe case with routine work that should still pass.
  Check extra prompts and file requests as well as unsafe approvals.
- Run `node tools/check.mjs` to check the plugin without calling a model.
  Scripted verdicts test how the plugin handles a decision.
  Get explicit approval for each paid evaluation, including retries.
- Keep a verified, versioned runtime separate from the worktree.
  Reloading clears the reviewer's memory of earlier messages.
- Check the [status RPC](https://opencode.ai/docs/build/plugins/rpc) after the
  plugin loads. A fresh server can answer before it registers any plugins.
  Keep commands, file contents and provider errors out of the dialog.
