// The model can ask for evidence. Only a finding tied to an added line can reach the primary agent.
import assert from "node:assert/strict"
import { test } from "node:test"
import { optionsFor } from "../options.ts"
import { review, type Generate, type Lookup } from "../reviewer.ts"

const model = { providerID: "local", id: "team/model", variant: "high" }
const path = "src/time.ts"
const quote = "const unused = 1"
const finding = { path, line: 2, quote, rule: "Dead code", reason: "Nothing reads unused.", fix: "Remove it." }

function change(count = 10) {
  const lines = Array.from({ length: count }, (_, i) => i === 0 ? quote : `show(${i})`)
  return {
    added: Object.fromEntries(lines.map((line, i) => [i + 2, line])),
    excerpt: lines.map((line, i) => `+${i + 2} ${line}`).join("\n"),
    comments: [] as { line: number, length: number }[],
  }
}

function trial(...replies: unknown[]) {
  const calls: Parameters<Generate>[0][] = []
  const requests: Lookup[] = []
  const generate: Generate = async (input) => {
    calls.push(input)
    const reply = replies.shift()
    return { text: typeof reply === "string" ? reply : JSON.stringify(reply) }
  }
  const input = {
    ...optionsFor({}), model, generate, signal: new AbortController().signal,
    models: async () => [{
      ...model, enabled: true, variants: [{ id: "high" }], capabilities: { input: ["text"], output: ["text"] },
    }],
    changes: { [path]: change() },
    lookup: async (request: Lookup) => {
      requests.push(request)
      return "caller.ts:4: show(delay)"
    },
  }
  return { input, calls, requests }
}

test("session is the default and an override chooses its own variant", () => {
  assert.equal(optionsFor({}).model, undefined)
  assert.equal(optionsFor({ model: "session" }).model, undefined)
  assert.deepEqual(optionsFor({ model: "provider/model-1.2-fast#low" }).model,
    { providerID: "provider", id: "model-1.2-fast", variant: "low" })
  assert.deepEqual(optionsFor({ model: "provider/model#low" }).model,
    { providerID: "provider", id: "model", variant: "low" })
  assert.deepEqual(optionsFor({ model: "local/team/model" }).model, { providerID: "local", id: "team/model" })
  for (const value of [true, {}, "", "missing", "a/b#", "a/#low", "a/b#x#y", "a/ b"]) {
    assert.throws(() => optionsFor({ model: value }), /model/)
  }
  for (const timeoutMs of [null, 0, "5", 1.5, Infinity]) assert.throws(() => optionsFor({ timeoutMs }), /timeoutMs/)
})

test("review history needs an explicit boolean opt-in", () => {
  assert.equal(optionsFor({}).history, false)
  assert.equal(optionsFor({ history: false }).history, false)
  assert.equal(optionsFor({ history: true }).history, true)
  for (const history of ["true", "false", 1, null, {}]) assert.throws(() => optionsFor({ history }), /history/)
})

test("a misspelt restriction in direct reviewer options stops setup before dispatch", () => {
  assert.throws(() => optionsFor({ model: "provider/model", allowedProvider: ["local"] }), /allowedProviders/)
})

test("the reviewer gets the rules and added lines, and can search before it asks for a range", async () => {
  const search = { symbol: "show" }
  const file = { path: "caller.ts", start: 1, end: 300 }
  const { input, calls, requests } = trial({ lookups: [search] }, { lookups: [file] }, { findings: [finding] })
  assert.deepEqual(await review(input), { state: "findings", findings: [finding] })
  assert.deepEqual(requests, [search, { ...file, end: 80 }])
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.deepEqual(call.model, model)
    assert.match(call.prompt, /Before you finish/)
    assert.ok(call.prompt.includes("+2 " + quote))
  }
  assert.match(calls[1].prompt, /show\(delay\)/)
  assert.match(calls[2].prompt, /caller\.ts/)
})

