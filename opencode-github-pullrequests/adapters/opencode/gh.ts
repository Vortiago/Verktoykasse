import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { GitHubCommand } from "../../scripts/github.ts"

const run = promisify(execFile)

export const gh: GitHubCommand = async (args, signal) => {
  const { stdout } = await run("gh", args, {
    signal, timeout: 25_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  })
  return stdout
}
