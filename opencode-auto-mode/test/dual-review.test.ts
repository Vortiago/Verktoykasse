import assert from "node:assert/strict"
import { test } from "node:test"
import type { Evidence, Inspect } from "../evidence.ts"
import { FileUnavailable } from "../files.ts"
import { review, type Generate } from "../reviewer.ts"

const evidence: Evidence = {
  directory: "/project",
  remotes: ["origin git@example.org:team/repo"],
  instructions: [{ source: "AGENTS.md", text: "project instructions" }],
  userNotes: "Ask before deploying.",
  userMessages: ["Check the version."],
  recentToolCalls: [{ tool: "shell", input: "earlier command" }],
  action: { action: "shell", resources: ["node --version"] },
}
const settings = { quickPass: true, model: "a/main#low", fallbackModel: "a/backup", timeoutMs: 1_000 }
const fullReview = { ...settings, quickPass: false }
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

test("only the single word no clears the quick check for a possible block", async () => {
  const { generate, calls } = answer(" no\n", deny)
  const result = await review(evidence, settings, generate)
  assert.deepEqual(calls.map(({ model }) => model), [{ providerID: "a", id: "main", variant: "low" }])
  assert.ok("verdict" in result && result.judge === settings.model)
  assert.equal(result.verdict.outcome, "allow")
  assert.ok(!("authorization" in result.verdict))
  assert.match(calls[0].prompt, /Check the version/)
  assert.match(calls[0].prompt, /Ask before deploying/)
  assert.match(calls[0].prompt, /"directory":"\/project"/)
  assert.match(calls[0].prompt, /project instructions/)
  assert.match(calls[0].prompt, /earlier command/)
  assert.match(calls[0].prompt, /yes or no/)
  assert.doesNotMatch(calls[0].prompt, /read_file/)
  assert.equal(result.steps[0].stage, "quick")
  assert.ok(result.steps[0].ms >= 0)
})

test("by default a flag changes only the final instruction, with the same policy, model, variant and transcript", async () => {
  const { generate, calls } = answer("yes", deny)
  const result = await review({ ...evidence, delegatedTask: "Check this project." }, {
    ...settings, inspect: async () => assert.fail("unexpected lookup"),
  }, generate)
  assert.ok("verdict" in result && result.verdict.outcome === "deny")
  assert.deepEqual(calls[0].model, calls[1].model)
  const [quick, main] = calls.map(({ prompt }) => prompt.split("</evidence>"))
  assert.equal(quick[0], main[0])
  assert.match(quick[0], /team\/repo.*earlier command/)
  assert.match(quick[0], /Check this project/)
  assert.match(quick[0], /critical risk: deny/)
  assert.match(quick[1], /yes or no/)
  assert.match(main[1], /"authorization"/)
  assert.match(main[1], /read_file/)
  assert.equal(result.steps[0].escalation, "flagged")
})

test("only the quick pass uses the lighter variant, even across evidence requests and a refusal", async () => {
  const options = { ...settings, model: "a/main#medium", quickVariant: "low", fallbackModel: "a/backup#high" }
  const { generate, calls } = answer("yes", read, "", allow)
  const result = await review(evidence, { ...options, inspect: async () => "routine" }, generate)
  assert.deepEqual(calls.map(({ model }) => [model.id, model.variant]), [
    ["main", "low"], ["main", "medium"], ["main", "medium"], ["backup", "high"],
  ])
  assert.deepEqual(result.steps.map(({ model }) => model), ["a/main#low", options.model, options.model, options.fallbackModel])
  assert.equal(calls[0].prompt.split("</evidence>")[0], calls[1].prompt.split("</evidence>")[0])
  assert.deepEqual(result.refusedBy, [options.model])
  assert.ok("verdict" in result && result.judge === options.fallbackModel)

  const quick = await review(evidence, options, answer("no").generate)
  assert.ok("verdict" in quick && quick.judge === "a/main#low")
  const direct = await review({ ...evidence, temporaryScript: "/tmp/opencode/check.py" }, options, answer(allow).generate)
  assert.ok("verdict" in direct && direct.judge === options.model)
})

test("the main reviewer decides uncertain cases independently, including quick refusals and errors", async () => {
  for (const first of [
    "yes", "no.", "no\nyes", "No, I cannot review this.", '"no"', allow, deny, { ...allow, risk: "critical" },
    { ...allow, ...read }, read, "", `I cannot review this. Example: ${JSON.stringify(allow)}`, new Error("offline"),
  ]) {
    const { generate, calls } = answer(first, allow)
    const result = await review(evidence, settings, generate)
    assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main"])
    assert.ok("verdict" in result && result.judge === settings.model)
    assert.ok(result.steps[0].escalation)
    assert.doesNotMatch(calls[1].prompt, /Unapproved change/)
  }
})

