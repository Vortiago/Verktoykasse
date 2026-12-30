import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { REMINDER_METADATA } from "./messages.ts"
import { groupTasks } from "../jobs/tasklist/display.js"
import type { WireList } from "./rpc.ts"
import { createFileStore } from "../sidecar-core/file-store.js"

// The plugin finds its state under the home directory when it loads, so the home moves first.
const home = mkdtempSync(join(tmpdir(), "tasklist-sidecar-"))
process.env.HOME = home
process.env.USERPROFILE = home
const { default: plugin } = await import("./index.ts")
const store = createFileStore(join(home, ".opencode", "tasklist-sidecar"))
after(() => rmSync(home, { recursive: true }))

type Hook = (event: object) => unknown

/** Loads the plugin into a fake OpenCode that knows one session with one open task. */
async function loadPlugin(sessionID: string, options: object = {}) {
  const task = { id: "1", subject: "Fix the login bug", status: "pending", source: "user" }
  store.save(sessionID, { seen: [], data: { list: { tasks: [task], nextID: 2 }, isWaitingOnUser: false } })

  const hooks = new Map<string, Hook>()
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  let methods: Record<string, (input: object, request: { signal: AbortSignal }) => Promise<object>> = {}
  const caller = new AbortController()
  const looks: string[] = []
  const reminders: string[] = []
  const updates: object[] = []
  const messages: object[] = [{ id: "m1", type: "user", text: "Fix the login bug", time: { created: 1 } }]
  const session = {
    id: sessionID, title: "Login work", agent: "build", outcome: "succeeded", location: { directory: "/work" },
    time: { created: 1, updated: 3, busy: 2, idle: 3 },
  }
  let reply = async () => '{"changes":[],"waiting":"nobody","review":[{"id":"1","state":"open","nudge":true}]}'
  const context = {
    options,
    experimental: {
      generate: {
        text: async ({ prompt }: { prompt: string }, _options: { signal: AbortSignal }) => {
          looks.push(prompt)
          return { text: await reply() }
        },
      },
    },
    location: { directory: "/work" },
    rpc: {
      register: async (_contract: unknown, handlers: typeof methods) => {
        methods = handlers
        return { events: { emit: async (type: string, data: object) => void updates.push({ type, data }) } }
      },
    },
    session: {
      hook: async (name: string, hook: Hook) => void hooks.set(name, hook),
      get: async ({ sessionID: id }: { sessionID: string }) =>
        id === sessionID ? session : { ...session, id, parentID: sessionID },
      list: async ({ parentID }: { parentID: string | null }) => ({ data: parentID === null ? [session] : [] }),
      prompt: async ({ text, delivery, metadata }: { text: string, delivery: string, metadata: object }) => {
        assert.equal(delivery, "queue")
        assert.deepEqual(metadata, REMINDER_METADATA)
        reminders.push(text)
      },
      context: async () => messages,
    },
    event: { subscribe: () => stream.readable },
  }
  await plugin.setup(context as unknown as Context)

  return {
    looks,
    reminders,
    updates,
    messages,
    generate: context.experimental.generate,
    api: context.session,
    session,
    respondWith(answer: object) {
      reply = async () => JSON.stringify(answer)
    },
    waitForBackground() {
      const previous = reply
      reply = async () => {
        reply = previous
        return '{"changes":[],"waiting":"background","review":[{"id":"1","state":"open","nudge":false}]}'
      }
    },
    delayReply(wait: Promise<void>) {
      const answer = reply
      reply = async () => {
        await wait
        return answer()
      }
    },
    delayLookup(id: string, wait: Promise<void>) {
      const get = context.session.get
      context.session.get = async (input) => {
        if (input.sessionID === id) await wait
        return get(input)
      }
    },
    idle: (background: object[] = []) => hooks.get("experimental.idle")?.({ sessionID, background }),
    list: () => methods.list({ sessionID }, caller) as Promise<WireList>,
    refresh: (id = sessionID, request = caller) => methods.refresh({ sessionID: id }, request),
    sendOpen: (id = sessionID, request = caller) => methods.sendOpen({ sessionID: id }, request) as Promise<{ count: number }>,
    runHook: async (name: string) => hooks.get(name)?.({ sessionID, system: [], messages: [] }),
    async emit(type: string, data: object = {}, event: object = {}) {
      const created = Date.now()
      const input = { sessionID, ...data }
      if (type === "session.execution.succeeded" && input.sessionID === sessionID) session.time.idle = created
      await writer.write({ type, created, data: input, ...event })
      await new Promise(setImmediate)
      await new Promise(setImmediate)
    },
    async callModel() {
      const request = { sessionID, system: [] as object[], messages: [{ role: "assistant", content: [] }] as object[] }
      await hooks.get("context")?.(request)
      return request
    },
  }
}

test("the compaction hook alone injects nothing", async () => {
  const opencode = await loadPlugin("hook-only")
  await opencode.runHook("compaction")
  const { system, messages } = await opencode.callModel()
  assert.equal(system.length, 0)
  assert.equal(messages.length, 1)
})

