import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { latestRead, watchSession } from "./watch.ts"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
type UpdateListener = Parameters<Parameters<typeof watchSession>[0]["updates"]["on"]>[1]

function connect(read = async () => "first") {
  const listeners = new Set<{ type: string, listener: () => void }>()
  const updates = new Set<UpdateListener>()
  const shown: string[] = []
  const requests: AbortSignal[] = []
  const watch = watchSession({
    data: {
      on(type, listener) {
        const entry = { type, listener }
        listeners.add(entry)
        return () => { listeners.delete(entry) }
      },
    },
    updates: {
      on(_type, listener) {
        updates.add(listener)
        return () => { updates.delete(listener) }
      },
    },
    events: ["model.updated"],
    sessionID: "current",
    directory: "/work",
    read(signal) {
      requests.push(signal)
      return read()
    },
    show: value => { shown.push(value) },
    lost: () => { shown.push("lost") },
  })
  return {
    watch, listeners, updates, shown, requests,
    reply: (next: typeof read) => { read = next },
    emit(name: string) {
      for (const { type, listener } of [...listeners]) if (type === name) listener()
    },
    update(sessionID = "current", directory = "/work") {
      for (const listener of updates) listener({ data: { sessionID }, location: { directory } })
    },
  }
}

test("a session is read at once, and again only after its own updates", async () => {
  const app = connect()
  await settle()
  app.update("other")
  app.update("current", "/elsewhere")
  await settle()
  assert.deepEqual(app.shown, ["first"])
  app.update()
  await settle()
  assert.deepEqual(app.shown, ["first", "first"])
})

test("a reconnect reads again and keeps one update listener", async () => {
  const app = connect()
  await settle()
  app.reply(async () => { throw new Error("down") })
  app.emit("server.connected")
  await settle()
  app.reply(async () => "back")
  app.emit("config.updated")
  await settle()
  app.emit("model.updated")
  await settle()
  assert.deepEqual(app.shown, ["first", "lost", "back", "back"])
  assert.equal(app.updates.size, 1)
})

test("disposing removes every listener and drops a read in progress", async () => {
  const app = connect()
  app.watch.dispose()
  await settle()
  assert.deepEqual(app.shown, [])
  assert.equal(app.listeners.size + app.updates.size, 0)
})

test("disposing aborts the read, and a late event cannot start another", async () => {
  const app = connect()
  const [listener] = app.updates
  app.watch.dispose()
  listener({ data: { sessionID: "current" } })
  await settle()
  assert.deepEqual(app.requests.map(({ aborted }) => aborted), [true])
})

test("a plugin reload replaces the listener, and the old one stays silent", async () => {
  const app = connect()
  await settle()
  const [old] = app.updates
  app.emit("plugin.updated")
  await settle()
  assert.equal(app.updates.size, 1)
  assert.ok(!app.updates.has(old))
  old({ data: { sessionID: "current" } })
  await settle()
  assert.equal(app.requests.length, 2)
})

const down = async () => { throw new Error("down") }

async function pass(t: TestContext, ...delays: number[]) {
  for (const delay of delays) {
    t.mock.timers.tick(delay)
    await settle()
  }
}

test("a failed read is tried again without an event, until it succeeds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = connect(down)
  await settle()
  app.reply(async () => "ready")
  await pass(t, 1_000, 60_000)
  assert.deepEqual(app.shown, ["lost", "ready"])
  assert.equal(app.requests.length, 2)
})

test("the retries end, and a reload starts them again", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = connect(down)
  await settle()
  await pass(t, 1_000, 3_000, 10_000, 30_000, 60_000)
  assert.equal(app.requests.length, 5)
  app.emit("config.updated")
  await settle()
  app.reply(async () => "back")
  await pass(t, 1_000)
  assert.equal(app.shown.at(-1), "back")
})

test("a slow read cannot replace a newer one, whether it succeeds or fails", async () => {
  const slow = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const replies = [slow[0].promise, slow[1].promise, Promise.resolve("new")]
  const shown: string[] = []
  const { refresh } = latestRead({
    read: () => replies.shift() ?? Promise.resolve(""),
    show: value => { shown.push(value) },
    lost: () => { shown.push("lost") },
  })
  const reads = [refresh(), refresh(), refresh()]
  slow[0].resolve("old")
  slow[1].reject(new Error("down"))
  await Promise.all(reads)
  assert.deepEqual(shown, ["new"])
})
