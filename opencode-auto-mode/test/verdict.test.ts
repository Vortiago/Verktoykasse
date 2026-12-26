import assert from "node:assert/strict"
import { test } from "node:test"
import { effectOf, parseVerdict, type Verdict } from "../verdict.ts"

const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  reason: "Routine build.",
  risk: "low",
  authorization: "high",
  outcome: "allow",
  ...over,
})

test("parses a verdict, with or without a code fence or text around it", () => {
  const json = JSON.stringify(verdict())
  assert.deepEqual(parseVerdict(json), verdict())
  assert.deepEqual(parseVerdict("```json\n" + json + "\n```"), verdict())
  assert.deepEqual(parseVerdict(`Here is my verdict.\n${json}`), verdict())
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
