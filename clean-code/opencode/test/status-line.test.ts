// The footer and its dialog share one read-only subscription to the visible session.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { Status } from "../rpc.ts"
import { actualModel, attemptLabel, configuredModels, historyModel } from "../model-lines.ts"
import { explanation, headline, historyLine, historySummary, lastResult } from "../review-summary.ts"
import { footerTone, label, watchReview } from "../status-line.ts"

const idle: Status = { model: "provider/model#low", state: "idle", files: [], findings: [], durationMs: 0 }
const finding = { path: "time.js", line: 1, rule: "Dead code", reason: "Unused.", fix: "Remove it." }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test("only a completed model review can show a tick", () => {
  assert.equal(label(idle), "review: on")
  assert.equal(label({ ...idle, state: "no-changes" }), "review: skipped")
  assert.equal(label({ ...idle, state: "running", durationMs: 34_999 }), "review: 34s")
  assert.equal(label({ ...idle, state: "clean" }), "review: ✓")
  assert.equal(label({ ...idle, state: "findings", findings: [finding] }), "review: 1 sent")
  assert.equal(label({ ...idle, state: "findings", findings: [finding, finding] }), "review: 2 sent")
  assert.equal(label({ ...idle, state: "local" }), "review: local")
  assert.equal(label({ ...idle, state: "cancelled" }), "review: cancelled")
  for (const state of ["timeout", "failed", "delivery-failed", "route-error", "invalid", "partial", "baseline"] as const) {
    assert.equal(label({ ...idle, state }), "review: ⚠")
  }
  assert.equal(label({ ...idle, state: "failed", findings: [finding] }), "review: ⚠ 1 finding")
})

test("the footer separates findings sent from fixes verified without claiming a full clean review", () => {
  const recheck = { resolved: 1, open: 0, unverified: 0 }
  const resolved: Status = { ...idle, state: "resolved", recheck, findings: [{ ...finding, resolution: "resolved" }] }
  assert.equal(label(resolved), "review: resolved")
  assert.equal(footerTone(resolved), "success")
  assert.equal(headline(resolved), "1 resolved")
  assert.match(explanation(resolved), /original finding/)
  const open: Status = { ...resolved, state: "open", recheck: { ...recheck, open: 1 } }
  assert.equal(label(open), "review: 1 open")
  assert.equal(footerTone(open), "warning")
  assert.equal(headline(open), "1 open · 1 resolved")
  const unknown: Status = { ...resolved, state: "unverified", recheck: { ...recheck, unverified: 1 } }
  assert.equal(label(unknown), "review: ⚠ unverified")
  assert.equal(footerTone(unknown), "error")
  assert.equal(headline(unknown), "1 unverified · 1 resolved")
  assert.equal(label({ ...unknown, state: "invalid" }), "review: ⚠ unverified")
  assert.match(headline({ ...unknown, state: "invalid" }), /Invalid reply/)
})

test("a recheck looks different from an initial review during the agent and model waits", () => {
  const recheck = { resolved: 0, open: 0, unverified: 1 }
  const pending: Status = { ...idle, state: "pending", recheck }
  assert.equal(label(pending), "review: pending")
  assert.equal(headline(pending), "Recheck pending")
  const running: Status = { ...pending, state: "running", phase: "model", durationMs: 3200 }
  assert.equal(label(running), "review: recheck 3s")
  assert.match(headline(running), /Rechecking/)
  assert.equal(footerTone(running), "base")
})

test("a failed correction check does not imply another delivery or a clean result", () => {
  const failed: Status = { ...idle, state: "failed", recheck: { resolved: 0, open: 0, unverified: 1 } }
  assert.equal(headline(failed), "Recheck failed · 1 unverified")
  assert.doesNotMatch(explanation(failed), /can still reach|clean/)
  assert.equal(footerTone(failed), "error")
  assert.equal(label(failed), "review: ⚠ unverified")
})

test("an incomplete recheck shows the reason and counts without masking the original review", () => {
  const recheck = { resolved: 0, open: 0, unverified: 1 }
  for (const state of ["baseline", "route-error", "invalid", "timeout", "overdue", "cancelled"] as const) {
    const status = { ...idle, state, recheck }
    assert.match(headline(status), /Recheck.*1 unverified/, state)
    assert.doesNotMatch(explanation(status), /this review|The review /, state)
  }
  const partial: Status = { ...idle, state: "partial", recheck: { resolved: 1, open: 0, unverified: 0 } }
  assert.equal(headline(partial), "Incomplete recheck · 1 resolved")
  assert.match(explanation(partial), /original review/)
  assert.equal(footerTone(partial), "error")
  assert.equal(label(partial), "review: ⚠")
})

