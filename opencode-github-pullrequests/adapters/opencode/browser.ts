import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { pullRequestRef } from "../../jobs/pullrequests.ts"

const run = promisify(execFile)

export function browserCommand(url: string, platform: NodeJS.Platform) {
  const ref = pullRequestRef(url)
  if (!ref) throw new Error("Invalid GitHub pull request URL")
  if (platform === "darwin") return { file: "open", args: [ref.url] }
  if (platform === "win32") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", ref.url] }
  return { file: "xdg-open", args: [ref.url] }
}

/** Run on the terminal client, which may be on a different machine than the OpenCode server. */
export async function openPullRequest(url: string) {
  const { file, args } = browserCommand(url, process.platform)
  await run(file, args, { timeout: 10_000, windowsHide: true })
}
