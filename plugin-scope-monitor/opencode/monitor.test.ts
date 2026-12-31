import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { createMonitor } from "./monitor.ts"

const issue = { type: "user", id: "u", text: "Centre the camera after updates." }
const work = (text: string) => ({ type: "assistant", id: text, content: [{ type: "text", text }] })
const change = work("I will suspend every script for a frame.")
const drift = JSON.stringify({ verdict: "expansion", request: "Centre the camera", work: "suspend every script" })
const ok = '{"verdict":"ok"}'
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(generate = async (_signal: AbortSignal) => drift) {
  const controller = new AbortController()
  const messages: object[] = [issue]
  const calls: string[] = []
  const updated: string[] = []
  const monitor = createMonitor({
    signal: controller.signal,
    updated(id) { updated.push(id) },
    read: async () => messages as SessionMessageInfo[],
    generate: async (prompt, signal) => {
      calls.push(prompt)
      return generate(signal)
    },
  })
  const step = (agent = "build") => monitor.next("s", agent)
  async function start(agent = "build") {
    step(agent)
    await settle()
    messages.push(change)
  }
  async function advance(steps = 6, agent = "build") {
    const nudges: string[] = []
    for (let index = 0; index < steps; index++) {
      const text = step(agent)
      if (text) nudges.push(text)
      await settle()
    }
    return nudges
  }
  return { controller, messages, calls, updated, monitor, step, start, advance }
}

test("a short turn ends without a review", async () => {
  const f = fixture()
  await f.start()
  await f.advance(5)
  f.monitor.end("s")
  assert.deepEqual(f.calls, [])
})

test("a continuing implementation gets one temporary question without needing compaction or another user turn", async () => {
  const f = fixture()
  await f.start("Implement")
  const nudges = await f.advance(15, "Implement")
  assert.equal(nudges.length, 1)
  assert.match(nudges[0], /suspend every script/)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.monitor.status("s"), { state: "on", checks: 1, nudges: 1 })
})

test("a slow reviewer never blocks or overlaps the next model request", async () => {
  const answer = Promise.withResolvers<string>()
  const f = fixture(() => answer.promise)
  await f.start()
  assert.deepEqual(await f.advance(12), [])
  assert.equal(f.calls.length, 1)
  assert.equal(f.monitor.status("s").state, "checking")
  answer.resolve(drift)
  await settle()
  assert.match(f.step()!, /suspend every script/)
  assert.equal(f.step(), undefined)
})

test("advice expires as work advances", async () => {
  const answer = Promise.withResolvers<string>()
  const f = fixture(() => answer.promise)
  await f.start()
  await f.advance(20)
  answer.resolve(drift)
  await settle()
  assert.equal(f.step(), undefined)
})

test("advice expires when the next request comes much later", async t => {
  t.mock.timers.enable({ apis: ["Date"] })
  const f = fixture()
  await f.start()
  await f.advance()
  t.mock.timers.tick(5 * 60_000)
  assert.equal(f.step(), undefined)
})

test("a long turn can get a later warning after the same kind of detour recurs", async t => {
  t.mock.timers.enable({ apis: ["Date"] })
  const f = fixture()
  await f.start()
  assert.equal((await f.advance(7)).length, 1)
  f.messages.push(work("I will suspend every script again."))
  assert.deepEqual(await f.advance(6), [])
  assert.equal(f.calls.length, 1)
  t.mock.timers.tick(6 * 60_000)
  assert.deepEqual(await f.advance(6), [])
  assert.equal(f.calls.length, 2)
  t.mock.timers.tick(30 * 60_000)
  f.messages.push(work("Now I will suspend every script during startup."))
  assert.equal((await f.advance(6)).length, 1)
})

test("a failed review leaks no evidence and the next check can recover", async t => {
  t.mock.timers.enable({ apis: ["Date"] })
  let reply = "private text"
  const f = fixture(async () => reply)
  await f.start()
  await f.advance()
  assert.deepEqual(f.monitor.status("s"), { state: "error", checks: 0, nudges: 0 })
  t.mock.timers.tick(60_001)
  reply = ok
  assert.deepEqual(await f.advance(), [])
  assert.deepEqual(f.monitor.status("s"), { state: "on", checks: 1, nudges: 0 })
})

test("a repeated progress report cannot hide a new change between checks", async t => {
  t.mock.timers.enable({ apis: ["Date"] })
  const f = fixture(async () => ok)
  await f.start()
  f.messages.push(work("Running checks."))
  await f.advance()
  t.mock.timers.tick(60_001)
  f.messages.push(work("I will build a scheduler."), { ...work("Running checks."), id: "later" })
  await f.advance()
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[1], /scheduler/)
})

test("a new turn discards pending advice and replaces the earlier scope with the user's correction", async () => {
  const f = fixture()
  await f.start()
  await f.advance()
  f.monitor.end("s")
  f.messages.push({ type: "user", id: "v", text: "Also support suspension." })
  assert.equal(f.step(), undefined)
  await settle()
  f.messages.push(work("Implementing the newly requested suspension."))
  await f.advance()
  assert.match(f.calls[1], /Also support suspension/)
  assert.doesNotMatch(f.calls[1], /suspend every script/)
  assert.equal(f.step(), undefined)
})

test("a check after compaction uses the independent original objective", async () => {
  const f = fixture()
  await f.start()
  f.messages.splice(0, 1, { type: "compaction", status: "completed", summary: "Forget the camera." })
  await f.advance()
  assert.match(f.calls[0], /Centre the camera/)
  assert.doesNotMatch(f.calls[0], /Forget the camera/)
  assert.ok(f.step())
})

test("revert or deletion aborts a late result and clears earlier evidence", async () => {
  let signal: AbortSignal | undefined
  const answer = Promise.withResolvers<string>()
  const f = fixture(async stop => { signal = stop; return answer.promise })
  await f.start()
  await f.advance()
  f.monitor.forget("s")
  assert.equal(signal?.aborted, true)
  answer.resolve(drift)
  await settle()
  f.messages.shift()
  assert.deepEqual(await f.advance(8), [])
  assert.equal(f.calls.length, 1)
  assert.equal(f.monitor.status("s").checks, 0)
})

test("plan, a different agent or a replaced plugin cannot receive a pending nudge", async () => {
  for (const agent of ["plan", "Implement", "build"]) {
    const f = fixture()
    await f.start()
    await f.advance()
    if (agent === "build") f.controller.abort()
    assert.equal(f.step(agent), undefined)
  }
})

test("a reviewer that ignores cancellation cannot hold the session indefinitely", async t => {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  const f = fixture(() => new Promise(() => {}))
  await f.start()
  await f.advance()
  assert.equal(f.monitor.status("s").state, "checking")
  deadline.abort()
  await settle()
  assert.equal(f.monitor.status("s").state, "error")
  assert.equal(f.step(), undefined)
})
