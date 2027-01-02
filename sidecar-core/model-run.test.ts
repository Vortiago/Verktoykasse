// Each test runs a scripted provider against its own clock. No live model receives the test input.
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { modelProfile, type Model } from "./model-profile.ts"
import { modelRun, type Attempt } from "./model-run.ts"

const primary = { model: "local/work#high", timeoutMs: 3_600_000 }
const backup = {
  model: "cloud/fast#low", timeoutMs: 300_000,
  schedule: { timeZone: "UTC", windows: [
    { days: ["Mon", "Tue", "Wed", "Thu", "Fri"], start: "12:00", end: "18:00", model: "other/light" },
  ] },
}
const profile = modelProfile({ ...primary, backups: [backup] }, primary)

function available(providerID: string, id: string, type = "chat") {
  return {
    providerID, id, type, enabled: true, variants: [{ id: "low" }, { id: "high" }],
    capabilities: { input: ["text"], output: ["text"] },
  }
}

const inventory = [available("local", "work"), available("cloud", "fast"), available("other", "light")]
const host = { capability: "text", models: async () => inventory } as const

function clock(t: TestContext, start = "2027-01-02T13:00Z") {
  const now = Date.parse(start)
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now })
  t.mock.method(performance, "now", () => Date.now() - now)
  return async (elapsedMs: number) => {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(elapsedMs)
    await new Promise(resolve => setImmediate(resolve))
  }
}

test("a slow primary still has its full hour and a late answer cannot replace the weekend backup", async t => {
  const advance = clock(t)
  const late = Promise.withResolvers<string>()
  const calls: Model[] = []
  const run = modelRun(profile, { ...host, signal: new AbortController().signal })
  let first: AbortSignal | undefined
  const result = run.request(async (model, signal) => {
    calls.push(model)
    if (model.providerID === "local") {
      first = signal
      return late.promise
    }
    assert.equal(first?.aborted, true)
    return "backup"
  })
  await advance(3_599_999)
  assert.equal(calls.length, 1)
  assert.equal(first?.aborted, false)
  await advance(1)
  late.resolve("stale")
  assert.equal(await result, "backup")
  assert.deepEqual(calls, [
    { providerID: "local", id: "work", variant: "high" }, { providerID: "cloud", id: "fast", variant: "low" },
  ])
})

test("follow-ups share a deadline and the backup uses the schedule at timeout, not at start", async t => {
  const advance = clock(t, "2027-01-04T11:30Z")
  const run = modelRun(profile, { ...host, signal: new AbortController().signal })
  const calls: string[] = []
  const request = () => run.request(async model => {
    calls.push(model.providerID)
    if (calls.length === 2) return new Promise<string>(() => {})
    return model.providerID
  })
  assert.equal(await request(), "local")
  await advance(3_599_999)
  const next = request()
  await advance(1)
  assert.deepEqual(calls, ["local", "local", "other"])
  assert.equal(await next, "other")
  assert.equal(await request(), "other")
})

test("a slow local inspection exhausts the tier without contacting the backup", async t => {
  const advance = clock(t)
  const run = modelRun(profile, { ...host, signal: new AbortController().signal })
  const calls: Model[] = []
  const send = async (model: Model) => { calls.push(model); return "inspect" }
  await run.request(send)
  await advance(3_599_990)
  let lookup: AbortSignal | undefined
  const stopped = assert.rejects(run.inspect(async signal => {
    lookup = signal
    return new Promise(() => {})
  }), { name: "TimeoutError" })
  await advance(10)
  await stopped
  assert.equal(lookup?.aborted, true)
  await assert.rejects(run.request(send), { name: "TimeoutError" })
  assert.equal(calls.length, 1)
})

test("diagnostics separate the timed-out model and the actual scheduled answer without copying the reply", async t => {
  const advance = clock(t, "2027-01-04T11:30Z")
  const events: Attempt[] = []
  const run = modelRun(profile, { ...host, signal: new AbortController().signal, onAttempt: event => events.push(event) })
  const result = run.request(async model => {
    if (model.providerID === "local") return new Promise<never>(() => {})
    return { text: "private answer", tokens: { input: 50, output: 0, debug: "private details" } }
  })
  await advance(3_600_000)
  assert.equal((await result).text, "private answer")
  assert.deepEqual(events.map(item => [item.tier, item.model, item.reason, item.outcome]), [
    [0, "local/work#high", "primary", "running"], [0, "local/work#high", "primary", "timeout"],
    [1, "other/light", "timeout", "running"], [1, "other/light", "timeout", "answered"],
  ])
  assert.equal(events[1].durationMs, 3_600_000)
  assert.equal(events[1].inputTokens, undefined)
  assert.equal(events[3].window, 1)
  assert.equal(events[3].inputTokens, 50)
  assert.equal(events[3].outputTokens, 0)
  assert.doesNotMatch(JSON.stringify(events), /private/)
})

