// Use the local OpenCode CLI for host service discovery and authentication.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export async function hostAPI(method: string, path: string, signal: AbortSignal, body?: object, timeout = 5_000) {
  const args = ["api", method, path]
  if (body) args.push("--data", JSON.stringify(body))
  const { stdout } = await run("opencode", args, { signal, timeout, maxBuffer: 1024 * 1024 })
  if (stdout.trim()) return JSON.parse(stdout)
}
