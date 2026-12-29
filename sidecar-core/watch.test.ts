import assert from "node:assert/strict"
import { test } from "node:test"
import { latestRead, watchSession } from "./watch.ts"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
type UpdateListener = Parameters<Parameters<typeof watchSession>[0]["updates"]["on"]>[1]

function connect() {
  const listeners = new Set<{ type: string, listener: () => void }>()
  const updates = new Set<UpdateListener>()
  const shown: string[] = []
  let read = async () => "first"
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
    read: () => read(),
    show: value => { shown.push(value) },
    lost: () => { shown.push("lost") },
  })
  return {
    watch, listeners, updates, shown,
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
