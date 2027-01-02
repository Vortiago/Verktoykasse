// A fake OpenCode host controls the order of tool hooks, input, model replies and idle events.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { followTurns } from "../turns.ts"
import type { Generate } from "../reviewer.ts"
import type { Status } from "../rpc.ts"

type Hook = (event: object) => unknown
const model = { providerID: "local", id: "session", variant: "high" }
const path = "time.js"
const quote = "const unused = 1;"
const code = [quote, ...Array.from({ length: 9 }, (_, n) => `show(${n});`)].join("\n")
const finding = { path, line: 1, quote, rule: "Dead code", reason: "No caller.", fix: "Remove the unused local." }

async function host(t: TestContext, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "review-host-"))
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    rmSync(directory, { recursive: true })
  })
  execFileSync("git", ["init", "-q"], { cwd: directory })
  const hooks = new Map<string, Hook>()
  const hook = async (name: string, fn: Hook) => void hooks.set(name, fn)
  const sessionID = "ses_root"
  const session = {
    id: sessionID, agent: "build", location: { directory }, outcome: "succeeded", model,
    time: { busy: 1, idle: 2 }, parentID: undefined as string | undefined,
  }
  const messages: object[] = []
  const calls: Parameters<Generate>[0][] = []
  const notes: { text: string, id: string, delivery: string, metadata: object }[] = []
  const updates: object[] = []
  const saved = new Map<string, unknown>()
  const storageCalls: string[] = []
  let status: (input: { sessionID?: string, includeHistory?: boolean }) => Promise<Status>
  let answer: () => Promise<unknown> = async () => ({ findings: [finding] })
  const ctx = {
    options, location: { directory }, tool: { hook },
    model: {
      list: async () => ({
        data: [model, { providerID: "provider", id: "model" }, { providerID: "other", id: "light" },
          { providerID: "local", id: "selected" }].map(item => ({
          ...item, enabled: true, variants: [{ id: "low" }, { id: "high" }], capabilities: { input: ["text"], output: ["text"] },
        })),
      }),
    },
    storage: {
      async get(key: string) {
        storageCalls.push("get")
        return saved.get(key)
      },
      async set(key: string, value: unknown) {
        storageCalls.push("set")
        saved.set(key, structuredClone(value))
      },
      async remove(key: string) {
        storageCalls.push("remove")
        saved.delete(key)
      },
    },
    rpc: {
      async register(contract: { id: string }, methods: { status: typeof status }) {
        assert.equal(contract.id, "clean-code-review")
        status = methods.status
        return { events: { emit: async (name: string, data: object) => void updates.push({ name, data }) } }
      },
    },
    agent: { get: async () => ({ data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }) },
    permission: { hook, assert: async (_request: { agent: string }) => {} },
    session: {
      hook, context: async () => messages, get: async () => session, list: async () => ({ data: [] }),
      synthetic: async (note: typeof notes[number]) => void notes.push(note),
    },
    experimental: { generate: { text: async (input: typeof calls[number]) => {
      calls.push(input)
      return { text: JSON.stringify(await answer()) }
    } } },
  }
  const dispatch = await followTurns(ctx as unknown as Context, controller.signal)
  const run = async (name: string, event: object = {}) => hooks.get(name)!(Object.assign(event, { sessionID }))
  return {
    ctx, session, calls, notes, directory, controller, run, updates, saved, storageCalls,
    status: (id = sessionID) => status({ sessionID: id, includeHistory: true }),
    footer: () => status({ sessionID }),
    reply: (fn: typeof answer) => { answer = fn },
    async prompt(messageID = "msg_request", source?: string) {
      const metadata = { source }
      await run("prompt", { messageID, metadata, prompt: { text: "Original request" } })
      messages.push({ id: messageID, type: "user", text: "Original request", metadata })
    },
    async write(content = code, name = path) {
      const event = { agent: session.agent, tool: "write", input: { path: name }, messageID: "msg_build", id: "write" }
      await run("execute.before", event)
      writeFileSync(join(directory, name), content)
      await run("execute.after", { ...event, status: "completed" })
    },
    idle: (background: object[] = []) => run("experimental.idle", { background }),
    emit(type = "session.execution.succeeded", data = {}, created = Date.now()) {
      if (type === "session.execution.succeeded") session.time.idle = created
      return dispatch({ type, created, data: { sessionID, ...data } } as Parameters<typeof dispatch>[0])
    },
  }
}

test("the status follows a review and exposes only the findings queued for Build", async t => {
  const app = await host(t, { model: "provider/model#low" })
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  app.reply(async () => {
    started.resolve()
    await finish.promise
    return { findings: [{ ...finding, extra: "raw model data" }] }
  })
  await app.prompt()
  assert.equal((await app.status()).state, "idle")
  await app.write()
  assert.deepEqual(await app.status(), {
    state: "pending", model: "provider/model#low", durationMs: 0, files: [], findings: [],
    route: [{ model: "provider/model#low", timeoutMs: 240_000 }],
  })
  assert.deepEqual(await app.status("ses_other"), {})
  assert.equal(app.calls.length, 0)
  await app.idle()
  const pending = app.emit()
  await started.promise
  const running = await app.status()
  assert.equal(running.state, "running")
  assert.equal(running.model, "provider/model#low")
  assert.ok(running.remainingMs && running.remainingMs >= 239_000)
  assert.deepEqual(running.files, [path])
  assert.deepEqual(running.findings, [])
  assert.equal(app.notes.length, 0)
  finish.resolve()
  await pending
  const completed = await app.status()
  assert.equal(completed.state, "findings")
  assert.ok(completed.durationMs >= running.durationMs)
  assert.deepEqual(completed.findings, [{ path, line: 1, rule: finding.rule, reason: finding.reason, fix: finding.fix }])
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 1)
  assert.deepEqual(app.updates, Array(7).fill({ name: "updated", data: { sessionID: app.session.id } }))
  await app.prompt("msg_followup", "clean-code-review")
  assert.deepEqual(await app.status(), completed)
  await app.prompt("msg_second")
  assert.equal((await app.status()).state, "idle")
})