test("a finished compaction injects the list exactly once, as the last user message", async () => {
  const opencode = await loadPlugin("compacted")
  await opencode.emit("session.compaction.ended")
  const first = await opencode.callModel()
  assert.equal(first.system.length, 0)
  assert.equal(first.messages.length, 2)
  assert.match(JSON.stringify(first.messages[1]), /"role":"user".*#1 \[pending\] Fix the login bug/)
  assert.equal((await opencode.callModel()).messages.length, 1)
})

test("six separate requests keep the first completion under the heading across compaction", async () => {
  const opencode = await loadPlugin("history")
  opencode.respondWith({ changes: [{ op: "complete", id: "1", evidence: "Fix the login bug" }], waiting: "nobody" })
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  for (let i = 2; i <= 6; i++) {
    const text = `Check milestone ${i}`
    opencode.messages.push({ id: `m${i}`, type: "user", text })
    opencode.respondWith({ changes: [{ op: "add", subject: text, status: "completed", evidence: text }], waiting: "nobody" })
    await opencode.emit("session.inbox.delivered", { inboxID: `m${i}` })
    if (i === 3) {
      await opencode.emit("session.compaction.ended")
      opencode.messages.length = 0
      assert.match(JSON.stringify((await opencode.callModel()).messages), /#1 \[completed\].*#3 \[completed\]/)
    }
  }
  const { tasks } = await opencode.list()
  assert.deepEqual(tasks.map(task => task.id), ["1", "2", "3", "4", "5", "6"])
  const { visible, older } = groupTasks(tasks)
  assert.deepEqual(visible.map(task => task.id), ["6", "5", "4", "3", "2"])
  assert.deepEqual(older.map(task => task.id), ["1"])
  assert.match(opencode.looks.at(-1)!, /#1 \[completed\] Fix the login bug/)
  assert.deepEqual(opencode.reminders, [])
})

test("long sessions keep the full sidebar history and bound completed work in both model prompts", async () => {
  const opencode = await loadPlugin("long-history")
  const tasks = Array.from({ length: 103 }, (_, index) => {
    const task = { id: String(index + 1), subject: `Result ${index + 1}`, source: "user" }
    if (index === 2) return { ...task, status: "blocked" }
    if (index === 4) return { ...task, status: "waiting" }
    return { ...task, status: "completed", completionOrder: index === 0 ? 104 : index + 1 }
  })
  store.save(opencode.session.id, { seen: [], data: { list: { tasks, nextID: 104 } } })
  opencode.respondWith({ changes: [], waiting: "nobody" })
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  await opencode.emit("session.compaction.ended")
  const request = await opencode.callModel()
  for (const prompt of [opencode.looks[0], JSON.stringify(request.messages)]) {
    assert.equal(prompt.match(/\[completed\]/g)?.length, 100)
    assert.doesNotMatch(prompt, /#2 \[completed\]/)
    assert.match(prompt, /#1 \[completed\].*#3 \[blocked\].*#5 \[waiting\].*#103 \[completed\]/s)
  }
  assert.deepEqual((await opencode.list()).tasks, tasks)
})

test("a list without a problem has no problem field, because the contract allows only text there", async () => {
  const opencode = await loadPlugin("no-problem")
  assert.ok(!("problem" in (await opencode.list())))
})

test("Refresh finds a missed result in read history without replaying the request or prompting the agent", async () => {
  const app = await loadPlugin("refresh-history")
  const evidence = "The login fix passed all checks."
  const content = [evidence, ...Array(8).fill("x".repeat(4_000))].map(text => ({ type: "text", text }))
  app.messages.push({ id: "a", type: "assistant", time: { completed: 2 }, content })
  app.respondWith({ changes: [], waiting: "nobody" })
  await app.emit("session.execution.succeeded")
  assert.equal((await app.list()).tasks[0].status, "pending")
  assert.ok(!app.looks.at(-1)!.includes(evidence))
  const seen = store.load(app.session.id)!.seen

  app.respondWith({
    changes: [{ op: "complete", id: "1", evidence }], waiting: "nobody", review: [{ id: "1", state: "open", nudge: true }],
  })
  const before = app.looks.length
  await app.refresh()
  await new Promise(setImmediate)
  assert.equal(app.looks.length, before + 1)
  assert.ok(app.looks.at(-1)!.includes(evidence))
  assert.doesNotMatch(app.looks.at(-1)!, /"nudge"/)
  assert.equal((await app.list()).tasks[0].status, "completed")
  assert.deepEqual(store.load(app.session.id)!.seen, seen)
  assert.deepEqual(app.reminders, [])
})

test("Refresh sends one standalone prompt with the configured model and effort", async t => {
  const app = await loadPlugin("refresh-settings", { model: "provider/model", effort: "high" })
  const generate = t.mock.method(app.generate, "text")
  await app.refresh()
  await new Promise(setImmediate)
  assert.equal(generate.mock.callCount(), 1)
  assert.deepEqual(generate.mock.calls[0].arguments[0], {
    prompt: app.looks[0], model: { providerID: "provider", id: "model", variant: "high" },
  })
  assert.deepEqual(app.reminders, [])
})

test("Refresh keeps the saved list visible and combines overlapping requests across terminals", async () => {
  const app = await loadPlugin("refresh-overlap")
  const saved = await app.list()
  const wait = Promise.withResolvers<void>()
  app.delayReply(wait.promise)
  await Promise.all([app.refresh(), app.refresh()])
  await new Promise(setImmediate)
  assert.deepEqual(await app.list(), { ...saved, refreshing: true })
  assert.deepEqual(app.updates[0], { type: "updated", data: { sessionID: app.session.id } })
  wait.resolve()
  await new Promise(setImmediate)
  assert.equal(app.looks.length, 1)
  assert.deepEqual(await app.list(), saved)
  assert.ok(app.updates.length >= 2)
  assert.deepEqual(app.reminders, [])
})

test("a manual review can use a completed compaction summary as evidence but never as a new request", async () => {
  const app = await loadPlugin("refresh-summary")
  const evidence = "The login tests passed."
  app.messages.splice(0, 1, { id: "c", type: "compaction", status: "completed", summary: evidence })
  app.respondWith({
    changes: [{ op: "add", subject: "Write a new app", evidence }, { op: "complete", id: "1", evidence }],
    waiting: "nobody",
  })
  await app.emit("session.execution.succeeded")
  assert.equal(app.looks.length, 0)
  await app.refresh()
  await new Promise(setImmediate)
  assert.match(app.looks[0], /<already-processed>\n\[notice\]\nThe login tests passed\.\n<\/already-processed>/)
  assert.deepEqual(store.load(app.session.id)?.seen, [])
  assert.deepEqual((await app.list()).tasks.map(task => task.status), ["completed"])
})

test("the sidebar shows when an automatic look is still running and Send remains available", async () => {
  const app = await loadPlugin("automatic-progress")
  const wait = Promise.withResolvers<void>()
  app.delayReply(wait.promise)
  await app.emit("session.inbox.delivered", { inboxID: "m1" })
  assert.equal((await app.list()).updating, true)
  assert.equal((await app.sendOpen()).count, 1)
  wait.resolve()
  await new Promise(setImmediate)
  assert.ok(!(await app.list()).updating)
  assert.ok(app.updates.length >= 2)
})

test("a sent status request is never a new task and the agent's reply can close the item", async () => {
  const app = await loadPlugin("send-reply")
  await app.sendOpen()
  await app.emit("session.execution.started")
  app.messages.push({ id: "r", type: "user", text: app.reminders[0], metadata: REMINDER_METADATA })
  await app.emit("session.inbox.delivered", { inboxID: "r" })
  assert.deepEqual(app.looks, [])
  const evidence = "Login now works and the tests passed."
  app.messages.push({ id: "a", type: "assistant", time: { completed: 2 }, content: [{ type: "text", text: evidence }] })
  app.respondWith({ changes: [
    { op: "add", subject: "Give an update", evidence: "requested a status update" },
    { op: "complete", id: "1", evidence },
  ], waiting: "nobody" })
  await app.idle()
  await app.emit("session.execution.succeeded")
  assert.equal(app.looks.length, 1)
  assert.match(app.looks[0], /\[reminder\]\nThe user requested a status update/)
  assert.deepEqual((await app.list()).tasks.map(task => task.status), ["completed"])
  assert.equal(app.reminders.length, 1)
})

test("a late session lookup cannot send a prompt or start a review after a revert", async () => {
  const app = await loadPlugin("lookup-revert")
  const wait = Promise.withResolvers<void>()
  app.delayLookup(app.session.id, wait.promise)
  const refresh = app.refresh()
  const send = app.sendOpen()
  await app.emit("session.revert.committed")
  wait.resolve()
  await Promise.all([refresh, send])
  assert.deepEqual(app.looks, [])
  assert.deepEqual(app.reminders, [])
})

test("cancelling a stalled lookup releases both actions before the lookup returns", async () => {
  const app = await loadPlugin("cancel-lookup")
  const wait = Promise.withResolvers<void>()
  const caller = new AbortController()
  const get = app.api.get
  app.delayLookup(app.session.id, wait.promise)
  const actions = Promise.all([app.refresh(undefined, caller), app.sendOpen(undefined, caller)])
  caller.abort()
  const finished = await Promise.race([actions, new Promise(resolve => setImmediate(resolve))])
  assert.deepEqual(finished, [{}, { count: 0 }])
  app.api.get = get
  assert.deepEqual(await app.sendOpen(), { count: 1 })
  await app.refresh()
  wait.resolve()
  await new Promise(setImmediate)
  assert.equal(app.looks.length, 1)
  assert.equal(app.reminders.length, 1)
})

test("a failed session lookup releases both actions for another attempt", async t => {
  const app = await loadPlugin("lookup-error")
  const failure = new Error("Session unavailable")
  const lookup = t.mock.method(app.api, "get", async () => { throw failure })
  await assert.rejects(app.refresh(), failure)
  await assert.rejects(app.sendOpen(), failure)
  lookup.mock.restore()
  await app.refresh()
  await new Promise(setImmediate)
  assert.equal(app.looks.length, 1)
  assert.deepEqual(await app.sendOpen(), { count: 1 })
})

test("two terminals share the same session lookup for a manual review", async t => {
  const app = await loadPlugin("refresh-session")
  await new Promise(setImmediate)
  const wait = Promise.withResolvers<void>()
  app.delayLookup(app.session.id, wait.promise)
  const get = t.mock.method(app.api, "get")
  const both = Promise.all([app.refresh(), app.refresh()])
  wait.resolve()
  await both
  await new Promise(setImmediate)
  assert.equal(get.mock.callCount(), 1)
  assert.equal(app.looks.length, 1)
})

test("a timeout keeps tasks available for another Refresh and releases the button", async t => {
  const app = await loadPlugin("refresh-timeout")
  const saved = await app.list()
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 })
  const generate = t.mock.method(app.generate, "text", interruptedGeneration)
  await app.refresh()
  await new Promise(setImmediate)
  deadline.abort()
  await new Promise(setImmediate)
  const failed = await app.list()
  assert.match(failed.problem ?? "", /timed out after 9 minutes/i)
  assert.ok(!failed.refreshing)
  assert.deepEqual(failed.tasks, saved.tasks)
  assert.deepEqual(store.load(app.session.id)?.seen, [])
  generate.mock.restore()
  await app.refresh()
  await new Promise(setImmediate)
  assert.deepEqual(await app.list(), saved)
})

for (const stalled of ["read", "model"]) {
  test(`Refresh releases a stalled ${stalled} at the deadline and ignores its late reply`, async t => {
    const app = await loadPlugin(`refresh-stalled-${stalled}`)
    const deadline = new AbortController()
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 })
    const wait = Promise.withResolvers<void>()
    app.respondWith({ changes: [{ op: "complete", id: "1", evidence: "Fix the login bug" }], waiting: "nobody" })
    if (stalled === "model") app.delayReply(wait.promise)
    else t.mock.method(app.api, "context", async () => {
      await wait.promise
      return app.messages
    }, { times: 1 })
    await app.refresh()
    await new Promise(setImmediate)
    deadline.abort()
    await new Promise(setImmediate)
    const failed = await app.list()
    assert.ok(!failed.refreshing)
    assert.match(failed.problem ?? "", /timed out/)
    app.respondWith({ changes: [], waiting: "nobody" })
    await app.refresh()
    await new Promise(setImmediate)
    assert.ok(!(await app.list()).problem)
    wait.resolve()
    await new Promise(setImmediate)
    assert.equal((await app.list()).tasks[0].status, "pending")
  })
}

test("Send open tasks asks for status on every open state, even while working or waiting", async () => {
  const app = await loadPlugin("send-open")
  const tasks = ["completed", "pending", "in_progress", "blocked", "waiting"].map((status, index) =>
    ({ id: String(index + 1), subject: `Work item ${index + 1}`, status, source: "user" }))
  const state = { seen: ["m1"], data: { list: { tasks, nextID: 6 }, isWaitingOnUser: true } }
  store.save(app.session.id, state)
  app.session.time.busy = 4
  const wait = Promise.withResolvers<void>()
  app.delayReply(wait.promise)
  await app.refresh()
  await new Promise(setImmediate)
  assert.deepEqual(await app.sendOpen(), { count: 4 })
  assert.equal(app.reminders.length, 1)
  const [text] = app.reminders
  assert.match(text, /status update/i)
  assert.match(text, /labels.*data/i)
  assert.match(text, /do not start/i)
  assert.doesNotMatch(text, /Work item 1|\[completed\]/)
  for (const task of tasks.slice(1)) assert.ok(text.includes(`#${task.id} [${task.status}] ${task.subject}`))
  assert.deepEqual(store.load(app.session.id), state)
  assert.equal(app.looks.length, 1)
  wait.resolve()
  await new Promise(setImmediate)
})

test("Send open tasks uses the latest saved tasks and never sends an empty request", async () => {
  const app = await loadPlugin("send-empty")
  assert.equal((await app.list()).tasks.length, 1)
  app.respondWith({ changes: [{ op: "complete", id: "1", evidence: "Fix the login bug" }], waiting: "nobody" })
  await app.emit("session.execution.succeeded")
  assert.deepEqual(await app.sendOpen(), { count: 0 })
  assert.deepEqual(app.reminders, [])
  assert.equal(app.looks.length, 1)
})

test("Send open tasks bypasses the automatic decision and prevents a second prompt from that decision", async () => {
  const app = await loadPlugin("send-pending")
  const wait = Promise.withResolvers<void>()
  app.delayReply(wait.promise)
  await app.idle()
  await app.emit("session.execution.succeeded")
  assert.deepEqual(await app.sendOpen(), { count: 1 })
  assert.equal(app.reminders.length, 1)
  wait.resolve()
  await new Promise(setImmediate)
  assert.equal(app.reminders.length, 1)
  assert.equal(app.looks.length, 1)
})

test("two overlapping send requests submit once and a failure leaves the action available", async t => {
  const app = await loadPlugin("send-retry")
  const wait = Promise.withResolvers<void>()
  const prompt = t.mock.method(app.api, "prompt", async () => wait.promise)
  const first = app.sendOpen()
  const second = app.sendOpen()
  await new Promise(setImmediate)
  assert.equal(prompt.mock.callCount(), 1)
  wait.reject(new Error("disconnected"))
  await Promise.all([assert.rejects(first), assert.rejects(second)])
  prompt.mock.restore()
  assert.deepEqual(await app.sendOpen(), { count: 1 })
  assert.equal(app.reminders.length, 1)
  assert.deepEqual(app.looks, [])
})

test("neither action can target a child, a different location, an archived session or a replaced plugin", async () => {
  const app = await loadPlugin("scope")
  async function ignored(id?: string) {
    await app.refresh(id)
    await app.sendOpen(id)
    await new Promise(setImmediate)
    assert.deepEqual(app.looks, [])
    assert.deepEqual(app.reminders, [])
  }
  store.save("child", store.load(app.session.id)!)
  await ignored("child")
  app.session.location.directory = "/elsewhere"
  await ignored()
  app.session.location = { directory: "/work", ...{ workspaceID: "other" } }
  await ignored()
  app.session.location = { directory: "/work" }
  Object.assign(app.session.time, { archived: 4 })
  await ignored()
  Reflect.deleteProperty(app.session.time, "archived")
  await loadPlugin("replacement")
  await ignored()
})

for (const event of ["session.revert.committed", "session.deleted", "session.moved", "session.archived"]) {
  test(`${event} cancels a manual review before it can change the list`, async () => {
    const app = await loadPlugin(`refresh-${event}`)
    const saved = await app.list()
    const wait = Promise.withResolvers<void>()
    app.respondWith({ changes: [{ op: "complete", id: "1", evidence: "Fix the login bug" }], waiting: "nobody" })
    app.delayReply(wait.promise)
    await app.refresh()
    await new Promise(setImmediate)
    assert.equal(app.looks.length, 1)
    await app.emit(event)
    wait.resolve()
    await new Promise(setImmediate)
    assert.deepEqual(await app.list(), saved)
  })
}

test("a slow model can use nine minutes without losing its place in the queue", async t => {
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  const opencode = await loadPlugin("slow-model")
  const wait = Promise.withResolvers<void>()
  opencode.delayReply(wait.promise)
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  assert.deepEqual(timeout.mock.calls[0].arguments, [9 * 60_000])
  wait.resolve()
  await new Promise(setImmediate)
  assert.equal(opencode.looks.length, 1)
  assert.ok(!("problem" in (await opencode.list())))
})

async function interruptedGeneration(_input: unknown, { signal }: { signal: AbortSignal }) {
  await once(signal, "abort")
  throw new Error("All fibers interrupted without error")
}

async function timeOutUpdate(t: TestContext, opencode: OpenCode, event: "session.inbox.delivered" | "session.execution.succeeded") {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 })
  const generate = t.mock.method(opencode.generate, "text", interruptedGeneration)
  await opencode.emit(event, event === "session.inbox.delivered" ? { inboxID: "m1" } : {})
  deadline.abort()
  await new Promise(setImmediate)
  return generate
}