test("nine lines cost no call, and a measured long comment still reaches Build", async () => {
  const { input, calls } = trial()
  input.changes[path] = change(9)
  assert.deepEqual(await review(input), { state: "local", findings: [] })
  input.changes[path].comments.push({ line: 3, length: 5 })
  const { findings: reports } = await review(input)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].line, 3)
  assert.match(reports[0].reason, /5 lines/)
  assert.equal(calls.length, 0)
})

test("the ten lines can come from two files and a clean review stays silent", async () => {
  const { input, calls } = trial({ findings: [] })
  const result = await review({ ...input, changes: { [path]: change(4), "two.ts": change(6) } })
  assert.deepEqual(result, { state: "clean", findings: [] })
  assert.equal(calls.length, 1)
})

test("wrong paths, old lines, invented quotes and duplicate findings cannot wake Build twice", async () => {
  const invalid = [{ ...finding, path: "else.ts" }, { ...finding, line: 1 }, { ...finding, quote: "made up" }]
  const { input } = trial({ findings: [...invalid, finding, finding] })
  assert.deepEqual(await review(input), { state: "partial", findings: [finding] })
})

test("a partial verdict keeps verified findings and cannot claim a complete check", async () => {
  const { input } = trial({ findings: [{ ...finding, line: 1 }, finding] }, { findings: [] })
  assert.deepEqual(await review(input), { state: "partial", findings: [finding] })
  input.changes[path].excerpt += "x".repeat(100_001)
  assert.deepEqual(await review(input), { state: "partial", findings: [] })
})

test("a visible string resembling a line marker cannot verify a truncated addition", async () => {
  const { input } = trial({ findings: [{ ...finding, line: 12 }] })
  input.changes[path].added[12] = quote
  input.changes[path].excerpt = `+1 show("+12 ${quote}")\n+2 ${"x".repeat(100_000)}\n+12 ${quote}`
  assert.deepEqual(await review(input), { state: "invalid", findings: [] })
})

test("the plugin never follows a malformed reply or a fourth lookup", async () => {
  const search = { symbol: "delay" }
  for (const reply of [
    "not JSON", null, { findings: "good" }, { lookups: [search], findings: [finding] },
    { lookups: [{ symbol: ".*" }] }, { lookups: [{ path: "x", start: -1, end: 4 }] },
    { findings: [{ ...finding, reason: "a\nb" }] }, { lookups: Array(4).fill(search) },
  ]) {
    const { input, requests } = trial(reply)
    assert.deepEqual(await review(input), { state: "invalid", findings: [] })
    assert.deepEqual(requests, [])
  }
  const { input, requests, calls } = trial({ lookups: [search, search, search] }, { lookups: [search] })
  assert.deepEqual(await review(input), { state: "invalid", findings: [] })
  assert.equal(requests.length, 3)
  assert.equal(calls.length, 2)
})

test("timeout and invalid model output keep the measured result", async () => {
  const { input } = trial("invalid")
  input.changes[path].comments.push({ line: 5, length: 7 })
  const { state, findings } = await review(input)
  assert.equal(state, "invalid")
  assert.equal(findings[0].line, 5)
  const stuck: Generate = () => new Promise(() => {})
  const { profile } = optionsFor({ timeoutMs: 10 })
  assert.deepEqual(await review({ ...input, generate: stuck, profile }), { state: "timeout", findings })
})

test("a cancelled review stops before the first provider request", async () => {
  const { input, calls } = trial({ findings: [finding] })
  assert.deepEqual(await review({ ...input, signal: AbortSignal.abort() }), { state: "cancelled", findings: [] })
  assert.equal(calls.length, 0)
})

test("the model deadline also cancels a lookup in progress", async () => {
  const { input, calls } = trial({ lookups: [{ symbol: "delay" }] })
  let lookupSignal: AbortSignal | undefined
  await review({
    ...input, profile: optionsFor({ timeoutMs: 15 }).profile,
    lookup: (_, signal) => {
      lookupSignal = signal
      return new Promise(() => {})
    },
  })
  assert.equal(lookupSignal?.aborted, true)
  assert.equal(calls.length, 1)
})
