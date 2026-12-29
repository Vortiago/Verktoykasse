// Use a real HTTP client with a scripted GitHub CLI. No test publishes a draft.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { test, type TestContext } from "node:test"
import { pullRequest } from "../proxy/pull-request.ts"

const branch = "ocfleet/12345678"
const scope = ["--repo", "github.com/owner/repo", "--head", branch]
const url = "https://github.com/owner/repo/pull/12"
const draft = { title: "feat: add a greeting", body: "Say hello." }

async function client(t: TestContext, prior: object[] = []) {
  const calls: string[][] = []
  const serve = pullRequest("owner/repo", branch, async args => {
    calls.push(args)
    return args[0] === "list" ? JSON.stringify(prior) : url
  })
  const server = createServer((request, response) => {
    serve(request, response).catch(() => response.writeHead(502).end())
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close() })
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/pull-request`
  const post = (input: object) => fetch(endpoint, {
    method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" },
  })
  return { endpoint, post, calls }
}

test("concurrent submissions open one draft on the assigned branch", async t => {
  const { post, calls } = await client(t, [{ headRefName: branch, isCrossRepository: true, url: "another fork" }])
  const results = await Promise.all([post(draft), post(draft)])
  for (const result of results) assert.equal((await result.text()).trim(), url)
  assert.deepEqual(calls, [
    ["list", ...scope, "--state", "all", "--json", "url,headRefName,isCrossRepository"],
    ["create", ...scope, "--draft", "--title", draft.title, "--body", draft.body],
  ])
})

test("a previous pull request for the same branch prevents a second one", async t => {
  const { post, calls } = await client(t, [{ headRefName: branch, isCrossRepository: false, url }])
  assert.equal((await (await post(draft)).text()).trim(), url)
  assert.equal(calls.length, 1)
})

test("the worker cannot change GitHub operations or targets", async t => {
  const { endpoint, post, calls } = await client(t)
  assert.equal((await fetch(endpoint, { method: "DELETE" })).status, 403)
  for (const extra of [{ head: "main" }, { repository: "other/project" }, { base: "other" }, { title: "" }]) {
    assert.equal((await post({ ...draft, ...extra })).status, 400)
  }
  assert.equal((await post({ ...draft, body: "x".repeat(17000) })).status, 413)
  assert.equal(calls.length, 0)
})