test("a timeout reports the delay, keeps saved tasks and clears only after recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const opencode = await loadPlugin("timeout")
  const saved = await opencode.list()
  const generate = await timeOutUpdate(t, opencode, "session.inbox.delivered")
  const failed = await opencode.list()
  assert.match(failed.problem ?? "", /timed out after 9 minutes/i)
  assert.deepEqual(failed.tasks, saved.tasks)
  assert.deepEqual(store.load(opencode.session.id)?.seen, [])
  assert.equal(generate.mock.callCount(), 1)

  generate.mock.mockImplementation(async () => { throw new Error("connection lost") })
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  assert.equal(generate.mock.callCount(), 2)
  assert.deepEqual(await opencode.list(), failed)
  generate.mock.restore()
  t.mock.timers.tick(2_000)
  await new Promise(setImmediate)
  assert.deepEqual(await opencode.list(), saved)
  assert.deepEqual(store.load(opencode.session.id)?.seen, ["m1"])
  assert.deepEqual(opencode.reminders, [])
})

test("deleting a session cancels its pending model call without a sidebar error", async t => {
  const opencode = await loadPlugin("deleted-while-waiting")
  const generate = t.mock.method(opencode.generate, "text", interruptedGeneration)
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  await opencode.emit("session.deleted")
  assert.equal(generate.mock.calls[0].arguments[1].signal.aborted, true)
  assert.ok(!("problem" in (await opencode.list())))
})