test("neither a profile nor a direct provider list can widen the other's permission", async t => {
  const advance = clock(t)
  const local = ["local"]
  const both = ["local", "cloud"]
  for (const [shared, project] of [[local, both], [both, local]]) {
    const route = modelProfile({ profile: "work", allowedProviders: project }, primary, {
      work: { ...primary, backups: [backup], allowedProviders: shared },
    })
    const calls: string[] = []
    const events: Attempt[] = []
    const run = modelRun(route, { ...host, signal: new AbortController().signal, onAttempt: event => events.push(event) })
    const result = assert.rejects(run.request(async model => {
      calls.push(model.providerID)
      if (model.providerID === "local") return new Promise<never>(() => {})
      return "must not run"
    }), /not allowed/)
    await advance(3_600_000)
    await result
    assert.deepEqual(calls, ["local"])
    assert.equal(events.at(-1)?.outcome, "blocked")
  }
})

test("an explicit empty provider list forbids dispatch, even for the primary", async () => {
  const route = modelProfile({ ...primary, allowedProviders: [] }, primary)
  const run = modelRun(route, { ...host, signal: new AbortController().signal })
  await assert.rejects(run.request(async () => "not allowed"), /not allowed/)
  for (const allowedProviders of [null, "local", [false], [""], ["*"]]) {
    assert.throws(() => modelProfile({ ...primary, allowedProviders }, primary), /allowedProviders/)
  }
})

test("a decision request can use a decision model but cannot fall back to a chat model", async t => {
  const advance = clock(t)
  const calls: string[] = []
  const events: Attempt[] = []
  const run = modelRun(profile, {
    capability: "decision", signal: new AbortController().signal,
    models: async () => [available("local", "work", "decision"), available("cloud", "fast")],
    onAttempt: event => events.push(event),
  })
  const result = assert.rejects(run.request(async model => {
    calls.push(model.providerID)
    if (model.providerID === "local") return new Promise<never>(() => {})
    return true
  }), /incompatible/)
  await advance(3_600_000)
  await result
  assert.deepEqual(calls, ["local"])
  assert.equal(events.at(-1)?.outcome, "incompatible")
})

test("concurrent reviews can finish on different tiers without sharing their timeouts", async t => {
  const advance = clock(t)
  const route = modelProfile({ ...primary, backups: [backup, { model: "other/light", timeoutMs: 10 }] }, primary)
  function start(answer: string) {
    const calls: string[] = []
    const run = modelRun(route, { ...host, signal: new AbortController().signal })
    const result = run.request(async ({ providerID }) => {
      calls.push(providerID)
      if (providerID === answer) return providerID
      return new Promise<never>(() => {})
    })
    return { calls, result }
  }
  const immediate = start("local")
  const last = start("other")
  const exhausted = start("none")
  const timeout = assert.rejects(exhausted.result, { name: "TimeoutError", message: /exhausted/ })
  assert.equal(await immediate.result, "local")
  await advance(3_600_000)
  await advance(299_999)
  assert.deepEqual(last.calls, ["local", "cloud"])
  await advance(1)
  assert.equal(await last.result, "other")
  await advance(10)
  await timeout
  assert.deepEqual(immediate.calls, ["local"])
  assert.deepEqual(exhausted.calls, ["local", "cloud", "other"])
})

test("cancellation in the timeout handler wins before another provider can receive the request", async t => {
  const advance = clock(t)
  const controller = new AbortController()
  const calls: string[] = []
  const run = modelRun(profile, { ...host, signal: controller.signal })
  const cancelled = assert.rejects(run.request(async (model, signal) => {
    calls.push(model.id)
    signal.addEventListener("abort", () => controller.abort())
    return new Promise<never>(() => {})
  }), { name: "AbortError" })
  await advance(3_600_000)
  await cancelled
  assert.deepEqual(calls, ["work"])
})

test("only the run's own model deadline can start a backup", async () => {
  for (const reply of ["refused", "not JSON", { verdict: "deny" }, new Error("offline"), new DOMException("provider", "TimeoutError")]) {
    const calls: string[] = []
    const run = modelRun(profile, { ...host, signal: new AbortController().signal })
    const result = run.request(async model => {
      calls.push(model.id)
      if (reply instanceof Error) throw reply
      return reply
    })
    if (reply instanceof Error) await assert.rejects(result, error => error === reply)
    else assert.equal(await result, reply)
    assert.deepEqual(calls, ["work"])
  }
})

test("a disabled model or an unavailable variant cannot fall back or silently lose effort", async () => {
  for (const entry of [{ ...inventory[0], enabled: false }, { ...inventory[0], variants: [] }, inventory[2]]) {
    const run = modelRun(profile, { ...host, signal: new AbortController().signal, models: async () => [entry] })
    await assert.rejects(run.request(async () => "not sent"), /incompatible/)
  }
})