test("disabled history neither reads nor writes storage, even when earlier results exist", async t => {
  for (const options of [{}, { history: false }]) {
    const app = await host(t, options)
    await app.prompt()
    await app.write()
    await app.idle()
    await app.emit()
    assert.equal((await app.status()).state, "findings")
    await app.prompt("msg_next")
    assert.equal((await app.status()).history, undefined)
    await app.emit("session.deleted")
    assert.deepEqual(app.storageCalls, [])
  }
})

test("history survives a new request and stores only the outcome and counts of a multi-call review", async t => {
  const app = await host(t, { history: true, model: "provider/model#low" })
  let calls = 0
  app.ctx.experimental.generate.text = async () => {
    const answer = ++calls === 1 ? { lookups: [{ symbol: "show" }] } : { findings: [finding] }
    return { text: JSON.stringify(answer) }
  }
  await app.prompt()
  await app.write()
  assert.deepEqual((await app.status()).history, [])
  await app.idle()
  const start = Date.now()
  await Promise.all([app.emit(), app.emit()])
  const completed = await app.status()
  await app.prompt("msg_next")
  const next = await app.status()
  assert.equal(next.state, "idle")
  assert.equal(next.history?.length, 1)
  const entry = next.history[0]
  assert.ok(entry.finishedAt >= start && entry.finishedAt <= Date.now())
  assert.deepEqual(entry, {
    finishedAt: entry.finishedAt, durationMs: Math.round(completed.durationMs), model: "provider/model#low",
    state: "findings", findingCount: 1, modelCalls: 2, tier: 0, fileCount: 1, addedLines: 10, lookups: 1,
  })
  assert.deepEqual([...app.saved.values()], [[entry]])
  assert.doesNotMatch(JSON.stringify([...app.saved]), /time\.js|Dead code|unused|msg_request|review-host-|ses_root/)
  assert.equal(calls, 2)
  assert.equal(app.notes.length, 1)
})

test("the footer leaves history in storage until the eligible session opens its dialog", async t => {
  const app = await host(t, { history: true })
  const status = await app.footer()
  assert.equal(status.historyEnabled, true)
  assert.equal(status.history, undefined)
  assert.deepEqual(await app.status("ses_other"), {})
  app.session.parentID = "ses_parent"
  assert.deepEqual(await app.status(), {})
  assert.deepEqual(app.storageCalls, [])
})

test("a session that moves during a history read cannot see the result", async t => {
  const app = await host(t, { history: true })
  app.ctx.storage.get = async () => {
    app.session.location.directory = "/other"
    return []
  }
  assert.deepEqual(await app.status(), {})
})

test("a stalled history read cannot hide the live status", { timeout: 3_000 }, async t => {
  const app = await host(t, { history: true })
  app.ctx.storage.get = async () => new Promise(() => {})
  const status = await app.status()
  assert.equal(status.state, "idle")
  assert.equal(status.historyUnavailable, true)
})

test("deleting a session removes its stored history", async t => {
  const app = await host(t, { history: true })
  await app.prompt()
  await app.write("one()")
  await app.idle()
  await app.emit()
  assert.equal((await app.status()).history?.length, 1)
  await app.emit("session.deleted")
  assert.deepEqual((await app.status()).history, [])
  assert.equal(app.saved.size, 0)
})

test("a cancelled model review is recorded once and a replaced pending edit leaves no history", async t => {
  const app = await host(t, { history: true })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  app.reply(async () => {
    started.resolve()
    await release.promise
    return { findings: [finding] }
  })
  await app.prompt()
  await app.write()
  await app.prompt("msg_replacement")
  await app.write(`${code.replaceAll("show", "display")}\ndisplay(9)`)
  await app.idle()
  const reviewing = app.emit()
  await started.promise
  assert.deepEqual((await app.status()).history, [])
  await app.prompt("msg_next")
  release.resolve()
  await reviewing
  const { history } = await app.status()
  assert.deepEqual(history?.map(item => [item.state, item.modelCalls, item.findingCount]), [["cancelled", 1, 0]])
  assert.deepEqual(app.notes, [])
})

test("a new prompt preserves the cancelled model wait, not time spent on earlier calls", async t => {
  const app = await host(t, { history: true, backups: [{ model: "other/light" }] })
  let now = 0
  t.mock.method(performance, "now", () => now)
  const waiting = Promise.withResolvers<void>()
  let calls = 0
  app.ctx.experimental.generate.text = async () => {
    if (++calls === 1) {
      now += 1_000
      return { text: '{"lookups":[{"symbol":"show"}]}' }
    }
    waiting.resolve()
    return new Promise<never>(() => {})
  }
  await app.prompt()
  await app.write()
  await app.idle()
  const review = app.emit()
  await waiting.promise
  now += 2_500
  await app.prompt("msg_next")
  await review
  const result = await app.status()
  assert.equal(result.state, "cancelled")
  assert.equal(result.cancelReason, "new-request")
  assert.equal(result.history?.[0].cancelReason, "new-request")
  assert.deepEqual(result.attempts?.map(item => [item.outcome, item.durationMs]), [
    ["answered", 1_000], ["cancelled", 2_500],
  ])
  assert.equal(calls, 2)
})