test("a revert discards a failed request without removing saved tasks", async t => {
  const opencode = await loadPlugin("revert")
  const saved = await opencode.list()
  const generate = await timeOutUpdate(t, opencode, "session.inbox.delivered")
  generate.mock.restore()
  opencode.messages.length = 0
  await opencode.emit("session.revert.committed", { to: "m1" })
  opencode.messages.push({ id: "m2", type: "user", text: "Check the tests." })
  await opencode.emit("session.inbox.delivered", { inboxID: "m2" })
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /<new-messages>\n\[user\]\nCheck the tests\.\n<\/new-messages>/)
  assert.deepEqual(await opencode.list(), saved)
})

test("the sidebar gets the model and the effort", async () => {
  const chosen = await loadPlugin("chosen", { model: "provider/model", effort: "high" })
  assert.deepEqual({ ...(await chosen.list()), tasks: [] }, { tasks: [], model: "provider/model", effort: "high" })
  const unset = await loadPlugin("unset", { model: "provider/model" })
  assert.ok(!("effort" in (await unset.list())))
})

test("a denied change and a running check stay visible without another look or reminder", async () => {
  const opencode = await loadPlugin("task-statuses")
  opencode.messages.push({
    id: "m2", type: "assistant", time: { completed: 2 },
    content: [{ type: "text", text: "Permission was denied. I will check CI. The checks are running." }],
  })
  opencode.respondWith({
    changes: [
      { op: "block", id: "1", evidence: "Permission was denied" },
      { op: "add", subject: "Check CI", status: "waiting", evidence: "I will check CI" },
    ],
    waiting: "nobody",
  })
  await opencode.emit("session.execution.started")
  await opencode.emit("session.step.ended", { finish: "tool-calls" })
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.partialDeepStrictEqual(await opencode.list(), {
    tasks: [{ id: "1", status: "blocked" }, { id: "2", status: "waiting" }],
  })
  assert.equal(opencode.looks.length, 1)
  assert.deepEqual(opencode.reminders, [])
  await opencode.emit("session.compaction.ended")
  const context = await opencode.callModel()
  assert.match(JSON.stringify(context.messages), /#1 \[blocked\].*#2 \[waiting\]/)
})

test("a second copy for the same directory takes over from one that never got its cleanup", async () => {
  const dropped = await loadPlugin("reloaded")
  const current = await loadPlugin("reloaded")
  await dropped.emit("session.inbox.delivered", { inboxID: "m1" }).catch(() => {})
  await current.emit("session.inbox.delivered", { inboxID: "m1" })
  assert.equal(dropped.looks.length, 0)
  assert.equal(current.looks.length, 1)
})

test("an update stops a running copy from before the shared core", async () => {
  const shared = globalThis as { [key: symbol]: Map<string, AbortController> | undefined }
  const old = new AbortController()
  const key = Symbol.for("tasklist-sidecar.running")
  shared[key] = new Map([[JSON.stringify(["/work", undefined]), old]])
  await loadPlugin("updated")
  assert.ok(old.signal.aborted)
  delete shared[key]
})

test("the last step of a turn leaves its look to the end of the turn", async () => {
  const opencode = await loadPlugin("steps")
  await opencode.emit("session.step.ended", { finish: "stop" })
  assert.equal(opencode.looks.length, 0)
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /The assistant has stopped/)
})

