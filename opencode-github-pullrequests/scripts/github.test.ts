import assert from "node:assert/strict"
import { test } from "node:test"
import { readPullRequest, type GitHubCommand } from "./github.ts"

const url = "https://github.com/octo/repo/pull/12"
const head = "a".repeat(40)
const base = "repos/octo/repo"
const pull = `${base}/pulls/12`
const commit = `${base}/commits/${head}`
const fixture: Record<string, unknown> = {
  [pull]: { state: "open", draft: true, merged: false, title: "A test\nPR", head: { sha: head } },
  [`${pull}/comments`]: [[{ id: 1 }], [{ id: 2 }]],
  [`${base}/issues/12/comments`]: [[{ id: 1 }]],
  [`${pull}/reviews`]: [[
    { id: 3, state: "PENDING", body: "pending" },
    { id: 4, state: "APPROVED", submitted_at: "now" },
    { id: 5, state: "CHANGES_REQUESTED", submitted_at: "now" },
    { id: 6, state: "COMMENTED", submitted_at: "now", body: "review text" },
  ]],
  [`${commit}/check-runs`]: [{ check_runs: [
    { id: 7, conclusion: "failure", completed_at: "now" },
    { id: 8, conclusion: "success", completed_at: "now" },
    { id: 9, conclusion: null, completed_at: null },
  ] }],
  [`${commit}/status`]: [{ statuses: [{ id: 10, state: "error" }, { id: 11, state: "pending" }] }],
}

function fakeGitHub(responses: Record<string, unknown>): GitHubCommand {
  return async args => {
    const endpoint = args.at(-1)!
    const [path] = endpoint.split("?")
    assert.deepEqual(args, path === pull
      ? ["api", "--hostname", "github.com", pull]
      : ["api", "--hostname", "github.com", "--paginate", "--slurp", `${path}?per_page=100`])
    if (!(path in responses)) throw new Error(`Missing fixture: ${path}`)
    return JSON.stringify(responses[path])
  }
}

test("reads paginated reviews and failed checks for the PR head", async () => {
  const result = await readPullRequest(url, undefined, fakeGitHub(fixture))
  assert.deepEqual(result, {
    pullRequest: { url, title: "A test PR", state: "draft" },
    events: [
      { id: "inline:1", kind: "review" },
      { id: "inline:2", kind: "review" },
      { id: "comment:1", kind: "review" },
      { id: "review:5", kind: "review" },
      { id: "review:6", kind: "review" },
      { id: `check:${head}:7:now`, kind: "ci" },
      { id: `status:${head}:10`, kind: "ci" },
    ],
    incomplete: false,
  })
})

test("maps all PR states and keeps healthy sources when another endpoint fails", async () => {
  for (const [state, draft, merged, expected] of [
    ["open", false, false, "open"],
    ["closed", true, false, "abandoned"],
    ["closed", false, true, "merged"],
  ] as const) {
    const previous = fixture[pull] as object
    const responses: Record<string, unknown> = { ...fixture, [pull]: { ...previous, state, draft, merged } }
    delete responses[`${pull}/reviews`]
    const result = await readPullRequest(url, undefined, fakeGitHub(responses))
    assert.equal(result.pullRequest.state, expected)
    assert.equal(result.incomplete, true)
    assert.deepEqual(result.events.map(event => event.kind), ["review", "review", "review", "ci", "ci"])
  }
})

test("rejects bad references before invoking gh", async () => {
  await assert.rejects(readPullRequest("https://elsewhere.test/pr/12", undefined,
    async () => assert.fail("gh must not be invoked")), /Invalid GitHub pull request URL/)
})
