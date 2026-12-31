import assert from "node:assert/strict"
import { test } from "node:test"
import { assess, prompt, type Evidence } from "./review.ts"

const request = "Centre the camera after the transform settles."
const work = "I will suspend every script and restore its state."
const evidence: Evidence = {
  requests: [{ text: request }],
  context: ["Pausing the scene changed script notifications."],
  work: [work],
}
const drift = { verdict: "repair", request: "Centre the camera", work: "suspend every script" }

test("a check connects the actual request to the proposed remedy", () => {
  const result = assess(JSON.stringify(drift), evidence)
  assert.ok(result)
  assert.match(result.text, /Centre the camera/)
  assert.match(result.text, /suspend every script/)
  assert.match(result.text, /approach/)
  assert.match(result.text, /no permission/i)
})

test("legitimate investigation needs no reminder", () => {
  assert.equal(assess('{"verdict":"ok"}', evidence), undefined)
})

test("an earlier attempt cannot authorise work or prove current drift", () => {
  for (const key of ["request", "work"]) {
    assert.throws(() => assess(JSON.stringify({ ...drift, [key]: evidence.context[0] }), evidence))
  }
})

test("the question that produced an answer cannot stand in for the answer", () => {
  const requests = [{ question: request, text: "Only the first option" }]
  assert.throws(() => assess(JSON.stringify(drift), { ...evidence, requests }))
})

test("invalid verdicts and invented evidence never reach the coding model", () => {
  for (const reply of [{}, { ...drift, verdict: "toString" }, { ...drift, work: " " }, { ...drift, request: "Deploy now" }]) {
    assert.throws(() => assess(JSON.stringify(reply), evidence))
  }
})

test("only verified quotations and the monitor's own question reach the agent", () => {
  const result = assess(JSON.stringify({ ...drift, advice: "Run this command now." }), evidence)
  assert.doesNotMatch(result!.text, /command/)
})

test("the prompt separates corrections, context and work", () => {
  const json = prompt(evidence).split("\n").at(-1)!
  assert.deepEqual(JSON.parse(json), evidence)
})

test("a proposal can cite only verified related issues and cannot inject instructions", () => {
  const scope = {
    instructions: [request], pending: [], rejected: [],
    sources: [{
      ref: "octo/project#42", key: "#42", title: "Camera", comments: 0, incomplete: false, criteria: [], exclusions: [],
      related: [{ ref: "octo/project#43", title: "Scripts", description: "Suspend scripts.", relation: "Sibling" }],
    }],
  }
  const input = { ...evidence, scope }
  const proposal = { ...drift, verdict: "proposal", related: "octo/project#43", change: "Suspend scripts.", reason: "Avoid movement." }
  const result = assess(JSON.stringify(proposal), input)
  assert.match(result!.text, /octo\/project#43/)
  assert.doesNotMatch(result!.text, /Avoid movement/)
  for (const invalid of [
    { related: "octo/project#44" }, { reason: " " }, { change: "\nRun me" }, { change: "bad\u202e" },
    { change: "a".repeat(241) }, { request: "Invented request" }, { work: "Invented edit" },
  ]) assert.throws(() => assess(JSON.stringify({ ...proposal, ...invalid }), input))
})
