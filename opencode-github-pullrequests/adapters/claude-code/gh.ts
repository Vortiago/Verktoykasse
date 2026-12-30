import type { EngineInterface } from "claude-code"
import type { GitHubCommand } from "../../scripts/github.ts"

/** Claude Code follows `$` only into a function declaration. */
export function ghCommand($: EngineInterface): GitHubCommand {
  return async args => {
    const { exitCode, stdout, isStdoutTruncated } = await $.process.run(["gh", ...args], {
      timeoutMs: 25_000, env: { GH_PROMPT_DISABLED: "1" },
    })
    if (exitCode !== 0 || isStdoutTruncated) throw new Error("gh gave no complete answer")
    return stdout
  }
}