test("only a successful tracked edit marks the current request pending, once", async t => {
  const app = await host(t)
  await app.prompt()
  await app.run("model.request", { agent: "build", kind: "primary", model })
  const edit = { agent: "build", tool: "edit", input: { path }, messageID: "msg_step", id: "edit" }
  const shell = { ...edit, id: "shell", tool: "shell", input: { command: "git status" } }
  const outside = { ...edit, id: "outside", input: { path: join(tmpdir(), path) } }
  for (const event of [shell, outside]) {
    await app.run("execute.before", event)
    await app.run("execute.after", { ...event, status: "completed" })
  }
  await app.run("execute.before", edit)
  assert.equal((await app.status()).state, "idle")
  await app.run("execute.after", { ...edit, status: "error" })
  assert.deepEqual(app.updates, [])
  await app.run("execute.before", edit)
  writeFileSync(join(app.directory, path), code)
  await app.run("execute.after", { ...edit, status: "completed" })
  const pending = await app.status()
  assert.equal(pending.state, "pending")
  assert.equal(pending.model, "local/session#high")
  await app.run("experimental.step")
  await app.emit("session.compaction.ended")
  await app.write(code + "\nmore()")
  assert.equal((await app.status()).state, "pending")
  assert.equal(app.updates.length, 1)
  assert.equal(app.calls.length, 0)
})

test("the pending dialog follows a change of Build model unless the reviewer has an override", async t => {
  for (const override of [undefined, "provider/model#low"]) {
    const app = await host(t, { model: override })
    await app.prompt()
    const primary = { agent: "build", kind: "primary", model }
    await app.run("model.request", primary)
    await app.write()
    await app.run("model.request", { ...primary, model: { ...model } })
    const next = { ...model, id: "next" }
    await app.run("model.request", { ...primary, model: next })
    assert.equal((await app.status()).model, override ?? "local/next#high")
    assert.equal(app.updates.length, override ? 1 : 2)
    assert.deepEqual(app.calls, [])
  }
})

test("an older edit finishing during a new request cannot mark it pending", async t => {
  const app = await host(t)
  const edit = { tool: "write", agent: "build", id: "write", messageID: "msg_old", input: { path } }
  await app.prompt()
  await app.run("execute.before", edit)
  await app.prompt("msg_new")
  const current = { ...edit, messageID: "msg_current" }
  await app.run("execute.before", current)
  await app.run("execute.after", { ...edit, status: "completed" })
  assert.equal((await app.status()).state, "idle")
  await app.run("execute.after", { ...current, status: "completed" })
  assert.equal((await app.status()).state, "pending")
  await app.prompt("msg_next")
  assert.equal((await app.status()).state, "idle")
})

test("a reverted edit leaves a distinct no-changes result without a model call", async t => {
  const app = await host(t, { history: true })
  writeFileSync(join(app.directory, path), code)
  await app.prompt()
  await app.write("temporary()")
  assert.equal((await app.status()).state, "pending")
  await app.write(code)
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "no-changes")
  assert.deepEqual(result.history?.map(row => [row.state, row.modelCalls]), [["no-changes", 0]])
  assert.equal(app.calls.length, 0)
  assert.equal(app.updates.length, 2)
})

test("status reads cannot expose another session's files and permission changes discard the result", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  assert.equal((await app.status()).model, "local/session#high")
  assert.deepEqual(await app.status("ses_other"), {})
  app.session.parentID = "ses_parent"
  assert.deepEqual(await app.status(), {})
  app.session.parentID = undefined
  await app.emit("session.permissions")
  assert.equal((await app.status()).state, "idle")
  assert.deepEqual((await app.status()).files, [])
})

test("only the status resolves worktree aliases to paths relative to the session", async t => {
  const app = await host(t)
  await app.prompt()
  const paths = ["first", "second"].map(folder => join(folder, path))
  for (const name of ["first", "second"]) {
    const cwd = join(app.directory, name)
    mkdirSync(cwd)
    execFileSync("git", ["init", "-q"], { cwd })
    const edit = { agent: "build", tool: "write", messageID: "msg_step", id: name, input: { path: join(name, path) } }
    await app.run("execute.before", edit)
    writeFileSync(join(cwd, path), code)
    await app.run("execute.after", { ...edit, status: "completed" })
  }
  const pending = await app.status()
  assert.equal(pending.state, "pending")
  assert.deepEqual(pending.files, [])
  assert.equal(app.updates.length, 1)
  app.reply(async () => ({ findings: [{ ...finding, path: "tree2/time.js" }] }))
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.deepEqual(result.files, paths)
  assert.deepEqual(result.additions, { [paths[0]]: 10, [paths[1]]: 10 })
  assert.equal(result.findings[0].path, paths[1])
  assert.match(app.calls[0].prompt, /tree2\/time\.js/)
  assert.doesNotMatch(app.calls[0].prompt, /second\/time\.js/)
})

test("the idle dialog distinguishes configured models and schedules from actual calls", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-04T13:00Z") })
  const app = await host(t, {
    model: "local/session#high", timeoutMs: 3_600_000,
    backups: [{
      model: "provider/model#low", timeoutMs: 300_000,
      schedule: { timeZone: "UTC", windows: [{ days: ["Mon", "Tue"], start: "12:00", end: "18:00", model: "other/light" }] },
    }],
  })
  const status = await app.status()
  assert.deepEqual(status.route, [
    { model: "local/session#high", timeoutMs: 3_600_000 },
    { model: "provider/model#low", timeoutMs: 300_000, windows: ["Mon, Tue 12:00–18:00 UTC: other/light"], window: 1 },
  ])
  assert.equal(status.attempts, undefined)
  t.mock.timers.tick(5 * 60 * 60 * 1_000)
  assert.equal((await app.status()).route?.[1].window, undefined)
  assert.equal(app.calls.length, 0)
})

test("a timeout during a follow-up sends the same evidence to one backup and delivers one verified note", async t => {
  const app = await host(t, { history: true, timeoutMs: 1_000, backups: [{ model: "other/light#low", timeoutMs: 1_000 }] })
  const inputs: Parameters<Generate>[0][] = []
  app.ctx.experimental.generate.text = async input => {
    inputs.push(input)
    if (inputs.length === 1) return { text: '{"lookups":[{"path":"time.js","start":1,"end":2}]}' }
    if (inputs.length === 2) return new Promise<never>(() => {})
    return { text: JSON.stringify({ findings: [finding] }) }
  }
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  assert.deepEqual(inputs.map(input => input.model.id), ["session", "session", "light"])
  assert.match(inputs[1].prompt, /Lookup result:.*const unused/)
  assert.equal(inputs[2].prompt, inputs[1].prompt)
  const result = await app.status()
  assert.equal(result.state, "findings")
  assert.equal(result.model, "other/light#low")
  assert.deepEqual(result.attempts?.map(item => [item.tier, item.model, item.outcome]), [
    [0, "local/session#high", "answered"], [0, "local/session#high", "timeout"], [1, "other/light#low", "answered"],
  ])
  assert.equal(result.history?.[0].model, "other/light#low")
  assert.equal(result.history?.[0].modelCalls, 3)
  assert.equal(result.history?.[0].tier, 1)
  assert.equal(app.notes.length, 1)
})

