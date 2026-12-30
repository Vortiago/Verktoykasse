import assert from "node:assert/strict"
import { test } from "node:test"
import { pullRequestRef, resultLinks } from "./links.ts"

const url = "https://github.com/octo/repo/pull/12"

test("extracts and normalizes only GitHub pull request links", () => {
  assert.deepEqual(resultLinks(`(https://github.com/Octo/Repo/pull/12)
https://api.github.com/repos/octo/repo/pulls/12
https://github.com/octo/repo/issues/13
https://github.com/octo/repo/pull/14/files
https://elsewhere.test/?next=https://github.com/octo/repo/pull/15
https://github.com.evil.test/octo/repo/pull/16`), [url])
  assert.equal(pullRequestRef("https://github.com/octo/../pull/1"), undefined)
  assert.equal(pullRequestRef("https://github.com/octo/repo/pull/01"), undefined)
})

test("a long list of links is a search result, so it names no creation", () => {
  const list = (length: number) => Array.from({ length }, (_, index) => `https://github.com/octo/repo/pull/${index + 1}`).join("\n")
  assert.equal(resultLinks(list(10)).length, 10)
  assert.deepEqual(resultLinks(list(11)), [])
})
