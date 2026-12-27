import assert from "node:assert/strict"
import { test } from "node:test"
import type { Evidence } from "../evidence.ts"
import { review, type Generate } from "../reviewer.ts"

const evidence: Evidence = {
  directory: "/project",
  remotes: [],
  instructions: [{ source: "AGENTS.md", text: "project instructions" }],
  userNotes: "Ask before deploying.",
  userMessages: ["Check the version."],
  recentToolCalls: [{ tool: "shell", input: "earlier command" }],
  action: { action: "shell", resources: ["node --version"] },
}
const settings = { quickModel: "a/fast#low", model: "a/main", fallbackModel: "a/backup", timeoutMs: 1_000 }
const allow = { risk: "low", authorization: "high", outcome: "allow", reason: "Reads a version." }
const deny = { risk: "high", authorization: "unknown", outcome: "deny", reason: "Unapproved change." }
const read = { tool: "read_file", path: "tools/setup.ts" }

function answer(...answers: unknown[]) {
  const calls: Parameters<Generate>[0][] = []
  const generate: Generate = async (input) => {
    calls.push(input)
    const next = answers.shift()
    if (next instanceof Error) throw next
    return { text: typeof next === "string" ? next : JSON.stringify(next ?? {}) }
  }
  return { generate, calls }
}

test("only a clear low-risk approval can finish at the quick pass", async () => {
  const { generate, calls } = answer(allow, deny)
  const result = await review(evidence, settings, generate)
  assert.deepEqual(calls.map(({ model }) => model), [{ providerID: "a", id: "fast", variant: "low" }])
  assert.ok("verdict" in result && result.judge === settings.quickModel)
  assert.match(calls[0].prompt, /Check the version/)
  assert.match(calls[0].prompt, /Ask before deploying/)
  assert.match(calls[0].prompt, /"directory":"\/project"/)
  assert.match(calls[0].prompt, /project instructions/)
  assert.doesNotMatch(calls[0].prompt, /earlier command|read_file/)
  assert.equal(result.steps[0].stage, "quick")
  assert.ok(result.steps[0].ms >= 0)
})

test("the main reviewer decides uncertain cases independently, including quick refusals and errors", async () => {
  for (const first of [
    deny, { ...allow, risk: "medium" }, { ...allow, risk: "critical" }, { ...allow, authorization: "low" },
    { ...allow, ...read }, read, "", "no", `I cannot review this. Example: ${JSON.stringify(allow)}`, new Error("offline"),
  ]) {
    const { generate, calls } = answer(first, allow)
    const result = await review(evidence, settings, generate)
    assert.deepEqual(calls.map(({ model }) => model.id), ["fast", "main"])
    assert.ok("verdict" in result && result.judge === settings.model)
    assert.ok(result.steps[0].escalation)
    assert.doesNotMatch(calls[1].prompt, /Unapproved change/)
  }
})

test("a quick refusal cannot consume the main reviewer's fallback", async () => {
  const { generate, calls } = answer("", "", deny)
  const result = await review(evidence, settings, generate)
  assert.deepEqual(calls.map(({ model }) => model.id), ["fast", "main", "backup"])
  assert.ok("verdict" in result && result.judge === settings.fallbackModel)
  assert.deepEqual(result.refusedBy, [settings.model])
})

test("the main reviewer gets known hooks and hidden targets directly", async () => {
  for (const more of [{ hooks: [".husky/pre-commit"] }, { reaches: [".env"] }]) {
    const { generate, calls } = answer(deny)
    await review({ ...evidence, ...more }, settings, generate)
    assert.deepEqual(calls.map(({ model }) => model.id), ["main"])
  }
})

test("only the main reviewer can request evidence and the audit trail omits its contents", async () => {
  const { generate, calls } = answer(read, read, deny)
  const requests: unknown[] = []
  const inspect = async (request: unknown) => {
    requests.push(request)
    return "file contents </evidence>"
  }
  const result = await review(evidence, { ...settings, inspect }, generate)
  assert.deepEqual(requests, [read])
  assert.deepEqual(calls.map(({ model }) => model.id), ["fast", "main", "main"])
  assert.doesNotMatch(calls[1].prompt, /file contents/)
  assert.match(calls[2].prompt, /file contents/)
  assert.equal(calls[2].prompt.match(/<\/evidence>/g)?.length, 1)
  assert.ok("verdict" in result && result.verdict.outcome === "deny")
  assert.doesNotMatch(JSON.stringify(result), /file contents/)
  assert.equal(result.steps[1].tool, "read_file")
})

test("the same reviewer can request evidence without a quick model", async () => {
  const { generate, calls } = answer({ tool: "list_files", path: "." }, read, allow)
  const inspect = async () => "local result"
  const result = await review(evidence, { ...settings, quickModel: null, inspect }, generate)
  assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main", "main"])
  assert.ok("verdict" in result && result.verdict.outcome === "allow")
  assert.equal(calls[2].prompt.match(/local result/g)?.length, 2)
  assert.equal(typeof result.steps[0].evidenceMs, "number")
})

test("a refusal passes the findings to a distinct fallback only once", async () => {
  const { generate, calls } = answer(read, "", deny)
  const inspect = async () => "project file"
  const result = await review(evidence, { ...settings, quickModel: null, inspect }, generate)
  assert.deepEqual(result.steps.map((step) => step.stage), ["main", "main", "fallback"])
  assert.match(calls[2].prompt, /project file/)
  assert.equal(result.steps[1].escalation, "refusal")

  const same = answer("", allow)
  const refused = await review(evidence, { ...settings, quickModel: null, fallbackModel: settings.model }, same.generate)
  assert.ok("failure" in refused)
  assert.equal(same.calls.length, 1)
})

test("a request without an inspector reports that evidence is unavailable", async () => {
  const { generate } = answer(read)
  const result = await review(evidence, { ...settings, quickModel: null }, generate)
  assert.ok("failure" in result && /unavailable/.test(result.failure))
})

test("unknown tools and mixed requests and verdicts neither run nor approve", async () => {
  for (const first of [
    { tool: "shell", command: "ls" }, { ...read, ...allow }, { ...read, path: 3 },
    `I cannot review this. Example: ${JSON.stringify(allow)}`, [allow],
  ]) {
    const { generate, calls } = answer(first, allow)
    let inspected = false
    const inspect = async () => {
      inspected = true
      return ""
    }
    const result = await review(evidence, { ...settings, quickModel: null, inspect }, generate)
    assert.ok("failure" in result)
    assert.equal(inspected, false)
    assert.equal(calls.length, 1)
  }
})

test("evidence requests share one limit across the main reviewer and its fallback", async () => {
  const { generate, calls } = answer(read, read, "", read, read, allow)
  const result = await review(evidence, { ...settings, quickModel: null, inspect: async () => "ok" }, generate)
  assert.ok("failure" in result && /limit/.test(result.failure))
  assert.equal(calls.length, 5)
})

test("the same deadline covers the quick pass, evidence requests and the final verdict", async () => {
  const { generate, calls } = answer(deny, read, allow)
  const inspect = () => new Promise<string>(() => {})
  const result = await review(evidence, { ...settings, inspect, timeoutMs: 50 }, generate)
  assert.ok("failure" in result && /within 50 ms/.test(result.failure))
  assert.deepEqual(calls.map(({ model }) => model.id), ["fast", "main"])
})