test("only user input and the turn ending request a model call during a long tool run", async () => {
  const opencode = await loadPlugin("cadence")
  await opencode.emit("session.execution.started")
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  assert.equal(opencode.looks.length, 1)
  for (let i = 1; i <= 10; i++) {
    opencode.messages.push({
      id: `step-${i}`, type: "assistant", time: { completed: i + 1 },
      content: [{ type: "text", text: `Checked file ${i}.` }],
    })
    await opencode.emit("session.step.ended", { finish: "tool-calls" })
  }
  assert.equal(opencode.looks.length, 1)
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 2)
  assert.match(opencode.looks[1], /<new-messages>.*Checked file 1\..*Checked file 10\..*<\/new-messages>/s)
})

test("delivering a reminder or notice leaves unread work for the end of the turn", async () => {
  const opencode = await loadPlugin("automatic-delivery")
  opencode.messages.push(
    { id: "r", type: "user", text: "Still open", metadata: REMINDER_METADATA },
    { id: "n", type: "synthetic", text: "Tests passed" },
  )
  for (const inboxID of ["r", "n"]) await opencode.emit("session.inbox.delivered", { inboxID })
  assert.equal(opencode.looks.length, 0)
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /Fix the login bug.*Tests passed/s)
})

test("automatic compaction keeps tool results until a queued turn end without another model call", async () => {
  const opencode = await loadPlugin("compact-during-tools")
  const wait = Promise.withResolvers<void>()
  opencode.delayReply(wait.promise)
  await opencode.emit("session.execution.started")
  await opencode.emit("session.inbox.delivered", { inboxID: "m1" })
  opencode.messages.push({
    id: "m2", type: "assistant", time: { completed: 2 },
    content: [{ type: "tool", name: "read", state: { input: {}, status: "completed", content: [{ type: "text", text: "Build passed." }] } }],
  })
  await opencode.emit("session.step.ended", { finish: "tool-calls" })
  await opencode.emit("session.compaction.started", { reason: "auto" })
  await opencode.runHook("compaction")
  opencode.messages.length = 0
  await opencode.emit("session.compaction.ended", { reason: "auto" })
  assert.equal(opencode.looks.length, 1)
  opencode.messages.push({ id: "m3", type: "assistant", time: { completed: 3 }, content: [{ type: "text", text: "Finished." }] })
  await opencode.emit("session.execution.succeeded")
  wait.resolve()
  await new Promise(setImmediate)
  assert.equal(opencode.looks.length, 2)
  assert.match(opencode.looks[1], /<new-messages>\n\[tool\].*Build passed\..*\[assistant\]\nFinished\.\n<\/new-messages>/s)
  assert.deepEqual(store.load(opencode.session.id)?.seen, ["m1", "m2:0", "m3:0"])
})