test("the dialog distinguishes lookups, the current model wait and delivery without showing the evidence", async t => {
  const app = await host(t)
  let now = 0
  t.mock.method(performance, "now", () => now)
  let looking: Status | undefined
  let waiting: Status | undefined
  let delivering: Status | undefined
  app.ctx.permission.assert = async () => {
    if (app.calls.length === 1) looking = await app.status()
  }
  app.ctx.experimental.generate.text = async input => {
    app.calls.push(input)
    if (app.calls.length === 1) {
      now += 800
      return { text: '{"lookups":[{"path":"time.js","start":1,"end":2}]}' }
    }
    now += 2_000
    waiting = await app.status()
    return { text: JSON.stringify({ findings: [finding] }) }
  }
  app.ctx.session.synthetic = async () => { delivering = await app.status() }
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  assert.equal(looking?.phase, "lookup")
  assert.equal(waiting?.phase, "model")
  assert.equal(waiting?.callStartedMs, 800)
  assert.equal(waiting?.durationMs, 2_800)
  assert.equal(delivering?.phase, "delivery")
  assert.deepEqual(delivering?.findings, [])
  assert.doesNotMatch(JSON.stringify([looking, waiting, delivering]), /unused|Lookup result|Dead code/)
  const result = await app.status()
  assert.equal(result.lookups, 1)
  assert.equal(result.phase, undefined)
  assert.equal(result.callStartedMs, undefined)
})

test("a blocked cloud backup is not counted as a model call or a clean review", async t => {
  const app = await host(t, {
    history: true, allowedProviders: ["local"], timeoutMs: 25, backups: [{ model: "other/light" }],
  })
  app.reply(() => new Promise(() => {}))
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "route-error")
  assert.deepEqual(result.attempts?.map(item => item.outcome), ["timeout", "blocked"])
  assert.equal(result.history?.[0].state, "route-error")
  assert.equal(result.history?.[0].modelCalls, 1)
  assert.equal(result.history?.[0].model, "local/session#high")
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 0)
})

test("a provider parsing error is a failed call, not an invalid review", async t => {
  const app = await host(t)
  app.reply(async () => { throw new SyntaxError("provider error") })
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  assert.equal((await app.status()).state, "failed")
})

test("a null lookup is an invalid answer", async t => {
  const app = await host(t)
  app.ctx.experimental.generate.text = async () => ({ text: '{"lookups":[null]}' })
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  assert.equal((await app.status()).state, "invalid")
})

for (const state of ["clean", "local", "timeout", "invalid", "failed", "cancelled"]) {
  test(`status reports ${state} without sending a note`, async t => {
    const app = await host(t, { history: true, timeoutMs: state === "timeout" ? 10 : undefined })
    app.reply(async () => {
      if (state === "timeout") return new Promise(() => {})
      if (state === "failed") throw new Error("private provider error")
      if (state === "invalid") return { findings: [{ ...finding, quote: "wrong line" }] }
      if (state === "cancelled") writeFileSync(join(app.directory, path), "changed()")
      return { findings: [] }
    })
    await app.prompt()
    await app.write(state === "local" ? "one()\n" : code)
    await app.idle()
    await app.emit()
    const result = await app.status()
    assert.equal(result.state, state)
    assert.doesNotMatch(JSON.stringify(result), /private provider error|wrong line/)
    assert.equal(app.calls.length, state === "local" ? 0 : 1)
    assert.equal(result.history?.length, 1)
    assert.equal(result.history[0].state, state)
    assert.equal(result.history[0].modelCalls, app.calls.length)
    assert.equal(result.history[0].findingCount, 0)
    assert.equal(result.history[0].model, "local/session#high")
    assert.deepEqual(app.notes, [])
  })
}

test("a clean model reply cannot hide a file omitted by the line limit", async t => {
  const app = await host(t)
  app.reply(async () => ({ findings: [] }))
  await app.prompt()
  await app.write()
  await app.write("large()\n".repeat(20_001), "large.js")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  const result = await app.status()
  assert.deepEqual(result.files, [path])
  assert.equal(result.state, "partial")
})

test("a model failure still shows a measured finding and the failure", async t => {
  const app = await host(t, { history: true })
  app.reply(async () => { throw new Error("unavailable") })
  await app.prompt()
  await app.write(`${code}\n${"// Too long.\n".repeat(5)}`)
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "failed")
  assert.equal(result.findings[0].rule, "Comment length")
  assert.equal(result.history?.[0].state, "failed")
  assert.equal(result.history?.[0].findingCount, 1)
  assert.equal(app.notes.length, 1)
})

test("a clean model reply cannot hide a measured finding", async t => {
  const app = await host(t)
  app.reply(async () => ({ findings: [] }))
  await app.prompt()
  await app.write(`${code}\n${"// Too long.\n".repeat(5)}`)
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "findings")
  assert.equal(result.findings[0].rule, "Comment length")
  assert.equal(app.notes.length, 1)
})

test("a failed baseline reports the skipped review even when the code changes", async t => {
  const app = await host(t, { history: true })
  const clock = t.mock.method(performance, "now", () => 500)
  app.ctx.session.context = async () => {
    clock.mock.mockImplementation(() => 2_000)
    throw new Error("session unavailable")
  }
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  const status = await app.status()
  assert.equal(status.state, "baseline")
  assert.equal(status.history?.[0].modelCalls, 0)
  assert.equal(status.history?.[0].durationMs, 1_500)
  assert.equal(app.calls.length, 0)
})