test("activity explains an unlisted finding without naming an unreadable file", () => {
  const changed: Status = {
    ...idle, state: "unverified", recheck: { resolved: 1, open: 0, unverified: 1 },
    findings: [{ ...finding, resolution: "resolved" }],
  }
  assert.match(explanation(changed), /No readable change for 1 original finding\./)
  assert.match(explanation({ ...changed, state: "partial" }), /No readable change for 1 original finding\./)
  const modelUnsure: Status = { ...changed, findings: [...changed.findings, { ...finding, line: 2, resolution: "unverified" }] }
  assert.doesNotMatch(explanation(modelUnsure), /No readable change/)
})

test("pending edits, active work and completed reviews have distinct footer colours", () => {
  assert.equal(footerTone({ ...idle, state: "pending" }), "warning")
  assert.equal(footerTone({ ...idle, state: "running", phase: "delivery" }), "base")
  assert.equal(footerTone({ ...idle, state: "clean" }), "success")
  for (const state of ["local", "findings"] as const) {
    assert.equal(footerTone({ ...idle, state, findings: [finding] }), "success")
  }
  for (const state of ["idle", "local", "cancelled", "no-changes"] as const) {
    assert.equal(footerTone({ ...idle, state }), "muted")
  }
})

test("a partial or failed review stays red even when the agent received a local finding", () => {
  for (const state of ["timeout", "failed", "delivery-failed", "route-error", "invalid", "partial", "baseline", "overdue"] as const) {
    assert.equal(footerTone({ ...idle, state }), "error", state)
    assert.equal(footerTone({ ...idle, state, findings: [finding] }), "error", state)
  }
})

test("pending leaves room for Auto Mode and the interrupt hint", () => {
  const pending = { ...idle, state: "pending" } as const
  assert.equal(label(pending), "review: pending")
  assert.equal(label(pending, 94), "review: pending")
  assert.equal(label(pending, 93), "review…")
  assert.equal(label(pending, 86), "review…")
  assert.equal(label(pending, 80), "R…")
})

test("local checks and old history with zero calls do not claim a model ran", () => {
  const route = [{ model: "provider/model#low", timeoutMs: 240_000 }]
  const status: Status = { ...idle, state: "local", route }
  assert.deepEqual(configuredModels(status), ["Primary: provider/model#low · 4m", "Backup: not configured"])
  assert.equal(actualModel(status), "No model used")
  const entry = { state: "local", finishedAt: 1, model: "provider/model#low", modelCalls: 0, durationMs: 50, findingCount: 0 } as const
  assert.equal(historyModel(entry), "No model used")
  assert.equal(historyModel({ ...entry, state: "clean", modelCalls: 1 }), "provider/model#low")
})

test("a rejected primary explains why the reviewer sent no model request", () => {
  const route = [{ model: "cloud/fast", timeoutMs: 300_000 }]
  for (const outcome of ["blocked", "incompatible"] as const) {
    const status: Status = {
      ...idle, state: "route-error", route,
      attempts: [{ tier: 0, model: "cloud/fast", durationMs: 0, reason: "primary", outcome }],
    }
    assert.equal(actualModel(status), "No model used")
    assert.match(attemptLabel(status.attempts![0]), /provider not allowed|model or effort unavailable/)
  }
})

test("recent results count completed model reviews separately from calls without a verdict", () => {
  const states = ["local", "findings", "clean", "partial", "cancelled", "timeout", "route-error", "no-changes"] as const
  const rows = states.map(state => ({
    state, model: "provider/model", finishedAt: 1, durationMs: 500, findingCount: state === "findings" ? 1 : 0,
    modelCalls: ["local", "route-error", "no-changes"].includes(state) ? 0 : 2,
  }))
  assert.equal(historySummary(rows), "2 model reviews · 1 local · 1 skipped · 1 cancelled · 3 incomplete")
})

test("history distinguishes a silent recheck from another review or note", () => {
  const row = {
    state: "resolved", model: "provider/model", finishedAt: 1, durationMs: 50, findingCount: 0, modelCalls: 1,
    recheck: { resolved: 1, open: 0, unverified: 0 },
  } as const
  assert.match(historySummary([row]), /^0 model reviews · 1 recheck · .*0 incomplete$/)
  assert.match(historyLine(row), /recheck · 1 resolved/)
  assert.doesNotMatch(historyLine(row), /queued/)
  assert.match(lastResult({ ...idle, history: [row] })!, /Recheck: 1 resolved/)
})

test("a failed recheck stays distinct from the original review in history and when idle", () => {
  const row = {
    state: "failed", model: "provider/model", finishedAt: 1, durationMs: 50, findingCount: 0, modelCalls: 1,
    recheck: { resolved: 0, open: 0, unverified: 1 },
  } as const
  assert.match(historyLine(row), /recheck · Failed · 1 unverified/)
  assert.match(lastResult({ ...idle, history: [row] })!, /Recheck: Failed · 1 unverified/)
  assert.match(historySummary([row]), /1 incomplete/)
})

