import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { Status } from "./rpc.ts"
import { watchSummary } from "./sidebar.ts"

const status = { model: "koishi/current", effort: "low", busy: false }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

function connect() {
  const reads: object[] = []
  const refreshes: object[] = []
  const shown: (Status | undefined)[] = []
  const listeners = new Set<{ type: string, listener: () => void }>()
  const updates = new Set<(event: object) => void>()
  const dialog: unknown[] = []
  let close = () => {}
  let read = async (): Promise<Partial<Status>> => status
  let request = async () => {}
  const rpc = {
    async get(...args: object[]) {
      reads.push(args)
      return read()
    },
    async refresh(...args: object[]) {
      refreshes.push(args)
      await request()
    },
    events: {
      on(name: string, listener: (event: object) => void) {
        assert.equal(name, "updated")
        updates.add(listener)
        return () => updates.delete(listener)
      },
    },
  }
  const context = {
    client: { rpc: () => rpc },
    ui: {
      dialog: {
        show(render: () => unknown, onClose: () => void) {
          close = onClose
          dialog.push(render())
        },
        set(options: object) { dialog.push(options) },
        clear() {
          dialog.push("closed")
          close()
        },
      },
    },
    data: {
      on(type: string, listener: () => void) {
        const entry = { type, listener }
        listeners.add(entry)
        return () => listeners.delete(entry)
      },
    },
  } as unknown as Plugin.Context
  const location = { directory: "/work" }
  const watch = watchSummary(context, "current", location, value => shown.push(value))
  return {
    watch, shown, reads, refreshes, updates, listeners, dialog,
    dismiss: () => close(),
    reply: (next: typeof read) => { read = next },
    onRefresh: (next: typeof request) => { request = next },
    emit(name: string) {
      for (const { type, listener } of [...listeners]) if (type === name) listener()
    },
    update(sessionID = "current", directory = location.directory) {
      for (const listener of updates) listener({ data: { sessionID }, location: { directory } })
    },
  }
}

test("opening and reconnecting fetch cached text only, scoped to this session and location", async () => {
  const app = connect()
  await settle()
  assert.deepEqual(app.reads, [[{ sessionID: "current" }, { location: { directory: "/work" } }]])
  app.update("other")
  app.update("current", "/elsewhere")
  assert.equal(app.reads.length, 1)
  app.emit("server.connected")
  app.emit("config.updated")
  app.update()
  await settle()
  assert.equal(app.updates.size, 1)
  // A burst of events leads to one more read.
  assert.equal(app.reads.length, 2)
  assert.equal(app.refreshes.length, 0)
  assert.deepEqual(app.shown.at(-1), status)
})

test("a centred dialog uses the cache and closes if the session disappears", async () => {
  const app = connect()
  await settle()
  app.watch.open(() => "Elevator pitch")
  assert.deepEqual(app.dialog, ["Elevator pitch", { size: "large", centered: true }])
  assert.equal(app.reads.length, 1)
  assert.equal(app.refreshes.length, 0)
  app.reply(async () => ({}))
  app.update()
  await settle()
  assert.equal(app.shown.at(-1), undefined)
  assert.equal(app.dialog.at(-1), "closed")
})

test("leaving the sidebar only closes a dialog that it still owns", async () => {
  const app = connect()
  await settle()
  app.watch.open(() => "Elevator pitch")
  app.dismiss()
  app.watch.dispose()
  assert.equal(app.dialog.length, 2)
})

test("a double click sends one refresh to the active session and keeps the pitch visible", async () => {
  const app = connect()
  const wait = Promise.withResolvers<void>()
  const summary = { headline: "Reviewing tools", pitch: "Faster reviews." }
  app.reply(async () => ({ ...status, summary }))
  app.update()
  await settle()
  app.onRefresh(() => wait.promise)
  const first = app.watch.refresh()
  void app.watch.refresh()
  assert.deepEqual(app.refreshes, [[{ sessionID: "current" }, { location: { directory: "/work" } }]])
  assert.deepEqual(app.shown.at(-1), { ...status, summary, busy: true })
  wait.resolve()
  await first
  assert.equal(app.shown.at(-1)?.busy, false)
})

test("late responses cannot undo a newer update or leak into the next sidebar", async () => {
  const app = connect()
  const slow = Promise.withResolvers<Status>()
  app.reply(() => slow.promise)
  app.update()
  app.reply(async () => status)
  app.update()
  await settle()
  slow.resolve({ ...status, model: "stale" })
  await settle()
  assert.deepEqual(app.shown, [status])
  app.update()
  app.watch.dispose()
  await settle()
  assert.deepEqual(app.shown, [status])
  assert.equal(app.updates.size, 0)
  assert.equal(app.listeners.size, 0)
})

test("a failed refresh restores the button and keeps the last good pitch", async () => {
  const app = connect()
  const summary = { headline: "Testing", pitch: "Testing a change." }
  app.reply(async () => ({ ...status, summary }))
  app.update()
  await settle()
  app.onRefresh(async () => { throw new Error("disconnected") })
  await app.watch.refresh()
  assert.equal(app.shown.at(-1)?.busy, false)
  assert.ok(app.shown.at(-1)?.problem)
  assert.deepEqual(app.shown.at(-1)?.summary, summary)
})
