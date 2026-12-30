import assert from "node:assert/strict"
import { test } from "node:test"
import { readPullRequest } from "./github.ts"

const url = "https://github.com/octo/repo/pull/12"
const head = "a".repeat(40)
const comment = (id: number) => ({ id: "IC_x", url: `${url}#issuecomment-${id}`, body: "text" })
const check = (name: string, conclusion: string, completedAt = "now") =>
  ({ __typename: "CheckRun", workflowName: "gate", name, conclusion, completedAt,
    detailsUrl: "https://github.com/octo/repo/actions/runs/7/job/34" })
const fixture = {
  title: "A test\nPR", state: "OPEN", isDraft: true, createdAt: "2026-12-30T08:00:00Z", headRefOid: head,
  comments: [comment(1)],
  reviews: [
    { id: "PRR_3", state: "PENDING", submittedAt: null, body: "pending" },
    { id: "PRR_4", state: "COMMENTED", submittedAt: "now", body: "" },
    { id: "PRR_5", state: "CHANGES_REQUESTED", submittedAt: "now", body: "review text" },
  ],
  statusCheckRollup: [
    check("lint", "FAILURE"), check("test", "SUCCESS"), check("slow", "", "0001-01-01T00:00:00Z"),
    { __typename: "StatusContext", context: "deploy", state: "ERROR", startedAt: "now" },
    { __typename: "StatusContext", context: "docs", state: "PENDING", startedAt: "now" },
  ],
}
const answer = (changes: object = {}) => async () => JSON.stringify({ ...fixture, ...changes })

test("one gh command reads the state, the reviews and the failed checks", async () => {
  const commands: string[][] = []
  const result = await readPullRequest(url, undefined, async args => {
    commands.push(args)
    return JSON.stringify(fixture)
  })
  assert.deepEqual(commands, [["pr", "view", url, "--json",
    "title,state,isDraft,createdAt,headRefOid,comments,reviews,statusCheckRollup"]])
  assert.deepEqual(result, {
    pullRequest: { url, title: "A test PR", state: "draft" },
    createdAt: Date.parse("2026-12-30T08:00:00Z"),
    events: [
      { id: "comment:1", kind: "review" },
      // Inline comments arrive as a review without a body.
      { id: "review:PRR_4", kind: "review" },
      { id: "review:PRR_5", kind: "review" },
      { id: `check:${head}:gate/lint:now`, kind: "ci", name: "gate/lint", jobID: "34" },
      { id: `check:${head}:deploy:now`, kind: "ci", name: "deploy" },
    ],
    incomplete: false,
  })
})

test("a login that cannot read checks still gets the state and the reviews", async () => {
  const result = await readPullRequest(url, undefined, async args => {
    if (args.at(-1)!.includes("statusCheckRollup")) throw new Error("Resource not accessible by integration")
    return JSON.stringify({ ...fixture, statusCheckRollup: undefined })
  })
  assert.equal(result.incomplete, true)
  assert.equal(result.pullRequest.state, "draft")
  assert.deepEqual(result.events.map(({ kind }) => kind), ["review", "review", "review"])
})

test("maps all PR states", async () => {
  for (const [state, isDraft, expected] of [
    ["OPEN", false, "open"], ["CLOSED", true, "abandoned"], ["MERGED", false, "merged"],
  ] as const) {
    const { pullRequest } = await readPullRequest(url, undefined, answer({ state, isDraft }))
    assert.equal(pullRequest.state, expected)
  }
})

test("a pull request without checks has none that failed", async () => {
  const { events } = await readPullRequest(url, undefined, answer({ statusCheckRollup: null, comments: [], reviews: [] }))
  assert.deepEqual(events, [])
})

test("a check name is one short line, also without a workflow", async () => {
  const { events } = await readPullRequest(url, undefined, answer({ comments: [], reviews: [], statusCheckRollup: [
    { ...check(`lint\n${"x".repeat(200)}`, "FAILURE"), workflowName: "" },
  ] }))
  assert.deepEqual(events.map(event => event.kind === "ci" && event.name), [`lint ${"x".repeat(75)}`])
})

test("only a GitHub Actions job has a log", async () => {
  const { events } = await readPullRequest(url, undefined, answer({ comments: [], reviews: [], statusCheckRollup: [
    { ...check("scan", "FAILURE"), detailsUrl: "https://elsewhere.test/actions/runs/7/job/34" },
    { ...check("odd", "FAILURE"), detailsUrl: "https://github.com/octo/repo/actions/runs/7/job/34/../../x" },
  ] }))
  assert.deepEqual(events.map(event => "jobID" in event), [false, false])
})

test("rejects a bad reference before invoking gh, and an answer that is no pull request", async () => {
  await assert.rejects(readPullRequest("https://elsewhere.test/pr/12", undefined,
    async () => assert.fail("gh must not be invoked")), /Invalid GitHub pull request URL/)
  await assert.rejects(readPullRequest(url, undefined, answer({ state: "ODD" })), /Invalid GitHub pull request details/)
})