test("an earlier delivery cannot overwrite the next request's result", async t => {
  const app = await host(t, { history: true })
  const queued = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  app.ctx.session.synthetic = async note => {
    app.notes.push(note)
    queued.resolve()
    await done.promise
  }
  await app.prompt()
  await app.write()
  await app.idle()
  const pending = app.emit()
  await queued.promise
  await app.prompt("msg_new")
  await app.write(`${code}\nmore()`)
  await app.idle()
  await app.emit()
  done.resolve()
  await pending
  const status = await app.status()
  assert.equal(status.state, "local")
  assert.deepEqual(app.notes.map(note => note.id), ["msg_review_msg_request"])
  assert.deepEqual(status.history?.map(row => [row.state, row.findingCount]), [["findings", 1], ["local", 0]])
})

for (const event of ["session.deleted", "reload"]) {
  test(`a late delivery cannot write history after ${event}`, async t => {
    const app = await host(t, { history: true })
    const queued = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.ctx.session.synthetic = async () => {
      queued.resolve()
      await release.promise
    }
    await app.prompt()
    await app.write()
    await app.idle()
    const pending = app.emit()
    await queued.promise
    if (event === "reload") app.controller.abort()
    else await app.emit(event)
    release.resolve()
    await pending
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!app.storageCalls.includes("set"))
  })
}

test("revoking permissions clears live details but records the cancelled model call", async t => {
  const app = await host(t, { history: true })
  app.reply(async () => {
    await app.emit("session.permissions")
    return { findings: [finding] }
  })
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "idle")
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.history?.map(row => [row.state, row.modelCalls]), [["cancelled", 1]])
  assert.deepEqual(app.notes, [])
})

test("a failed delivery cannot claim that Build received findings", async t => {
  const app = await host(t, { history: true })
  app.ctx.session.synthetic = async () => { throw new Error("delivery failed") }
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit()
  const status = await app.status()
  assert.equal(status.state, "delivery-failed")
  assert.deepEqual(status.findings, [])
  assert.equal(status.history?.[0].state, "delivery-failed")
  assert.equal(status.history?.[0].findingCount, 0)
})

test("switching primary agents keeps pending edits and checks the new agent's permissions before review", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  app.session.agent = "plan"
  await app.emit("session.agent.selected", { agent: "plan" })
  assert.equal((await app.status()).state, "pending")
  app.ctx.permission.assert = async ({ agent }) => {
    if (agent === "plan") throw new Error("not permitted")
  }
  await app.idle()
  await app.emit()
  assert.equal((await app.status()).state, "no-changes")
  assert.deepEqual(app.calls, [])
})

type Host = Awaited<ReturnType<typeof host>>

async function deliverFinding(app: Host, content = code) {
  await app.prompt()
  await app.write(content)
  await app.idle()
  await app.emit()
  const inboxID = app.notes[0].id
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.run("experimental.step", { first: true })
  await app.emit("session.inbox.delivered", { inboxID })
}

const resolved = { results: [{ id: 1, status: "resolved" }] }

test("a delivered note owns one silent recheck of a one-line correction", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write(code.replace(`${quote}\n`, ""))
  assert.equal((await app.status()).state, "pending")
  app.reply(async () => resolved)
  await app.idle()
  await Promise.all([app.emit(), app.emit()])
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 0 })
  assert.equal(result.findings[0].resolution, "resolved")
  assert.deepEqual(result.history?.map(row => [row.state, row.findingCount, row.modelCalls]), [
    ["resolved", 0, 1], ["findings", 1, 1],
  ])
  assert.deepEqual(result.history?.[0].recheck, result.recheck)
  assert.doesNotMatch(JSON.stringify(result.history), /time\.js|unused|Dead code/)
  assert.doesNotMatch(JSON.stringify(result), /const unused/)
})

test("a correction can finish before the original delivery returns without reversing history", async t => {
  const app = await host(t, { history: true })
  const queued = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  app.ctx.session.synthetic = async note => {
    app.notes.push(note)
    queued.resolve()
    await release.promise
  }
  await app.prompt()
  await app.write()
  await app.idle()
  const delivery = app.emit()
  await queued.promise
  const inboxID = app.notes[0].id
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.emit("session.inbox.delivered", { inboxID })
  await app.write("show(1)")
  app.reply(async () => resolved)
  await app.idle()
  await app.emit()
  release.resolve()
  await delivery
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.history?.map(row => row.state), ["resolved", "findings"])
  assert.equal(app.notes.length, 1)
})

test("a new request during a pending recheck cannot restore the previous finding", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("show(1)")
  await app.prompt("msg_new")
  const result = await app.status()
  assert.equal(result.state, "idle")
  assert.deepEqual(result.findings, [])
  assert.equal(result.history?.length, 1)
})

test("a later sidecar notice cannot turn its own edits into a response to the review", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const inboxID = "msg_notice"
  await app.prompt(inboxID, "tasklist-sidecar")
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.emit("session.inbox.delivered", { inboxID })
  await app.run("experimental.step", { first: true })
  await app.write("differentTask()")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "findings")
  assert.equal(app.notes.length, 1)
})

test("a recheck cannot treat filtered source as an unchanged file or a successful fix", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("const password = 'example';")
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 1)
  assert.deepEqual(result.findings, [])
})

test("a lost correction baseline leaves the original finding unverified", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const get = app.ctx.session.get
  app.ctx.session.get = async () => { throw new Error("session unavailable") }
  await app.write("newCode()")
  app.ctx.session.get = get
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "baseline")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(result.history?.[0].recheck?.unverified, 1)
  assert.equal(app.calls.length, 1)
})

test("an oversized correction cannot exceed the review evidence limit or produce a verdict", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write(`show("${"x".repeat(100_000)}")`)
  app.reply(async () => resolved)
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "unverified")
})