test("a manual compaction alone leaves a failed update for the next user message", async t => {
  const opencode = await loadPlugin("compaction-recovery")
  const generate = await timeOutUpdate(t, opencode, "session.execution.succeeded")
  generate.mock.restore()
  assert.match((await opencode.list()).problem ?? "", /timed out/)

  await opencode.emit("session.execution.started")
  await opencode.emit("session.inbox.delivered", { inboxID: "compact" })
  await opencode.emit("session.compaction.started", { reason: "manual" })
  await opencode.runHook("compaction")
  opencode.messages.length = 0
  await opencode.emit("session.compaction.ended", { reason: "manual" })
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 0)
  assert.match((await opencode.list()).problem ?? "", /timed out/)

  await opencode.emit("session.execution.started")
  opencode.messages.push({ id: "m2", type: "user", text: "Check the tests." })
  await opencode.emit("session.inbox.delivered", { inboxID: "m2" })
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /<new-messages>.*Fix the login bug.*Check the tests\..*<\/new-messages>/s)
  assert.equal((await opencode.list()).problem, undefined)
  assert.deepEqual(opencode.reminders, [])
})

test("a model step that fails after manual compaction gets an update without a reminder", async () => {
  const opencode = await loadPlugin("failed-after-compaction")
  await opencode.emit("session.execution.started")
  await opencode.emit("session.compaction.started", { reason: "manual" })
  await opencode.emit("session.compaction.ended", { reason: "manual" })
  await opencode.emit("session.step.started")
  opencode.messages.push({ id: "m2", type: "assistant", time: { completed: 2 }, content: [], error: { message: "Connection failed." } })
  await opencode.emit("session.step.failed")
  await opencode.emit("session.execution.failed")
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /Stopped by an error: Connection failed\./)
  assert.deepEqual(opencode.reminders, [])
})

for (const step of ["before", "after"]) {
  test(`a model step ${step} manual compaction still gets a final update`, async () => {
    const opencode = await loadPlugin(`step-${step}-compaction`)
    await opencode.emit("session.execution.started")
    if (step === "before") await opencode.emit("session.step.ended", { finish: "tool-calls" })
    await opencode.emit("session.compaction.started", { reason: "manual" })
    await opencode.emit("session.compaction.ended", { reason: "manual" })
    if (step === "after") await opencode.emit("session.step.ended", { finish: "stop" })
    assert.equal(opencode.looks.length, 0)
    await opencode.emit("session.execution.succeeded")
    assert.equal(opencode.looks.length, 1)
    assert.match(opencode.looks[0], /The assistant has stopped/)
  })
}

