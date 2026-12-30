import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { WireList } from "./rpc.ts"
import { watchPullRequests } from "./watch-sidebar.ts"

const rows: WireList = { pullRequests: [{ url: "https://github.com/example/project/pull/145", state: "draft" }] }
const empty: WireList = { pullRequests: [] }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
type Options = Parameters<typeof watchPullRequests>[0]
type Listener = Parameters<Options["updates"]["on"]>[1]

function connect(t: TestContext, reply: Options["read"], sessionID = "current", directory = "/path/to/project") {
  const shown: WireList[] = []
  const requests: AbortSignal[] = []
  const updates = new Set<Listener>()
  const dataListeners = new Map<string, Set<() => void>>()
  const watch = watchPullRequests({
    sessionID, directory,
    data: {
      on(type, listener) {
        const listeners = dataListeners.get(type) ?? new Set()
        dataListeners.set(type, listeners)
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    updates: {
      on(_type, listener) {
        updates.add(listener)
        return () => { updates.delete(listener) }
      },
    },
    read(signal) {
      requests.push(signal)
      return reply(signal)
    },
    show: value => { shown.push(value) },
  })
  t.after(watch.dispose)
  return {
    watch, requests, shown, updates,
    emit(type: string) {
      for (const listener of [...dataListeners.get(type) ?? []]) listener()
    },
    update(session = sessionID, path = directory) {
      for (const listener of updates) listener({ data: { sessionID: session }, location: { directory: path } })
    },
  }
}

test("a delayed first snapshot recovers with no new event, then stops making requests", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let ready = false
  const app = connect(t, async () => {
    if (!ready) throw new Error("RPC not registered yet")
    return rows
  })
  await settle()
  assert.deepEqual(app.shown, [])
  ready = true
  t.mock.timers.tick(1_000)
  await settle()
  assert.deepEqual(app.shown, [rows])
  t.mock.timers.tick(60_000)
  await settle()
  assert.equal(app.requests.length, 2)
})

test("a reload error preserves rows; replacing a listener rejects late and foreign updates", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let ready = true
  const app = connect(t, async () => {
    if (!ready) throw new Error("Server reloading")
    return rows
  })
  await settle()
  const [oldListener] = app.updates
  ready = false
  app.emit("server.connected")
  await settle()
  assert.deepEqual(app.shown, [rows])
  assert.equal(app.updates.size, 1)
  assert.ok(!app.updates.has(oldListener))
  oldListener({ data: { sessionID: "current" }, location: { directory: "/path/to/project" } })
  app.update("other")
  app.update("current", "/path/to/other")
  assert.equal(app.requests.length, 2)

  ready = true
  const [retryListener] = app.updates
  app.emit("plugin.updated")
  await settle()
  assert.equal(app.updates.size, 1)
  assert.ok(!app.updates.has(retryListener))
  assert.deepEqual(app.shown, [rows, rows])
  t.mock.timers.tick(60_000)
  await settle()
  assert.equal(app.requests.length, 3)
})

test("disposing a location aborts its delayed snapshot and queued callbacks cannot revive it", async t => {
  const initial = Promise.withResolvers<WireList>()
  const old = connect(t, () => initial.promise)
  const [oldListener] = old.updates
  old.watch.dispose()
  const next = connect(t, async () => empty, "next", "/path/to/next")
  initial.resolve(rows)
  oldListener({ data: { sessionID: "current" } })
  await settle()
  assert.equal(old.requests.length, 1)
  assert.equal(old.requests[0].aborted, true)
  assert.deepEqual(old.shown, [])
  assert.deepEqual(next.shown, [empty])
})

test("an unavailable RPC uses a finite retry budget and reload starts a fresh one", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let ready = false
  const app = connect(t, async () => {
    if (!ready) throw new Error("RPC unavailable")
    return rows
  })
  await settle()
  for (const delay of [1_000, 3_000, 10_000, 30_000, 60_000]) {
    t.mock.timers.tick(delay)
    await settle()
  }
  assert.equal(app.requests.length, 5)
  app.emit("config.updated")
  await settle()
  ready = true
  t.mock.timers.tick(1_000)
  await settle()
  assert.deepEqual(app.shown, [rows])
})
