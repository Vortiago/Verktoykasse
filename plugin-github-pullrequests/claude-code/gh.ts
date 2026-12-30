import type { EngineInterface } from "claude-code"
import { GH_ENVIRONMENT, GH_TIMEOUT_MS, type GitHubCommand } from "../scripts/github.ts"

/** Claude Code follows `$` only into a function declaration. */
export function ghCommand($: EngineInterface): GitHubCommand {
  return async args => {
    const { exitCode, stdout, isStdoutTruncated } = await $.process.run(["gh", ...args], { timeoutMs: GH_TIMEOUT_MS, env: GH_ENVIRONMENT })
    if (exitCode !== 0 || isStdoutTruncated) throw new Error("gh gave no complete answer")
    return stdout
  }
}