test("only a successful idle turn with a fresh decision can send a nudge", async () => {
  const opencode = await loadPlugin("idle")
  await opencode.emit("session.execution.started")
  await opencode.idle()
  // The event stream can deliver the final step after the synchronous idle hook.
  await opencode.emit("session.step.ended", { finish: "stop" })
  assert.deepEqual(opencode.reminders, [])
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
  assert.match(opencode.reminders[0], /#1 .*Fix the login bug/)
})

for (const outcome of ["failed", "interrupted"]) {
  test(`the list still updates without a nudge after session.execution.${outcome}`, async () => {
    const opencode = await loadPlugin(outcome)
    await opencode.idle()
    await opencode.emit(`session.execution.${outcome}`)
    assert.equal(opencode.looks.length, 1)
    assert.doesNotMatch(opencode.looks[0], /"nudge"/)
    assert.deepEqual(opencode.reminders, [])
  })
}

test("without an idle hook a successful execution cannot nudge", async () => {
  const opencode = await loadPlugin("no-idle")
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
})

for (const kind of ["shell", "subagent", "codemode", "image", "video"]) {
  test(`a running ${kind} blocks a nudge even when the model reports nobody waiting`, async () => {
    const opencode = await loadPlugin(kind)
    await opencode.idle([{ sessionID: kind, kind }])
    await opencode.emit("session.execution.succeeded")
    assert.equal(opencode.looks.length, 1)
    assert.deepEqual(opencode.reminders, [])
  })
}

type OpenCode = Awaited<ReturnType<typeof loadPlugin>>
const changes: [string, (opencode: OpenCode) => unknown][] = [
  ["busy", ({ session }) => { session.time.busy = session.time.idle + 1 }],
  ["newer idle", ({ session }) => { session.time.idle++ }],
  ["queued", (opencode) => opencode.emit("session.inbox.enqueued", { inboxID: "new" })],
  ["older input still queued", (opencode) => opencode.emit("session.inbox.enqueued", { inboxID: "old" }, { created: 1 })],
  ["prompt", (opencode) => opencode.runHook("prompt")],
  ["archived", (opencode) => opencode.emit("session.archived")],
  ["deleted", (opencode) => opencode.emit("session.deleted")],
  ["compacted", (opencode) => opencode.emit("session.compaction.ended")],
  ["shell", (opencode) => opencode.emit("session.shell.started")],
  ["child", (opencode) => opencode.emit("session.execution.started", { sessionID: "subagent" })],
  ["step", (opencode) => opencode.runHook("experimental.step")],
  ["plan", ({ session }) => { session.agent = "plan" }],
  ["interrupted", ({ session }) => { session.outcome = "interrupted" }],
  ["background", (opencode) => opencode.idle([{ sessionID: "background", kind: "shell" }])],
  ["next idle", (opencode) => opencode.idle()],
]

for (const [change, applyChange] of changes) {
  test(`the host rechecks activity after a slow decision: ${change}`, async () => {
    const opencode = await loadPlugin(change)
    const wait = Promise.withResolvers<void>()
    opencode.delayReply(wait.promise)
    await opencode.idle()
    await opencode.emit("session.execution.succeeded")
    assert.equal(opencode.looks.length, 1)
    await applyChange(opencode)
    wait.resolve()
    await new Promise(setImmediate)
    assert.deepEqual(opencode.reminders, [], change)
  })
}

test("a late step event from before the idle hook does not erase that hook", async () => {
  const opencode = await loadPlugin("late-step")
  await opencode.idle()
  await opencode.emit("session.step.started", {}, { created: 1 })
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

test("replaying a finished child's events preserves the parent's newer idle hook", async () => {
  const opencode = await loadPlugin("late-child")
  const child = { sessionID: "child" }
  await opencode.idle()
  await opencode.emit("session.execution.started", child, { created: 1 })
  await opencode.emit("session.execution.succeeded", child, { created: 2 })
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

for (const type of ["session.archived", "session.compaction.ended"]) {
  test(`a delayed ${type} event preserves a newer idle hook`, async () => {
    const opencode = await loadPlugin(`late-${type}`)
    await opencode.idle()
    await opencode.emit(type, {}, { created: 1 })
    await opencode.emit("session.execution.succeeded")
    assert.equal(opencode.reminders.length, 1)
  })
}

test("an archived session stays silent even if the archive event predates the idle hook", async () => {
  const opencode = await loadPlugin("still-archived")
  Object.assign(opencode.session.time, { archived: 1 })
  await opencode.idle()
  await opencode.emit("session.archived", {}, { created: 1 })
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
})

test("replaying an earlier enqueue and delivery preserves a newer idle hook", async () => {
  const opencode = await loadPlugin("late-inbox")
  const input = { inboxID: "m1" }
  await opencode.idle()
  await opencode.emit("session.inbox.enqueued", input, { created: 1 })
  await opencode.emit("session.inbox.delivered", input, { created: 2 })
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

test("a late delivery event for a queued reminder preserves the idle hook after tool work", async () => {
  const opencode = await loadPlugin("late-delivery")
  const input = { inboxID: "reminder" }
  opencode.messages.push(
    { id: input.inboxID, type: "user", text: "Still open", metadata: REMINDER_METADATA },
    { id: "m3", type: "assistant", time: { completed: 3 }, content: [
      { type: "tool", name: "read", state: { input: {}, status: "completed", content: [] } },
    ] },
  )
  await opencode.emit("session.inbox.enqueued", input, { created: 1 })
  await opencode.idle()
  await opencode.emit("session.inbox.delivered", input, { created: 2 })
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

test("a delivery after the idle hook invalidates it even when the enqueue was earlier", async () => {
  const opencode = await loadPlugin("new-delivery")
  const input = { inboxID: "m1" }
  await opencode.idle()
  await opencode.emit("session.inbox.enqueued", input, { created: 1 })
  await opencode.emit("session.inbox.delivered", input)
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
})

test("an old success cannot use the next turn's idle hook", async () => {
  const opencode = await loadPlugin("late-success")
  await opencode.idle()
  await opencode.emit("session.execution.succeeded", {}, { created: 1 })
  assert.deepEqual(opencode.reminders, [])
})

test("a different workspace in the same directory cannot own this turn", async () => {
  const opencode = await loadPlugin("workspace")
  await opencode.idle()
  await opencode.emit("session.execution.succeeded", {}, { location: { directory: "/work", workspaceID: "other" } })
  assert.deepEqual(opencode.looks, [])
})

test("each queued input blocks a reminder until it leaves the inbox", async () => {
  const opencode = await loadPlugin("pending-input")
  await opencode.emit("session.inbox.enqueued", { inboxID: "first" })
  await opencode.emit("session.inbox.enqueued", { inboxID: "second" })
  await opencode.emit("session.inbox.cancelled", { inboxID: "first" })
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
  await opencode.emit("session.execution.started")
  opencode.messages.push({ id: "second", type: "user", text: "Continue." })
  await opencode.emit("session.inbox.delivered", { inboxID: "second" })
  assert.equal(opencode.looks.length, 2)
  assert.match(opencode.looks[1], /<new-messages>\n\[user\]\nContinue\.\n<\/new-messages>/)
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

test("finishing compaction does not remove a queued prompt", async () => {
  const opencode = await loadPlugin("queued-compaction")
  await opencode.emit("session.inbox.enqueued", { inboxID: "user" })
  await opencode.emit("session.compaction.ended")
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
})

test("a new execution cannot receive the previous turn's decision after a slow lookup", async () => {
  const opencode = await loadPlugin("overlap")
  const lookup = Promise.withResolvers<void>()
  opencode.delayLookup(opencode.session.id, lookup.promise)
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  await opencode.emit("session.execution.started")
  await opencode.idle()
  opencode.session.time.idle += 1
  lookup.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(opencode.reminders, [])
  assert.equal(opencode.looks.length, 0)
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
})

test("an unresolved child start blocks the parent's pending reminder", async () => {
  const opencode = await loadPlugin("slow-child")
  const reply = Promise.withResolvers<void>()
  const lookup = Promise.withResolvers<void>()
  opencode.delayReply(reply.promise)
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  opencode.delayLookup("child", lookup.promise)
  await opencode.emit("session.execution.started", { sessionID: "child" })
  reply.resolve()
  await new Promise(setImmediate)
  lookup.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(opencode.reminders, [])
})

test("a parent can become idle while the sidecar identifies an earlier child start", async () => {
  const opencode = await loadPlugin("late-parent")
  const lookup = Promise.withResolvers<void>()
  opencode.delayLookup("child", lookup.promise)
  await opencode.emit("session.execution.started", { sessionID: "child" }, { created: 1 })
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.deepEqual(opencode.reminders, [])
  lookup.resolve()
  await new Promise(setImmediate)
  assert.equal(opencode.reminders.length, 1)
})

test("a slow lookup elsewhere cannot hold up a shell event", async () => {
  const opencode = await loadPlugin("slow-lookup")
  const reply = Promise.withResolvers<void>()
  const lookup = Promise.withResolvers<void>()
  opencode.delayReply(reply.promise)
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  opencode.delayLookup("other", lookup.promise)
  await opencode.emit("session.inbox.delivered", { sessionID: "other" })
  const event = opencode.emit("session.shell.started")
  await new Promise(setImmediate)
  reply.resolve()
  await new Promise(setImmediate)
  lookup.resolve()
  await event
  assert.deepEqual(opencode.reminders, [])
})

test("a prompt between the idle check and submission cancels the reminder", async () => {
  const opencode = await loadPlugin("late-prompt")
  const reply = Promise.withResolvers<void>()
  opencode.delayReply(reply.promise)
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  opencode.api.get = async () => {
    queueMicrotask(() => queueMicrotask(() => void opencode.runHook("prompt")))
    return opencode.session
  }
  reply.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(opencode.reminders, [])
})

test("a background wait in a words-only answer leaves a reminder for the result", async () => {
  const opencode = await loadPlugin("notice")
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 1)
  await opencode.emit("session.execution.started")
  opencode.messages.push(
    { id: "m2", type: "user", text: opencode.reminders[0], metadata: REMINDER_METADATA },
    { id: "m3", type: "assistant", time: { completed: 2 }, content: [{ type: "text", text: "The tests are running." }] },
  )
  opencode.waitForBackground()
  await opencode.emit("session.step.ended", { finish: "tool-calls" })
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 2)
  assert.equal(opencode.reminders.length, 1)
  await opencode.emit("session.execution.started")
  opencode.messages.push({ id: "m4", type: "synthetic", text: "The tests finished. Login failed." })
  await opencode.idle()
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.reminders.length, 2)
})