test("a shell correction checks only the flagged file and never queues a still-open finding again", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const shell = { tool: "shell", input: { command: "format" }, agent: "build", messageID: "msg_fix", id: "format" }
  await app.run("execute.before", shell)
  writeFileSync(join(app.directory, path), `${code}\nshow(10);`)
  writeFileSync(join(app.directory, "other.js"), "unrelatedExample();")
  await app.run("execute.after", { ...shell, status: "completed" })
  app.reply(async () => ({ results: [{ id: 1, status: "open" }] }))
  await app.idle([{ kind: "shell", sessionID: app.session.id }])
  await app.emit()
  assert.equal(app.calls.length, 1)
  await app.run("experimental.step")
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "open")
  assert.deepEqual(result.recheck, { resolved: 0, open: 1, unverified: 0 })
  assert.equal(result.findings[0].resolution, "open")
  assert.deepEqual(result.files, [path])
  assert.match(app.calls[1].prompt, /Dead code/)
  assert.match(app.calls[1].prompt, /show\(10\)/)
  assert.doesNotMatch(app.calls[1].prompt, /other\.js|unrelatedExample|Original request/)
  await app.write("changedAgain()")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("unchanged and unrelated files keep the sent result without starting a recheck", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const sent = await app.status()
  await app.write(code, "other.js")
  assert.deepEqual(await app.status(), sent)
  await app.write(code)
  await app.idle()
  await app.emit()
  assert.deepEqual(await app.status(), sent)
  assert.equal(app.calls.length, 1)
})

test("a permission denial after editing leaves a correction unverified and discloses no evidence", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write("changed()")
  app.ctx.permission.assert = async () => { throw new Error("read denied") }
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.findings, [])
})

test("a correction still needs permission for the original path of a moved file", async t => {
  const app = await host(t)
  const draft = "draft.js"
  writeFileSync(join(app.directory, draft), "existing()\n")
  await app.prompt()
  const patchText = `*** Begin Patch\n*** Update File: ${draft}\n*** Move to: ${path}\n*** End Patch`
  await app.run("execute.before", { agent: "build", tool: "patch", input: { patchText } })
  writeFileSync(join(app.directory, path), code)
  rmSync(join(app.directory, draft))
  await app.idle()
  await app.emit()
  await app.emit("session.inbox.delivered", { inboxID: app.notes[0].id })
  app.ctx.agent.get = async () => ({ data: { permissions: [
    { action: "*", resource: "*", effect: "allow" }, { action: "read", resource: draft, effect: "deny" },
  ] } })
  await app.write("changed()")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  const result = await app.status()
  assert.equal(result.recheck?.unverified, 1)
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.findings, [])
})

test("a new primary agent cannot see the earlier agent's findings while a correction is armed", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  app.session.agent = "plan"
  app.ctx.permission.assert = async () => { throw new Error("read denied") }
  await app.emit("session.agent.selected", { agent: "plan" })
  const status = await app.status()
  assert.deepEqual(status.findings, [])
  assert.deepEqual(status.files, [])
  assert.equal(status.history?.[0].findingCount, 1)
  await app.write("changed()")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "unverified")
})

test("a changed file during a recheck invalidates even a resolved answer", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    writeFileSync(join(app.directory, path), code)
    return resolved
  })
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "cancelled")
  assert.equal(result.cancelReason, "evidence")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.notes.length, 1)
})

test("a read refusal during verification discards the verdict and the file names", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    app.ctx.permission.assert = async () => { throw new Error("read denied") }
    return resolved
  })
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "cancelled")
  assert.equal(result.cancelReason, "evidence")
  assert.equal(result.recheck?.unverified, 1)
  assert.doesNotMatch(JSON.stringify(result), /time\.js|unused/)
  assert.equal(result.history?.[0].fileCount, 1)
})

test("a new user request cancels a running recheck and owns the next result", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    await app.prompt("msg_next")
    return resolved
  })
  await app.idle()
  await app.emit()
  await app.write("nextRequest()")
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "local")
  assert.deepEqual(result.history?.map(row => row.state), ["local", "cancelled", "findings"])
  assert.equal(result.history?.[1].recheck?.unverified, 1)
  assert.equal(app.notes.length, 1)
})

test("an invalid recheck keeps the original issue unverified without trying the backup", async t => {
  const app = await host(t, { history: true, backups: [{ model: "other/light" }] })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => ({ findings: [] }))
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "invalid")
  assert.deepEqual(result.findings.map(item => [item.line, item.resolution]), [[1, "unverified"]])
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("a single recheck maps each result to its original finding, not the reply order", async t => {
  const app = await host(t, { history: true })
  const other = { ...finding, line: 2, quote: "show(0);", rule: "Names" }
  app.reply(async () => ({ findings: [finding, other] }))
  await deliverFinding(app)
  await app.write(code.replace(`${quote}\n`, ""))
  app.reply(async () => ({ results: [{ id: 2, status: "open" }, { id: 1, status: "resolved" }] }))
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "open")
  assert.deepEqual(result.findings.map(item => [item.line, item.resolution]), [[1, "resolved"], [2, "open"]])
  assert.deepEqual(result.recheck, { resolved: 1, open: 1, unverified: 0 })
  assert.deepEqual(result.history?.map(row => row.findingCount), [0, 2])
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("a correction to one of two flagged files leaves the other unverified and out of the prompt", async t => {
  const app = await host(t, { history: true })
  const other = { ...finding, path: "other.js", quote: "const untouched = 1;", reason: "No use for untouched." }
  app.reply(async () => ({ findings: [finding, other] }))
  await app.prompt()
  await app.write()
  await app.write(other.quote, other.path)
  await app.idle()
  await app.emit()
  await app.emit("session.inbox.delivered", { inboxID: app.notes[0].id })
  await app.write("show(1)")
  app.reply(async () => resolved)
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 2)
  assert.doesNotMatch(app.calls[1].prompt, /other\.js|untouched/)
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 1 })
  assert.deepEqual(result.history?.map(row => row.findingCount), [0, 2])
  assert.equal(app.notes.length, 1)
})

