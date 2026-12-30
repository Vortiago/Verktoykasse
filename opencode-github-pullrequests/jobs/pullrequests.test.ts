import assert from "node:assert/strict"
import { test } from "node:test"
import { creationRecord, pullRequestJob, pullRequestRef, pullRequestURLs } from "./pullrequests.ts"

const url = "https://github.com/octo/repo/pull/12"

test("extracts and normalizes only GitHub pull request links", () => {
  assert.deepEqual(pullRequestURLs(`(https://github.com/Octo/Repo/pull/12)
https://api.github.com/repos/octo/repo/pulls/12
https://github.com/octo/repo/issues/13
https://github.com/octo/repo/pull/14/files
https://elsewhere.test/?next=https://github.com/octo/repo/pull/15
https://github.com.evil.test/octo/repo/pull/16`), [url])
  assert.equal(pullRequestRef("https://github.com/octo/../pull/1"), undefined)
  assert.equal(pullRequestRef("https://github.com/octo/repo/pull/01"), undefined)
})

test("model discoveries must match a URL in the exact unread tool result", () => {
  const unread = [{
    id: "tool:1", role: "tool" as const, isComplete: true,
    text: JSON.stringify({ tool: "bash", input: "gh pr create", urls: [url] }),
  }]
  const look = { unread, earlier: [], hasTurnEnded: true }
  const reply = { created: [
    { id: "made-up", url },
    { id: "tool:1", url: "https://github.com/octo/repo/pull/10" },
    null,
    { id: "tool:1", url },
    { id: "tool:1", url },
  ] }
  assert.deepEqual(pullRequestJob.applyReply([], reply, look).data, [url])
  assert.deepEqual(pullRequestJob.applyReply([url], reply, look).report, { added: 0 })
  assert.deepEqual(pullRequestJob.applyReply([], reply, { ...look, unread: [] }).data, [])
})

test("a tool result becomes a record only if it holds a pull request link", () => {
  assert.equal(creationRecord("Bash", { command: "git push" }, "https://github.com/octo/repo/pull/new/topic"), undefined)
  const record = JSON.parse(creationRecord("Bash", { command: "gh pr create" }, `${"x".repeat(9_000)}\n${url}`)!)
  assert.deepEqual(record.urls, [url])
  assert.equal(record.tool, "Bash")
  assert.equal(record.output.length, 4_000)
})
