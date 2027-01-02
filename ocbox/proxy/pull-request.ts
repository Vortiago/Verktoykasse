// Only the host chooses the repository and branch. One worker can open one draft.
import { execFile } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"
import { promisify } from "node:util"

const run = promisify(execFile)
async function gh(args: string[]) {
  const { stdout } = await run("gh", ["pr", ...args], {
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" }, timeout: 30_000,
  })
  return stdout.trim()
}

export function pullRequest(repository: string, branch: string, execute = gh) {
  const scope = ["--repo", `github.com/${repository}`, "--head", branch]
  let creating: Promise<string> | undefined
  async function open(title: string, body: string) {
    const list = await execute(["list", ...scope, "--state", "all", "--json", "url,headRefName,isCrossRepository"])
    const prior = JSON.parse(list).find((pr: { headRefName: string, isCrossRepository: boolean }) =>
      pr.headRefName === branch && pr.isCrossRepository === false)
    if (prior) return prior.url
    return execute(["create", ...scope, "--draft", "--title", title, "--body", body])
  }
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.headers["content-type"] !== "application/json") {
      return response.writeHead(403).end()
    }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > 16_384) return response.writeHead(413).end()
      chunks.push(chunk)
    }
    const input = JSON.parse(Buffer.concat(chunks).toString())
    if (!input || Object.keys(input).length !== 2 || typeof input.title !== "string" || typeof input.body !== "string" ||
        !input.title.trim() || !input.body.trim() || input.title.length > 180 || /[\r\n\0]/.test(input.title) || input.body.includes("\0")) {
      return response.writeHead(400).end("Expected a title and body")
    }
    creating ??= open(input.title, input.body).catch(error => {
      creating = undefined
      throw error
    })
    const url = await creating
    response.writeHead(200, { "Content-Type": "text/plain" }).end(`${url}\n`)
  }
}