test("a duplicate verdict cannot resolve a missing finding", async t => {
  const app = await host(t)
  app.reply(async () => ({ findings: [finding, { ...finding, line: 2, quote: "show(0);" }] }))
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => ({ results: [resolved.results[0], resolved.results[0]] }))
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "invalid")
  assert.equal(result.recheck?.unverified, 2)
  assert.equal(app.notes.length, 1)
})

test("resolving a measured comment cannot turn a failed original review green", async t => {
  const app = await host(t, { history: true })
  app.reply(async () => { throw new Error("model unavailable") })
  await deliverFinding(app, `${code}\n${"// Too long.\n".repeat(5)}`)
  await app.write(code)
  await app.idle()
  await app.emit()
  const result = await app.status()
  assert.equal(result.state, "partial")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 0 })
  assert.deepEqual(result.history?.map(row => [row.state, row.modelCalls]), [["partial", 0], ["failed", 1]])
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 1)
})

test("only a recheck timeout retries the same prompt on the configured backup", async t => {
  const app = await host(t, {
    history: true, model: "provider/model#low", timeoutMs: 200, backups: [{ model: "other/light#low" }],
  })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => app.calls.length === 2 ? new Promise<never>(() => {}) : resolved)
  await app.idle()
  await app.emit()
  assert.deepEqual(app.calls.map(input => input.model.id), ["model", "model", "light"])
  assert.equal(app.calls[1].prompt, app.calls[2].prompt)
  assert.equal(app.notes.length, 1)
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.attempts?.map(item => item.outcome), ["timeout", "answered"])
  assert.equal(result.history?.[0].tier, 1)
})

for (const [lines, state] of [[4, "resolved"], [5, "open"]] as const) {
  test(`a local comment recheck stays local with ${lines} lines left`, async t => {
    const app = await host(t, { history: true })
    const comment = "// Explanation.\n"
    await deliverFinding(app, comment.repeat(6))
    assert.equal((await app.status()).state, "local")
    await app.write(comment.repeat(lines))
    await app.idle()
    await app.emit()
    assert.equal(app.calls.length, 0)
    assert.equal(app.notes.length, 1)
    const result = await app.status()
    assert.equal(result.state, state)
    assert.equal(result.findings[0].resolution, state)
    assert.equal(result.history?.[0].modelCalls, 0)
  })
}

test("a real Build request gets one queued synthetic note and the follow-up edit gets none", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  await app.idle()
  const finished = Date.now()
  await Promise.all([app.emit(undefined, {}, finished), app.emit(undefined, {}, finished + 1)])
  assert.equal(app.calls.length, 1)
  assert.deepEqual(app.calls[0].model, model)
  assert.equal(app.notes.length, 1)
  assert.match(app.notes[0].id, /^msg_/)
  assert.equal(app.notes[0].delivery, "queue")
  assert.deepEqual(app.notes[0].metadata, { source: "clean-code-review", requestID: "msg_request" })
  assert.match(app.notes[0].text, /time\.js:1/)
  assert.match(app.notes[0].text, /Remove the unused local/)
  await app.run("experimental.step", { first: true })
  await app.write(code + "\n" + code)
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
})

test("a clean result with an override makes one model call after the background work finishes", async t => {
  const app = await host(t, { model: "provider/model#low" })
  app.reply(async () => ({ findings: [] }))
  await app.prompt()
  await app.write()
  await app.idle([{ kind: "shell", sessionID: "ses_root" }])
  await app.emit()
  assert.equal(app.calls.length, 0)
  assert.equal((await app.status()).state, "pending")
  assert.equal((await app.status()).backgroundCount, 1)
  await app.run("experimental.step", { first: true })
  assert.equal((await app.status()).backgroundCount, undefined)
  await app.idle()
  await app.emit()
  assert.deepEqual(app.calls.map(call => call.model), [{ providerID: "provider", id: "model", variant: "low" }])
  assert.deepEqual(app.notes, [])
})

test("the selected Build model survives a title request when the session uses the default", async t => {
  const app = await host(t)
  Object.assign(app.session, { model: undefined })
  await app.prompt()
  await app.run("model.request", { agent: "build", kind: "primary", model })
  await app.run("model.request", { agent: "title", kind: "title", model: { ...model, id: "title" } })
  await app.write()
  await app.idle()
  await app.emit()
  assert.deepEqual(app.calls.map(call => call.model), [model])
})

for (const type of [
  "session.execution.failed", "session.execution.interrupted", "session.revert.staged", "session.archived", "session.permissions",
]) {
  test(`${type} invalidates a pending idle turn`, async t => {
    const app = await host(t)
    await app.prompt()
    await app.write()
    assert.equal((await app.status()).state, "pending")
    await app.idle()
    await app.emit(type)
    await app.emit()
    const interrupted = type === "session.execution.failed" || type === "session.execution.interrupted"
    assert.equal((await app.status()).state, interrupted ? "cancelled" : "idle")
    assert.deepEqual(app.calls, [])
  })
}

for (const agent of ["plan", "custom"]) {
  test(`${agent} gets one review with its own primary model and permissions`, async t => {
    const app = await host(t)
    app.session.agent = agent
    const checked = new Set<string>()
    app.ctx.permission.assert = async request => { checked.add(request.agent) }
    const primary = { ...model, id: "selected" }
    await app.prompt()
    await app.run("model.request", { agent, kind: "primary", model: primary })
    await app.write()
    assert.equal((await app.status()).state, "pending")
    await app.idle()
    await app.emit()
    assert.deepEqual([...checked], [agent])
    assert.deepEqual(app.calls.map(call => call.model), [primary])
    assert.equal(app.notes.length, 1)
    assert.equal((await app.status()).state, "findings")
  })
}

