import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import type { Status } from "../rpc.ts"
import { backupSettings, decisionLabel, reviewSettings, watchStatus, type StatusContext } from "../status-line.ts"

function pendingStatus() {
  let resolve!: (status: Status) => void
  const promise = new Promise<Status>((done) => { resolve = done })
  return { promise, resolve }
}

function connect(sessionID?: string) {
  const reads: unknown[] = []
  const shown: (Status | undefined)[] = []
  const listeners = new Map<string, () => void>()
  const dialog: unknown[] = []
  let close = () => {}
  let reply = async (): Promise<Status> => ({ mode: "enforce" })
  const context: StatusContext = {
    client: { rpc: () => ({
      status: async (input, options) => {
        reads.push([input, options])
        return reply()
      },
    }) },
    data: {
      on(name, callback) {
        listeners.set(name, callback)
        return () => listeners.delete(name)
      },
    },
    ui: { dialog: {
      show(render, onClose) {
        dialog.push(render())
        close = onClose
      },
      set: (options) => dialog.push(options),
      clear() {
        dialog.push("closed")
        close()
      },
    } },
  }
  const watch = watchStatus(context, sessionID, "/work", (value) => shown.push(value))
  return { watch, reads, shown, listeners, dialog, close: () => close(), reply: (next: typeof reply) => { reply = next } }
}

test("only an open session dialog reads activity and closing it stops updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = connect("current")
  t.after(app.watch.dispose)
  await setImmediate()
  const options = { location: { directory: "/work" } }
  t.mock.timers.tick(5_000)
  assert.deepEqual(app.reads, [[{}, options]])
  app.reply(async () => ({ mode: "enforce", reviews: [] }))
  app.watch.open(() => "Auto mode")
  app.watch.open(() => "Duplicate")
  await setImmediate()
  assert.deepEqual(app.dialog, ["Auto mode", { size: "large", centered: true }])
  assert.deepEqual(app.reads[1], [{ sessionID: "current" }, options])
  assert.deepEqual(app.shown.at(-1)?.reviews, [])
  t.mock.timers.tick(1_000)
  await setImmediate()
  assert.equal(app.reads.length, 3)
  app.close()
  t.mock.timers.tick(10_000)
  assert.equal(app.reads.length, 3)
  app.watch.dispose()
  assert.equal(app.listeners.size, 0)
  assert.equal(app.dialog.length, 2)
})

test("closing during a settings change updates the footer without restarting the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = connect("current")
  t.after(app.watch.dispose)
  await setImmediate()
  app.watch.open(() => "Auto mode")
  const pending = pendingStatus()
  app.reply(() => pending.promise)
  app.listeners.get("config.updated")?.()
  app.close()
  pending.resolve({ mode: "log", reviews: [] })
  await setImmediate()
  assert.equal(app.shown.at(-1)?.mode, "log")
  t.mock.timers.tick(5_000)
  assert.equal(app.reads.length, 3)
})

test("a session change closes its dialog and discards late replies", async () => {
  const app = connect("old")
  await setImmediate()
  const pending = pendingStatus()
  app.reply(() => pending.promise)
  app.watch.open(() => "Auto mode")
  app.watch.dispose()
  assert.equal(app.dialog.at(-1), "closed")
  pending.resolve({ mode: "log" })
  await setImmediate()
  assert.equal(app.shown.length, 1)
})

test("a reconnect cannot restore a stale on label after the plugin disappears", async () => {
  const app = connect("current")
  await setImmediate()
  const pending = pendingStatus()
  app.reply(() => pending.promise)
  app.listeners.get("server.connected")?.()
  app.reply(async () => { throw new Error("unloaded") })
  app.listeners.get("config.updated")?.()
  pending.resolve({ mode: "enforce" })
  await setImmediate()
  assert.deepEqual(app.shown, [{ mode: "enforce" }, undefined])
  app.watch.open(() => "Auto mode")
  assert.deepEqual(app.dialog, [])
  app.watch.dispose()
})

test("the footer recovers when the server registers the plugin after the first status request", async () => {
  const app = connect("current")
  await setImmediate()
  app.reply(async () => { throw new Error("rpc.unavailable") })
  app.listeners.get("server.connected")?.()
  await setImmediate()
  assert.equal(app.shown.at(-1), undefined)
  app.reply(async () => ({ mode: "enforce", quickModel: "test/main#low" }))
  app.listeners.get("plugin.updated")?.()
  await setImmediate()
  assert.deepEqual(app.shown.at(-1), { mode: "enforce", quickModel: "test/main#low" })
  app.watch.dispose()
  assert.equal(app.listeners.size, 0)
})

test("the home screen never requests another session's activity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = connect()
  await setImmediate()
  app.watch.open(() => "Auto mode")
  await setImmediate()
  t.mock.timers.tick(5_000)
  assert.deepEqual(app.reads, [[{}, { location: { directory: "/work" } }]])
  app.watch.dispose()
})

test("the dialog names one reviewer and shows the two passes in order", () => {
  const status: Status = { mode: "enforce", quickModel: "test/main#low", fullModel: "test/main#medium" }
  assert.deepEqual(reviewSettings(status), {
    model: "test/main", passes: "Quick pass (low) → Full review (medium) if needed",
  })
  assert.deepEqual(reviewSettings({ ...status, quickModel: "other/fast#minimal" }), {
    model: "other/fast → test/main", passes: "Quick pass (minimal) → Full review (medium) if needed",
  })
  assert.deepEqual(reviewSettings({ ...status, quickModel: "a/team/model#low", fullModel: "a/team/model#medium" }), {
    model: "a/team/model", passes: "Quick pass (low) → Full review (medium) if needed",
  })
  assert.equal(reviewSettings({ mode: "log", quickModel: "a/b", fullModel: "a/b" })?.passes, "Quick pass → Full review if needed")
})

test("the dialog omits the quick pass when disabled and the reviewer when misconfigured", () => {
  assert.deepEqual(reviewSettings({ mode: "log", fullModel: "test/main#medium", quickModel: null }), {
    model: "test/main", passes: "Full review (medium) only",
  })
  assert.equal(reviewSettings({ mode: "misconfigured" }), undefined)
})

test("the dialog shows the backup provider and both limits only when configured", () => {
  assert.equal(backupSettings({ mode: "enforce" }), undefined)
  const settings: Status = { mode: "enforce", backupModel: "other/backup#low", timeoutMs: 180_000, backupTimeoutMs: 90_000 }
  assert.match(backupSettings(settings) ?? "", /model timeout.*Full.*other\/backup#low.*180 s.*90 s/)
})

test("log mode distinguishes recommendations from actions taken", () => {
  assert.equal(decisionLabel("enforce", "allow"), "Allowed")
  assert.equal(decisionLabel("enforce", "ask"), "Asked")
  assert.equal(decisionLabel("enforce", "deny"), "Denied")
  assert.equal(decisionLabel("log", "allow"), "Would allow")
  assert.equal(decisionLabel("log", "ask"), "Would ask")
  assert.equal(decisionLabel("log", "deny"), "Would deny")
  assert.equal(decisionLabel("enforce"), "Checking")
})
