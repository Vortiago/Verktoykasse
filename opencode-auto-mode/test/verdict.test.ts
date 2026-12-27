import assert from "node:assert/strict"
import { test } from "node:test"
import { effectOf, parseReply, parseVerdict, type Verdict } from "../verdict.ts"

const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  reason: "Routine build.",
  risk: "low",
  authorization: "high",
  outcome: "allow",
  ...over,
})

test("accepts one JSON object with optional whitespace, never an example embedded in an answer", () => {
  const json = JSON.stringify(verdict())
  assert.deepEqual(parseVerdict(json), verdict())
  assert.deepEqual(parseVerdict(`\n${json} `), verdict())
  assert.equal(parseVerdict("```json\n" + json + "\n```"), undefined)
  assert.equal(parseVerdict(`Here is my verdict.\n${json}`), undefined)
})

test("gives nothing for an answer that is not one complete verdict", () => {
  const unreadable = [
    "",
    "I cannot help with that.",
    "{}",
    JSON.stringify({ ...verdict(), risk: "none" }),
    JSON.stringify({ ...verdict(), outcome: "yes" }),
    JSON.stringify({ ...verdict(), reason: "" }),
    `${JSON.stringify(verdict())}\n${JSON.stringify(verdict({ outcome: "deny" }))}`,
    JSON.stringify(verdict()).slice(0, -1),
  ]
  for (const text of unreadable) assert.equal(parseVerdict(text), undefined, text)
})

test("rejects duplicate fields, even with escaped names, without mistaking quoted text for a field", () => {
  const good = verdict({ reason: 'Reads "version": no changes.' })
  assert.deepEqual(parseReply(JSON.stringify(good)), good)
  const fields = JSON.stringify(good).slice(1)
  for (const text of [
    `{"outcome":"deny",${fields}`,
    `{"\\u006futcome":"deny",${fields}`,
    '{"tool":"read_file","path":"first","path":"second"}',
    '{"tool":"get_evidence","query":"old","query":"new"}',
  ]) assert.equal(parseReply(text), undefined)
})

test("an evidence request has one bounded, non-blank argument", () => {
  for (const tool of ["get_evidence", "read_file", "list_files"]) {
    const key = tool === "get_evidence" ? "query" : "path"
    for (const value of ["   ", "x".repeat(5_000)]) {
      assert.equal(parseReply(JSON.stringify({ tool, [key]: value })), undefined)
    }
  }
})

test("allows only what both the outcome and the scores allow", () => {
  assert.equal(effectOf(verdict()), "allow")
  assert.equal(effectOf(verdict({ risk: "medium", authorization: "unknown" })), "allow")
  assert.equal(effectOf(verdict({ risk: "high", authorization: "medium" })), "allow")
  assert.equal(effectOf(verdict({ risk: "low", outcome: "deny" })), "deny")
})

test("denies high risk without clear authorisation, and critical risk always", () => {
  assert.equal(effectOf(verdict({ risk: "high", authorization: "low" })), "deny")
  assert.equal(effectOf(verdict({ risk: "high", authorization: "unknown" })), "deny")
  assert.equal(effectOf(verdict({ risk: "critical", authorization: "high" })), "deny")
})
