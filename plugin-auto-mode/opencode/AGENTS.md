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
  describes separate token budgets. OpenCode 2.6.7 accepts a model and
  [effort](options.ts) per pass. Quick uses Sol at low effort by default.
  Full uses Sol at medium effort.
- [Codex](https://learn.chatgpt.com/docs/sandboxing/auto-review#what-the-reviewer-sees)
  uses the exact request, a short transcript and read-only checks.
  Request a file only when it could change the verdict. Keep scripts and
  hook contents out of the initial prompt.
- Codex [selects the reviewer](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/ext/guardian-reviewer/src/model.rs)
  before review. Its [retries](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/ext/guardian-reviewer/src/retry.rs)
  cover recoverable errors. Neither step assigns a different model on refusal.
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
- Let Full choose files and folders through [its read-only tools](prompt.ts).
  If a lookup fails, fix the tool. Keep guesses about build systems and
  additional file contents out of both initial prompts.
- A command can run below [the project root](https://docs.npmjs.com/cli/v11/commands/npm-prefix/)
  or in a [linked worktree](https://git-scm.com/docs/git-worktree#_list_output_format).
  Resolve `./` from the shell's working directory. Check each requested path
  against the [nearest registered checkout](test/inspect.test.ts), even in a subdirectory.
  A guide can explain a task without granting permission.
- For a temporary `PATH`, [test the listing and the program read separately](test/temporary-programs.test.ts).
  A listing can show a replacement runner. Only a requested read can check a
  native program against a known checksum. Neither operation runs the program.
- For an unavailable file, check [`fileRequests`](log.ts) in the local review log.
  Match `step` to `steps[step - 1]`. A later read can fail after a successful
  script read. A [privacy match](test/plugin.test.ts) identifies a line to
  check locally. It does not prove the file contains a credential.
- Keep [Python privacy exceptions](file-access.ts) local to file reads. Logs and
  history can contain the generated value. [Test](test/inspect.test.ts)
  that another credential on the same line still blocks the whole file.
- Keep decisions and technical details together. The [report](audit.ts) gives
  the log line to inspect. [Disk logging](options.ts) defaults off in `enforce`
  and on in `log`. The live dialog works without it.
- To check strictness, run `node opencode/audit.ts` from `plugin-auto-mode/`. Review examples
  against the original request. Risk scores alone cannot establish an error.
  Earlier logs omit local decisions and replies. Keep commands and reasons private.
- The [permission hook](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L254-L272)
  sees no configured deny. Compare `configured` on entry, Auto mode's `effect`
  and `applied` on return. Later hooks and OpenCode can still change the outcome.
  [OpenCode 2.6.7](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L313-L353)
  assigns request IDs after evaluation. Match prompt replies by request ID.
  A reply can cover a [batch](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L394-L451)
  or a [cancellation](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L208-L221).
  Count replies separately.
- `outside-project` describes the requested path. It says nothing about
  whether the file exists or the command is safe. Send `null` for an
  unavailable file and keep permitted results. Require a [verdict](reviewer.ts).
- Keep [evaluation files](eval/cases.ts) in memory. [Compare listings](test/eval.test.ts)
  through Full: `null` for unavailable folders and `""` for folders with no visible entries.
- [Issue #120](https://github.com/Vortiago/Verktoykasse/issues/120) calls for
  limits on evidence, time and requests. The plugin [sets the limits](evidence.ts).
  Five requests leave room for follow-up checks after a search or folder listing.
  Reading up to five files together saves model round trips.
- Keep exactly two [passes](reviewer.ts): Quick and Full. They share the
  policy and initial evidence. Quick can approve a clear, low-risk call
  without tools. Otherwise Full decides with read-only tools. If Full gives
  no verdict, [ask the user or deny unattended](test/plugin.test.ts).
- Configure `quickModel`, `fullModel` and optional `backupModel` as `provider/model#effort`.
  Ignore the retired `fallbackModel` at the [options boundary](options.ts).
  Only a [model timeout](test/backup.test.ts) in Quick or Full can start
  Full on the backup. Share the findings, permissions and request limit.
  A fresh deadline covers the backup and all its follow-up requests.
  Keep refusals, provider errors and slow evidence reads on the original path.
- [Project instructions](project.ts) identify routine work. Keep a short
  excerpt when a test name occurs only in the middle of a long guide.
  Full can [search a requested file](test/inspect.test.ts) for a different passage.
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
- From `plugin-auto-mode/`, run `node tools/check.mjs` to check the plugin without calling a model.
  Scripted verdicts test how the plugin handles a decision.
  Get explicit approval for each paid evaluation, including retries.
- Keep a verified, versioned runtime separate from the worktree.
  Reloading clears the reviewer's memory of earlier messages.
- Check the [status RPC](https://opencode.ai/docs/build/plugins/rpc) after the
  plugin loads. A fresh server can answer before it registers any plugins.
  Keep commands, file contents and provider errors out of the dialog.
