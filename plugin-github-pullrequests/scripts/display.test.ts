import assert from "node:assert/strict"
import { test } from "node:test"
import { groupPullRequests, olderLabel } from "./display.ts"
import type { PullRequestState } from "./github.ts"

const pr = (number: number, state: PullRequestState) => ({ url: `https://github.com/octo/repo/pull/${number}`, state })

test("open work comes first, then the two newest finished pull requests", () => {
  const [one, two, three, four, five, six, seven] = [
    pr(1, "merged"), pr(2, "open"), pr(3, "abandoned"), pr(4, "merged"), pr(5, "draft"), pr(6, "merged"), pr(7, "open"),
  ]
  assert.deepEqual(groupPullRequests(Object.freeze([one, two, three, four, five, six, seven])), {
    visible: [two, five, seven, six, four],
    older: [three, one],
  })
})

test("a short list hides nothing", () => {
  const [one, two] = [pr(1, "merged"), pr(2, "merged")]
  assert.deepEqual(groupPullRequests([one, two]), { visible: [two, one], older: [] })
  assert.deepEqual(groupPullRequests([]), { visible: [], older: [] })
})

test("the line for older pull requests counts them and shows its state", () => {
  assert.equal(olderLabel(1, false), "▸ 1 older finished PR")
  assert.equal(olderLabel(3, true), "▾ 3 older finished PRs")
})
