// Serve one repository to one thread. Git handles the pack format and upstream authentication.
import { execFile, spawn } from "node:child_process"
import { access, constants, copyFile, chmod } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import { promisify } from "node:util"
import { createGunzip } from "node:zlib"

const run = promisify(execFile)

export async function gitRemote(directory: string, origin: string, branch: string) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", OCFLEET_REF: `refs/heads/${branch}` }
  const git = (...args: string[]) => run("git", args, { cwd: directory, env, timeout: 90_000 })
  await run("git", ["init", "--bare", "--quiet", "--template=", directory])
  await git("config", "remote.origin.url", origin)
  await git("config", "receive.fsckObjects", "true")
  await git("config", "receive.denyNonFastForwards", "true")
  await git("config", "core.hooksPath", directory)
  const hook = join(directory, "pre-receive")
  await copyFile(new URL("./pre-receive", import.meta.url), hook)
  await chmod(hook, 0o700)
  await access(hook, constants.X_OK)
  let fetch: Promise<unknown> | undefined

  return async (request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? ""
    const advertise = request.method === "GET"
    const match = advertise ? /^\/repo\.git\/info\/refs\?service=git-(upload|receive)-pack$/.exec(url)
      : request.method === "POST" && /^\/repo\.git\/git-(upload|receive)-pack$/.exec(url)
    if (!match) return response.writeHead(404).end()
    const command = `${match[1]}-pack`
    const service = `git-${command}`
    const args = [command, "--stateless-rpc"]
    if (advertise) {
      // Fetch only on discovery. The pack request must see the refs the client just saw.
      fetch ??= git("fetch", "--quiet", "--no-tags", "--prune", "origin", "+refs/heads/*:refs/heads/*")
        .finally(() => { fetch = undefined })
      await fetch
      args.push("--advertise-refs")
    } else if (request.headers["content-type"] !== `application/x-${service}-request`) {
      return response.writeHead(415).end()
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": `application/x-${service}-${advertise ? "advertisement" : "result"}`,
    })
    if (advertise) {
      const line = `# service=${service}\n`
      response.write(`${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`)
    }
    const child = spawn("git", [...args, "."], { cwd: directory, env, timeout: 120_000, stdio: ["pipe", "pipe", "ignore"] })
    response.once("close", () => { if (!response.writableFinished) child.kill() })
    child.on("error", () => response.destroy())
    child.stdin.on("error", () => response.destroy())
    child.on("close", code => code === 0 ? response.end() : response.destroy())
    child.stdout.pipe(response, { end: false })
    if (request.headers["content-encoding"] === "gzip") {
      const unzip = createGunzip()
      unzip.on("error", () => child.kill())
      request.pipe(unzip).pipe(child.stdin)
    } else request.pipe(child.stdin)
  }
}
