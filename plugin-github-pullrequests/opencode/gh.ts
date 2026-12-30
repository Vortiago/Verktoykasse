import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { GH_ENVIRONMENT, GH_TIMEOUT_MS, type GitHubCommand } from "../scripts/github.ts"

const run = promisify(execFile)

export const gh: GitHubCommand = async (args, signal) => {
  const { stdout } = await run("gh", args, {
    signal, timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...GH_ENVIRONMENT },
  })
  return stdout
}