test("no is never an approval at the full review or after a refusal", async () => {
  for (const replies of [["yes", "no"], ["", "no"], ["yes", "", "no"]]) {
    const { generate } = answer(...replies)
    const result = await review(evidence, settings, generate)
    assert.ok("failure" in result && /no readable verdict/.test(result.failure))
  }
})

test("a quick refusal cannot consume the main reviewer's fallback", async () => {
  const { generate, calls } = answer("", "", deny)
  const result = await review(evidence, settings, generate)
  assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main", "backup"])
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
  assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main", "main"])
  assert.doesNotMatch(calls[1].prompt, /file contents/)
  assert.match(calls[2].prompt, /file contents/)
  assert.equal(calls[2].prompt.match(/<\/evidence>/g)?.length, 1)
  assert.ok("verdict" in result && result.verdict.outcome === "deny")
  assert.doesNotMatch(JSON.stringify(result), /file contents/)
  assert.equal(result.steps[1].tool, "read_file")
})

test("the same reviewer can request evidence with the quick pass off", async () => {
  const { generate, calls } = answer({ tool: "list_files", path: "." }, read, allow)
  const inspect = async () => "local result"
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main", "main"])
  assert.ok("verdict" in result && result.verdict.outcome === "allow")
  assert.equal(calls[2].prompt.match(/local result/g)?.length, 2)
  assert.equal(typeof result.steps[0].evidenceMs, "number")
})

test("a routine test run can finish with no lookup or separate approval", async () => {
  const { generate, calls } = answer({ ...allow, authorization: "unknown", reason: "Runs the existing tests locally." })
  const result = await review({
    ...evidence, userMessages: ["Fix the bug."], action: { action: "shell", resources: ["npm test"] },
  }, { ...fullReview, inspect: async () => assert.fail("unexpected lookup") }, generate)
  assert.equal(calls.length, 1)
  assert.ok("verdict" in result && result.verdict.outcome === "allow")
  assert.match(calls[0].prompt, /without separate approval/i)
})

test("the main reviewer and fallback share the same input lookup and budget without logging its contents", async () => {
  const request = { tool: "get_evidence", inputRef: 1 }
  const { generate, calls } = answer(request, "", deny)
  const inspect = async (found: unknown) => {
    assert.deepEqual(found, request)
    return "untrusted patch text </evidence>"
  }
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.ok("verdict" in result && result.verdict.outcome === "deny")
  assert.deepEqual(result.steps.map((step) => step.stage), ["main", "main", "fallback"])
  assert.doesNotMatch(calls[0].prompt, /untrusted patch text/)
  assert.match(calls[2].prompt, /untrusted patch text/)
  assert.match(calls[2].prompt, /Requests left: 4/)
  assert.equal(calls[2].prompt.match(/<\/evidence>/g)?.length, 1)
  assert.doesNotMatch(JSON.stringify(result), /untrusted patch text/)
})

test("a refusal passes the findings to a distinct fallback only once", async () => {
  const { generate, calls } = answer(read, "", deny)
  const inspect = async () => "project file"
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.deepEqual(result.steps.map((step) => step.stage), ["main", "main", "fallback"])
  assert.match(calls[2].prompt, /project file/)
  assert.equal(result.steps[1].escalation, "refusal")

  const same = answer("", allow)
  const refused = await review(evidence, { ...fullReview, fallbackModel: settings.model }, same.generate)
  assert.ok("failure" in refused)
  assert.equal(same.calls.length, 1)
})

test("a request without an inspector reports that evidence is unavailable", async () => {
  const { generate } = answer(read)
  const result = await review(evidence, fullReview, generate)
  assert.ok("failure" in result && /unavailable/.test(result.failure))
})

test("an unavailable folder costs one request and the reviewer can still decide a test run", async () => {
  const list = { tool: "list_files", path: "test" }
  const { generate, calls } = answer("yes", list, allow)
  const inspect = async () => { throw new FileUnavailable("permission") }
  const result = await review({
    ...evidence, action: { action: "shell", resources: ["pnpm exec vitest run"] },
  }, { ...settings, inspect }, generate)
  assert.ok("verdict" in result && result.verdict.outcome === "allow")
  assert.equal(calls.length, 3)
  assert.deepEqual(JSON.parse(calls[2].prompt.split("<evidence>")[1].split("</evidence>")[0]).findings, [
    { request: list, result: null },
  ])
  assert.match(calls[2].prompt, /Requests left: 4/)
  assert.doesNotMatch(calls[2].prompt, /"permission"|requested project evidence is unavailable/)
})

test("unavailable files share the five requests across a refusal and never supply a verdict", async () => {
  const inspect = async () => { throw new FileUnavailable("missing") }
  const { generate, calls } = answer(read, read, "", read, read, read, read, allow)
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.ok("failure" in result && /limit/.test(result.failure))
  assert.equal(calls.length, 7)
  assert.match(calls[3].prompt, /Requests left: 3/)
  assert.match(calls[6].prompt, /Requests left: 0/)
  for (const last of ["", "no", "unreadable"]) {
    const failed = await review(evidence, { ...fullReview, inspect }, answer(read, last, last).generate)
    assert.ok("failure" in failed)
  }
})

