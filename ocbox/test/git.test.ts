// Exercise the worker's Git remote with two real Git clients and a disposable upstream.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { gitRemote } from "../proxy/git.ts"

const run = promisify(execFile)

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", ["-c", "user.name=Worker", "-c", "user.email=test@example.org", ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  })
  return stdout.trim()
}

test("threads can pull any branch and push only fast-forwards to their own branch", async t => {
  const root = await mkdtemp(join(tmpdir(), "ocfleet-git-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const origin = join(root, "origin.git")
  await git(root, "init", "--bare", "-b", "main", origin)
  await git(root, "clone", origin, "source")
  const source = join(root, "source")
  await writeFile(join(source, "note"), "initial")
  await git(source, "add", "note")
  await git(source, "commit", "-m", "initial")
  await git(source, "push", "origin", "main")
  const base = await git(source, "rev-parse", "HEAD")
  async function client(id: string) {
    const branch = `ocfleet/${id}`
    const serve = await gitRemote(join(root, id + ".git"), origin, branch)
    const server = createServer((request, response) => {
      serve(request, response).catch(() => response.writeHead(500).end())
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => server.close())
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo.git`
    await git(root, "clone", "-b", "main", url, id)
    const cwd = join(root, id)
    await git(cwd, "switch", "-c", branch)
    return cwd
  }
  const a = await client("first")
  const b = await client("second")
  await writeFile(join(a, "note"), "first")
  await git(a, "commit", "-am", "first")
  await git(a, "push", "-u", "origin", "HEAD")
  const first = await git(a, "rev-parse", "HEAD")
  assert.equal(await git(origin, "rev-parse", "ocfleet/first"), first)
  await git(b, "pull", "--ff-only", "origin", "ocfleet/first")
  assert.equal(await git(b, "rev-parse", "HEAD"), first)
  await git(b, "commit", "--allow-empty", "-m", "second")
  await git(b, "push", "-u", "origin", "HEAD")
  await git(b, "commit", "--allow-empty", "-m", "next")
  await git(b, "push")
  assert.equal(await git(origin, "rev-parse", "ocfleet/second"), await git(b, "rev-parse", "HEAD"))
  for (const ref of ["HEAD:main", "HEAD:ocfleet/first", ":ocfleet/second", `${base}:ocfleet/second`, "HEAD:refs/tags/tag"]) {
    await assert.rejects(git(b, "push", "--force", "origin", ref))
  }
  assert.equal(await git(origin, "rev-parse", "main"), base)
  assert.equal(await git(origin, "rev-parse", "ocfleet/first"), first)
  assert.equal(await git(origin, "rev-parse", "ocfleet/second"), await git(b, "rev-parse", "HEAD"))
  assert.equal(await git(origin, "tag"), "")
})