test("a session without an explicit agent uses the tool's agent for permission checks", async t => {
  const app = await host(t)
  Object.assign(app.session, { agent: undefined })
  const checked = new Set<string>()
  app.ctx.permission.assert = async request => { checked.add(request.agent) }
  await app.prompt()
  await app.run("execute.before", { agent: "writer", tool: "write", input: { path } })
  writeFileSync(join(app.directory, path), code)
  await app.idle()
  await app.emit()
  assert.deepEqual([...checked], ["writer"])
  assert.equal(app.notes.length, 1)
})

test("child sessions, other locations and sidecar prompts cannot start a review", async t => {
  for (const kind of ["child", "other", "tasklist-sidecar", "clean-code-review"]) {
    const app = await host(t)
    if (kind === "child") app.session.parentID = "ses_parent"
    if (kind === "other") app.session.location.directory = "/other"
    await app.prompt("msg_test", kind)
    await app.write()
    assert.deepEqual(app.updates, [], kind)
    await app.idle()
    await app.emit()
    assert.deepEqual(app.calls, [], kind)
  }
})

test("a success needs a matching idle hook and no queued input", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  await app.emit()
  await app.idle()
  await app.emit("session.execution.succeeded", {}, 1)
  await app.emit("session.inbox.enqueued", { inboxID: "msg_new" })
  await app.emit()
  assert.deepEqual(app.calls, [])
})

test("delivery confirms the request without loading the session history", async t => {
  const app = await host(t)
  let reads = 0
  app.ctx.session.context = async () => { reads++; return [] }
  await app.prompt()
  await app.emit("session.inbox.delivered", { inboxID: "msg_request" })
  await app.write()
  await app.idle()
  await app.emit()
  assert.equal(reads, 0)
  assert.equal(app.notes.length, 1)
})

test("a queued request survives an earlier interruption and owns only its own tools", async t => {
  const app = await host(t)
  const inboxID = "msg_next"
  await app.prompt()
  await app.run("prompt", { messageID: inboxID, delivery: "queue" })
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.write("existing()\n")
  await app.emit("session.execution.interrupted")
  await app.emit("session.inbox.delivered", { inboxID })
  await app.write(code + "\nexisting()\n")
  await app.idle()
  await app.emit()
  assert.equal(app.calls.length, 1)
  assert.doesNotMatch(app.calls[0].prompt, /\+11 existing\(\)/)
  assert.equal(app.notes[0].id, "msg_review_msg_next")
})

test("cancelling a queued notice releases the successful idle review once", async t => {
  const app = await host(t)
  const item = { inboxID: "msg_notice" }
  await app.prompt()
  await app.write()
  await app.idle()
  await app.emit("session.inbox.enqueued", item)
  await app.emit()
  assert.deepEqual(app.calls, [])
  await app.emit("session.inbox.cancelled", item)
  await app.emit("session.inbox.cancelled", item)
  assert.equal(app.notes.length, 1)
})

test("a new request releases Build while an earlier permission check is still waiting", { timeout: 2_000 }, async t => {
  const app = await host(t)
  const checking = Promise.withResolvers<void>()
  const stalled = Promise.withResolvers<void>()
  t.after(() => stalled.resolve())
  app.ctx.permission.assert = async () => {
    checking.resolve()
    await stalled.promise
  }
  writeFileSync(join(app.directory, path), "existing()\n")
  await app.prompt()
  const pending = app.run("execute.before", { agent: "build", tool: "write", input: { path } })
  await checking.promise
  await app.prompt("msg_next")
  await pending
  assert.deepEqual(app.calls, [])
})

for (const [reason, cause] of Object.entries({
  "changed code": "evidence", "new request": "new-request", compaction: "resumed", reload: undefined,
  "busy child": "child", "busy session": "resumed", "queued notice": "notice",
})) {
  test(`a pending review cannot interrupt ${reason}`, async t => {
    const app = await host(t)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.reply(async () => {
      started.resolve()
      await release.promise
      return { findings: [finding] }
    })
    await app.prompt()
    await app.write()
    await app.idle()
    const pending = app.emit()
    await started.promise
    if (reason === "changed code") writeFileSync(join(app.directory, path), "newer()\n")
    if (reason === "new request") await app.prompt("msg_next")
    if (reason === "compaction") await app.emit("session.compaction.ended")
    if (reason === "reload") app.controller.abort()
    if (reason === "busy child") Object.assign(app.ctx.session, { list: async () => ({ data: [{ time: { busy: Date.now() } }] }) })
    if (reason === "busy session") app.session.time.busy = app.session.time.idle + 1
    if (reason === "queued notice") await app.emit("session.inbox.enqueued", { inboxID: "msg_new" })
    release.resolve()
    await pending
    assert.equal(app.calls.length, 1)
    assert.deepEqual(app.notes, [])
    if (cause) {
      const result = await app.status()
      assert.equal(result.state, "cancelled")
      assert.equal(result.cancelReason, cause)
    }
    if (reason === "new request") {
      await app.idle()
      await app.emit()
      assert.equal((await app.status()).state, "idle")
      assert.deepEqual((await app.status()).files, [])
    }
  })
}

test("a changed idle time cancels a note even if the host updates its session in place", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  await app.idle()
  const created = Date.now() + 100
  app.reply(async () => {
    app.session.time.idle = created - 1
    return { findings: [finding] }
  })
  await app.emit("session.execution.succeeded", {}, created)
  assert.equal((await app.status()).cancelReason, "resumed")
  assert.deepEqual(app.notes, [])
})

test("only the reviewer's own ask is turned into a silent refusal", async t => {
  const app = await host(t)
  await app.prompt()
  await app.write()
  const actual = { effect: "ask", metadata: { source: "clean-code-review" } }
  const other = { ...actual, metadata: { source: "another-plugin" } }
  await app.run("evaluate", actual)
  await app.run("evaluate", other)
  assert.equal(actual.effect, "deny")
  assert.equal(other.effect, "ask")
})