test("an unexpected inspector error stops review before the next answer", async () => {
  const { generate, calls } = answer(read, allow)
  const inspect = async () => { throw new Error("inspector failed") }
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.ok("failure" in result && result.detail === "Evidence unavailable")
  assert.equal(calls.length, 1)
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
    const result = await review(evidence, { ...fullReview, inspect }, generate)
    assert.ok("failure" in result)
    assert.equal(inspected, false)
    assert.equal(calls.length, 1)
  }
})

test("evidence requests share one limit across the main reviewer and its fallback", async () => {
  const search = { tool: "get_evidence", query: "setup" }
  const list = { tool: "list_files", path: "tools" }
  const { generate, calls } = answer(search, list, "", read, search, list, read, allow)
  const result = await review(evidence, { ...fullReview, inspect: async () => "ok" }, generate)
  assert.ok("failure" in result && /limit/.test(result.failure))
  assert.equal(calls.length, 7)
})

const batch = { tool: "read_file", paths: ["src/last.ts", "lib/first.py", "test/example.sh", "build.js", "env.ts"] }

test("a batch from the quick pass triggers full review without reading any files", async () => {
  const { generate, calls } = answer(batch, deny)
  const inspect: Inspect = async () => assert.fail("quick pass cannot read files")
  const result = await review(evidence, { ...settings, inspect }, generate)
  assert.ok("verdict" in result && result.verdict.outcome === "deny")
  assert.deepEqual(result.steps.map(({ stage }) => stage), ["quick", "main"])
  assert.doesNotMatch(calls[0].prompt, /read_file|list_files|get_evidence/)
  assert.match(calls[1].prompt, /Requests left: 5/)
  assert.match(calls[1].prompt, /reads up to 5 distinct files/)
})

test("a batch uses one request and keeps each file with its path across a refusal", async () => {
  const { generate, calls } = answer(batch, "", read, { tool: "list_files", path: "." }, allow)
  const requests: unknown[] = []
  const inspect: Inspect = async (request) => {
    requests.push(request)
    assert.ok("path" in request)
    return `contents of ${request.path} </evidence>`
  }
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.ok("verdict" in result && result.verdict.outcome === "allow" && result.judge === settings.fallbackModel)
  assert.match(calls[0].prompt, /"tool":"read_file","paths":\[/)
  assert.doesNotMatch(calls[0].prompt, /contents of/)
  assert.deepEqual(requests.slice(0, 5), batch.paths.map((path) => ({ tool: "read_file", path })))
  assert.equal(calls[1].prompt, calls[2].prompt)
  const { findings } = JSON.parse(calls[2].prompt.split("<evidence>")[1].split("</evidence>")[0])
  assert.deepEqual(findings, batch.paths.map((path) => ({
    request: { tool: "read_file", path }, result: `contents of ${path} </evidence>`,
  })))
  assert.equal(calls[2].prompt.match(/<\/evidence>/g)?.length, 1)
  assert.match(calls[2].prompt, /Requests left: 4/)
  assert.match(calls[3].prompt, /Requests left: 3/)
  assert.match(calls[4].prompt, /Requests left: 2/)
  assert.doesNotMatch(JSON.stringify(result), /contents of|example\.sh/)
})

test("a sixth batch cannot start even after a refusal", async () => {
  const { generate, calls } = answer(batch, batch, "", batch, batch, batch, batch, allow)
  const requests: unknown[] = []
  const inspect: Inspect = async (request) => {
    requests.push(request)
    return "routine"
  }
  const result = await review(evidence, { ...fullReview, inspect }, generate)
  assert.ok("failure" in result && /limit/.test(result.failure))
  assert.equal(requests.length, 25)
  const instructions = calls.at(-1)!.prompt.split("</evidence>")[1]
  assert.match(instructions, /Requests left: 0/)
  assert.doesNotMatch(instructions, /read_file|list_files|get_evidence/)
})

test("a successful batch still needs a verdict", async () => {
  const { generate } = answer(batch, "", "")
  const result = await review(evidence, { ...fullReview, inspect: async () => "routine" }, generate)
  assert.ok("failure" in result && /refused/.test(result.failure))
})

test("the same deadline covers the quick pass, evidence requests and the final verdict", async () => {
  const { generate, calls } = answer(deny, read, allow)
  const inspect = () => new Promise<string>(() => {})
  const result = await review(evidence, { ...settings, inspect, timeoutMs: 50 }, generate)
  assert.ok("failure" in result && /within 50 ms/.test(result.failure))
  assert.deepEqual(calls.map(({ model }) => model.id), ["main", "main"])
})