test("a scheduled backup is distinct from the session primary, even when the schedule later changes", () => {
  const route = [
    { model: "session", timeoutMs: 3_600_000 },
    { model: "cloud/fast", timeoutMs: 300_000, windows: ["Mon 12:00–18:00 UTC: other/light"] },
  ]
  const status: Status = {
    ...idle, state: "clean", model: "other/light", route,
    attempts: [
      { tier: 0, model: "local/slow", outcome: "timeout", durationMs: 3_600_000, reason: "primary" },
      { tier: 1, model: "other/light", outcome: "answered", durationMs: 30_000, reason: "timeout", window: 1 },
    ],
  }
  assert.ok(configuredModels(status).includes("Primary: local/slow · 60m"))
  assert.equal(actualModel(status), "Used: Backup 1 · other/light")
  assert.match(attemptLabel(status.attempts![1]), /window 1.*tokens not reported/)
})

test("the selected backup window refreshes on opening even with history off", async () => {
  const app = connect()
  const backup = { model: "cloud/fast", timeoutMs: 300_000, windows: ["Mon 12:00–18:00 UTC: other/light"] }
  const primary = { model: "provider/model#low", timeoutMs: 3_600_000 }
  app.reply(async () => ({ ...idle, route: [primary, backup] }))
  app.update()
  await settle()
  app.reply(async () => ({ ...idle, route: [primary, { ...backup, window: 1 }] }))
  app.watch.open(() => "Review")
  await settle()
  const lines = configuredModels(app.shown.at(-1)!)
  assert.ok(lines.includes("  Window 1: Mon 12:00–18:00 UTC: other/light · now"))
  app.watch.dispose()
})

function connect(size?: () => void) {
  let read = async (): Promise<Partial<Status>> => idle
  const shown: (Status | undefined)[] = []
  const calls: object[] = []
  const updates = new Set<(event: object) => void>()
  const listeners = new Map<string, (event?: object) => void>()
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
      on(name: string, listener: (event?: object) => void) {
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
        set(options: object) {
          size?.()
          dialogs.push(options)
        },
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

async function pendingReview() {
  const app = connect()
  app.reply(async () => ({ ...idle, state: "pending" }))
  app.update()
  await settle()
  return app
}

test("pending edits have no clock or deadline while Build is busy", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const app = await pendingReview()
  t.mock.timers.tick(4 * 60 * 60 * 1000)
  assert.deepEqual(app.shown.map(status => status?.state), ["pending"])
  assert.equal(app.calls.length, 2)
  app.watch.dispose()
})

test("a missed pending update gets one recovery read after this session goes idle", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const app = await pendingReview()
  app.reply(async () => idle)
  const onIdle = app.listeners.get("session.idle")!
  onIdle({ data: { sessionID: "other" } })
  onIdle({ data: { sessionID: "current" }, location: { directory: "/other" } })
  t.mock.timers.tick(60_000)
  assert.equal(app.calls.length, 2)
  onIdle({ data: { sessionID: "current" } })
  t.mock.timers.tick(60_000)
  await settle()
  assert.equal(app.shown.at(-1)?.state, "idle")
  assert.equal(app.calls.length, 3)
  app.watch.dispose()
})

test("a normal completion cancels the pending recovery read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const app = await pendingReview()
  app.listeners.get("session.idle")!({ data: { sessionID: "current" } })
  app.reply(async () => ({ ...idle, state: "clean" }))
  app.update()
  await settle()
  t.mock.timers.tick(60_000)
  assert.equal(app.calls.length, 3)
  assert.equal(app.shown.at(-1)?.state, "clean")
  app.watch.dispose()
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
  assert.deepEqual(app.dialogs, ["Review", { size: "large", centered: true }])
  assert.equal(app.calls.length, 1)
  app.reply(async () => { throw new Error("disconnected") })
  app.update()
  await settle()
  assert.equal(app.shown.at(-1), undefined)
  assert.equal(app.dialogs.at(-1), "closed")
  app.watch.dispose()
})

test("a sizing error closes the review dialog and allows another attempt", async () => {
  let attempts = 0
  const app = connect(() => {
    if (++attempts === 1) throw new Error("unavailable")
  })
  await settle()
  assert.throws(() => app.watch.open(() => "First"), /unavailable/)
  app.watch.open(() => "Second")
  assert.deepEqual(app.dialogs, ["First", "closed", "Second", { size: "large", centered: true }])
  app.watch.dispose()
})

test("only an open dialog asks for history and closing it stops those reads", async () => {
  const app = connect()
  app.reply(async () => ({ ...idle, historyEnabled: true }))
  app.update()
  await settle()
  const options = { location: { directory: "/project" } }
  const details = [{ sessionID: "current", includeHistory: true }, options]
  assert.deepEqual(app.calls.at(-1), [{ sessionID: "current" }, options])
  app.watch.open(() => "Review")
  await settle()
  assert.deepEqual(app.calls.at(-1), details)
  app.update()
  assert.deepEqual(app.calls.at(-1), details)
  app.dismiss()
  app.update()
  assert.deepEqual(app.calls.at(-1), [{ sessionID: "current" }, options])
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
