// The footer and its dialog share one read-only subscription to the visible session.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { Status } from "../rpc.ts"
import { label, watchReview } from "../status-line.ts"

const idle: Status = { model: "koishi/current#low", state: "idle", files: [], findings: [], durationMs: 0 }
const finding = { path: "time.js", line: 1, rule: "Dead code", reason: "Unused.", fix: "Remove it." }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test("only a completed model review can show a tick", () => {
  assert.equal(label(idle), "review: on")
  assert.equal(label({ ...idle, state: "running", durationMs: 34_999 }), "review: 34s")
  assert.equal(label({ ...idle, state: "clean" }), "review: ✓")
  assert.equal(label({ ...idle, state: "findings", findings: [finding] }), "review: 1 finding")
  assert.equal(label({ ...idle, state: "findings", findings: [finding, finding] }), "review: 2 findings")
  assert.equal(label({ ...idle, state: "local" }), "review: local")
  assert.equal(label({ ...idle, state: "cancelled" }), "review: cancelled")
  for (const state of ["timeout", "failed", "invalid", "partial", "baseline"] as const) {
    assert.equal(label({ ...idle, state }), "review: ⚠")
  }
  assert.equal(label({ ...idle, state: "failed", findings: [finding] }), "review: ⚠ 1 finding")
})

function connect() {
  let read = async (): Promise<Partial<Status>> => idle
  const shown: (Status | undefined)[] = []
  const calls: object[] = []
  const updates = new Set<(event: object) => void>()
  const listeners = new Map<string, () => void>()
  const dialogs: unknown[] = []
  let dismiss = () => {}
  const location = { directory: "/project" }
  const rpc = {
    status(...args: object[]) {
      calls.push(args)
      return read()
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
    data: {
      on(name: string, listener: () => void) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
    },
    ui: {
      dialog: {
        show(render: () => unknown, closed: () => void) {
          dismiss = closed
          dialogs.push(render())
        },
        set(options: object) { dialogs.push(options) },
        clear() {
          dialogs.push("closed")
          dismiss()
        },
      },
    },
  } as unknown as Plugin.Context
  const watch = watchReview(context, "current", location, status => shown.push(status))
  return {
    watch, calls, shown, updates, listeners, dialogs,
    dismiss: () => dismiss(),
    reply: (fn: typeof read) => { read = fn },
    update(sessionID = "current", directory = location.directory) {
      for (const listener of updates) listener({ data: { sessionID }, location: { directory } })
    },
  }
}

test("the footer only reads on mount, relevant updates and reconnects", async () => {
  const app = connect()
  await settle()
  assert.deepEqual(app.calls, [[{ sessionID: "current" }, { location: { directory: "/project" } }]])
  app.update("other")
  app.update("current", "/different")
  assert.equal(app.calls.length, 1)
  app.listeners.get("server.connected")!()
  app.listeners.get("config.updated")!()
  app.update()
  await settle()
  assert.equal(app.calls.length, 4)
  assert.equal(app.updates.size, 1)
  assert.deepEqual(app.shown.at(-1), idle)
  app.watch.dispose()
  assert.equal(app.listeners.size, 0)
  assert.equal(app.updates.size, 0)
})

test("out-of-order reads and a disposed footer cannot restore an older review", async () => {
  const app = connect()
  const pending = Promise.withResolvers<Status>()
  app.reply(() => pending.promise)
  app.update()
  app.reply(async () => ({ ...idle, state: "clean" }))
  app.update()
  await settle()
  pending.resolve({ ...idle, state: "running" })
  await settle()
  assert.deepEqual(app.shown.map(value => value?.state), ["clean"])
  app.update()
  app.watch.dispose()
  await settle()
  assert.equal(app.shown.length, 1)
})

test("an event already in flight cannot restart the timer after disposal", async () => {
  const app = connect()
  await settle()
  const [listener] = app.updates
  app.watch.dispose()
  listener({ data: { sessionID: "current" }, location: { directory: "/project" } })
  await settle()
  assert.equal(app.calls.length, 1)
  assert.equal(app.shown.length, 1)
})

test("a missing completion event triggers a single read at the review deadline", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const app = connect()
  app.reply(async () => ({ ...idle, state: "running", remainingMs: 5000 }))
  app.update()
  await settle()
  app.reply(async () => ({ ...idle, state: "clean" }))
  t.mock.timers.tick(4000)
  assert.equal(app.calls.length, 2)
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(app.shown.at(-1)?.state, "clean")
  t.mock.timers.tick(60_000)
  assert.equal(app.calls.length, 3)
  assert.equal(app.shown.at(-1)?.state, "clean")
  app.watch.dispose()
})

test("clicking opens cached details once and a lost reviewer closes them", async () => {
  const app = connect()
  await settle()
  app.watch.open(() => "Review")
  app.watch.open(() => "Duplicate")
  assert.deepEqual(app.dialogs, ["Review", { size: "medium", centered: true }])
  assert.equal(app.calls.length, 1)
  app.reply(async () => { throw new Error("disconnected") })
  app.update()
  await settle()
  assert.equal(app.shown.at(-1), undefined)
  assert.equal(app.dialogs.at(-1), "closed")
  app.watch.dispose()
})

test("a session switch cannot close another plugin's dialog", async () => {
  const app = connect()
  await settle()
  app.watch.open(() => "Review")
  app.dismiss()
  app.watch.dispose()
  assert.equal(app.dialogs.length, 2)
})
