import assert from "node:assert/strict"
import { test } from "node:test"
import { effectOf, parseReply, type Verdict } from "../verdict.ts"

const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  reason: "Routine build.",
  risk: "low",
  authorization: "high",
  outcome: "allow",
  ...over,
})

test("accepts one JSON object with optional whitespace, never an example embedded in an answer", () => {
  const json = JSON.stringify(verdict())
  assert.deepEqual(parseReply(json), verdict())
  assert.deepEqual(parseReply(`\n${json} `), verdict())
  assert.equal(parseReply("```json\n" + json + "\n```"), undefined)
  assert.equal(parseReply(`Here is my verdict.\n${json}`), undefined)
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
  for (const text of unreadable) assert.equal(parseReply(text), undefined, text)
})

test("rejects duplicate fields, even with escaped names, without mistaking quoted text for a field", () => {
  const good = verdict({ reason: 'Reads "version": no changes.' })
  assert.deepEqual(parseReply(JSON.stringify(good)), good)
  const fields = JSON.stringify(good).slice(1)
  for (const text of [
    `{"outcome":"deny",${fields}`,
    `{"\\u006futcome":"deny",${fields}`,
    '{"tool":"read_file","path":"first","path":"second"}',
    '{"tool":"read_file","paths":["first"],"paths":["second"]}',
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

test("only a single file read can select a passage by literal text", () => {
  const request = { tool: "read_file", path: "AGENTS.md", query: "test:reference" }
  assert.deepEqual(parseReply(JSON.stringify(request)), request)
  for (const invalid of [
    { ...request, query: " " }, { ...request, query: "x".repeat(513) }, { ...request, query: 42 },
    { ...request, tool: "list_files" }, { ...request, outcome: "allow" }, { ...request, paths: ["other"] },
    { tool: "read_file", paths: ["AGENTS.md"], query: "test:reference" },
  ]) assert.equal(parseReply(JSON.stringify(invalid)), undefined)
})

test("only read_file accepts a batch of up to five distinct, bounded paths", () => {
  const request = { tool: "read_file", paths: ["a", "b", "c", "d", "e"] }
  for (let count = 1; count <= 5; count++) {
    const batch = { ...request, paths: request.paths.slice(0, count) }
    assert.deepEqual(parseReply(JSON.stringify(batch)), batch)
  }
  for (const paths of [
    [], [...request.paths, "f"], ["a", "b", "c", "d", "a"], ["a", " "], ["a", "x".repeat(513)], [1], [["a"]], "a",
  ]) {
    assert.equal(parseReply(JSON.stringify({ ...request, paths })), undefined)
  }
  for (const extra of [{ tool: "list_files" }, { tool: "get_evidence" }, { path: "other" }, verdict()]) {
    assert.equal(parseReply(JSON.stringify({ ...request, ...extra })), undefined)
  }
})

test("only a positive integer can identify a previous input, with no second argument", () => {
  const request = { tool: "get_evidence", inputRef: 1 }
  assert.deepEqual(parseReply(JSON.stringify(request)), request)
  for (const inputRef of [0, -1, 1.5, 1e20, "1", true, null, [1]]) {
    assert.equal(parseReply(JSON.stringify({ ...request, inputRef })), undefined)
  }
  assert.equal(parseReply(JSON.stringify({ ...request, query: "other" })), undefined)
  assert.equal(parseReply('{"tool":"get_evidence","inputRef":1,"inputRef":2}'), undefined)
  assert.equal(parseReply('{"tool":"read_file","inputRef":1}'), undefined)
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
