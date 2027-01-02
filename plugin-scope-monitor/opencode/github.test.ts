import assert from "node:assert/strict"
import { test } from "node:test"
import { issueReferences, readIssue } from "./github.ts"

const repository = "octo/project"
const root = `repos/${repository}/issues`
const signal = new AbortController().signal
const issue = (number: number, title: string) => ({
  number, title, html_url: `https://github.com/${repository}/issues/${number}`, body: "", comments: 0,
})

test("a user reference reads the full issue and all pages of comments without a coding agent tool call", async () => {
  const [ref] = issueReferences("Implement #42.")
  const body = "a".repeat(6_000) + "Keep the public API." + "b".repeat(6_000)
  const result = await readIssue(ref, async (path, pages) => {
    if (path === "repos/{owner}/{repo}/issues/42") {
      return { ...issue(42, "Camera"), body, comments: 2 }
    }
    assert.equal(path, `${root}/42/comments`)
    assert.equal(pages, true)
    return [[{ body: "Preserve all images." }], [{ body: "Exclude scripts." }]]
  }, signal)
  assert.equal(result?.ref, "octo/project#42")
  assert.equal(result?.body, body)
  assert.deepEqual(result?.comments, ["Preserve all images.", "Exclude scripts."])
})

test("parents, sibling tickets, dependencies and references stay separate from the primary issue", async () => {
  const [ref] = issueReferences("Implement https://github.com/Octo/project/issues/42")
  const routes: Record<string, unknown> = {
    [`${root}/42`]: {
      ...issue(42, "Camera"), parent_issue_url: `https://api.github.com/${root}/1`,
      issue_dependencies_summary: { blocked_by: 1, blocking: 1 },
      body: "Compare #45 and #46. Leave `#47` and other/project#99 alone.",
    },
    [`${root}/1`]: issue(1, "All rendering work"),
    [`${root}/1/sub_issues`]: [[issue(42, "Camera"), { ...issue(43, "Scripts"), body: "Suspend all scripts." }]],
    [`${root}/42/dependencies/blocked_by`]: [[issue(41, "Transforms")]],
    [`${root}/42/dependencies/blocking`]: [[issue(44, "Lighting")]],
    [`${root}/45`]: issue(45, "Other rendering work"),
    [`${root}/46`]: { ...issue(46, "Past work"), pull_request: {} },
  }
  const calls: string[] = []
  const result = await readIssue(ref, async path => { calls.push(path); return routes[path] }, signal)
  assert.deepEqual(calls.sort(), Object.keys(routes).sort())
  assert.deepEqual(result?.related.map(item => `${item.relation}: ${item.ref}`).sort(), [
    "Parent: octo/project#1", "Sibling: octo/project#43", "Blocked by: octo/project#41",
    "Blocks: octo/project#44", "Reference: octo/project#45",
  ].sort())
  assert.equal(result?.related.find(item => item.relation === "Sibling")?.description, "Suspend all scripts.")
})

test("text links fill in missing GitHub relationships and never trigger recursive or cross-repository reads", async () => {
  const routes: Record<string, unknown> = {
    [`${root}/42`]: { ...issue(42, "Camera"), body: "Part of #1\nBlocked by: #40", comments: 1 },
    [`${root}/42/comments`]: [[{ body: "Follow up in #44. See also other/repo#10." }]],
    [`${root}/1`]: { ...issue(1, "Project"), body: "- [x] #42\n- [ ] #43" },
    [`${root}/1/sub_issues`]: [[]],
    [`${root}/40`]: issue(40, "Transforms"),
    [`${root}/43`]: { ...issue(43, "Scripts"), body: "See #45." },
    [`${root}/44`]: issue(44, "Other issue"),
  }
  const calls: string[] = []
  const [ref] = issueReferences("Implement octo/project#42")
  const result = await readIssue(ref, async path => { calls.push(path); return routes[path] }, signal)
  assert.deepEqual(calls.sort(), Object.keys(routes).sort())
  assert.equal(result?.related.find(item => item.ref.endsWith("#43"))?.relation, "Sibling")
  assert.equal(result?.related.find(item => item.ref.endsWith("#40"))?.relation, "Blocked by")
})

test("skip examples and pull requests and remove private material before interpreting issue text", async () => {
  const refs = issueReferences("Implement #42. PR #41 fixed `#40`. See https://github.com/octo/project/pull/39.")
  assert.deepEqual(refs.map(ref => ref.number), [42])
  const body = "Keep images.\n-----BEGIN PRIVATE KEY-----\nsample material\n-----END PRIVATE KEY-----\npassword=sample\nEnd."
  const found = await readIssue(refs[0], async () => ({ ...issue(42, "Camera"), body }), signal)
  assert.doesNotMatch(found!.body, /sample|PRIVATE KEY/)
  assert.match(found!.body, /End\./)
})
