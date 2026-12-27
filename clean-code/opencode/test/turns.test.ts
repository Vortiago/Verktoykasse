// A fake OpenCode host controls the order of tool hooks, input, model replies and idle events.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { followTurns } from "../turns.ts"
import type { Generate } from "../reviewer.ts"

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
  let answer = async () => ({ findings: [finding] })
  const ctx = {
    options, location: { directory }, tool: { hook },
    agent: { get: async () => ({ data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }) },
    permission: { hook, assert: async () => {} },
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
    ctx, session, calls, notes, directory, controller, run,
    reply: (fn: typeof answer) => { answer = fn },
    async prompt(messageID = "msg_request", source?: string) {
      const metadata = { source }
      await run("prompt", { messageID, metadata, prompt: { text: "Original request" } })
      messages.push({ id: messageID, type: "user", text: "Original request", metadata })
    },
    async write(content = code) {
      await run("execute.before", { agent: session.agent, tool: "write", input: { path } })
      writeFileSync(join(directory, path), content)
    },
    idle: (background: object[] = []) => run("experimental.idle", { background }),
    emit(type = "session.execution.succeeded", data = {}, created = Date.now()) {
      if (type === "session.execution.succeeded") session.time.idle = created
      return dispatch({ type, created, data: { sessionID, ...data } } as Parameters<typeof dispatch>[0])
    },
  }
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
  const app = await host(t, { model: "koishi/current#low" })
  app.reply(async () => ({ findings: [] }))
  await app.prompt()
  await app.write()
  await app.idle([{ kind: "shell" }])
  await app.emit()
  assert.equal(app.calls.length, 0)
  await app.run("experimental.step", { first: true })
  await app.idle()
  await app.emit()
  assert.deepEqual(app.calls.map(call => call.model), [{ providerID: "koishi", id: "current", variant: "low" }])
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

for (const type of ["session.execution.failed", "session.execution.interrupted", "session.revert.staged", "session.archived"]) {
  test(`${type} invalidates a pending idle turn`, async t => {
    const app = await host(t)
    await app.prompt()
    await app.write()
    await app.idle()
    await app.emit(type)
    await app.emit()
    assert.deepEqual(app.calls, [])
  })
}

test("Plan, child sessions, other locations and Tasklist Sidecar prompts cannot start a review", async t => {
  for (const kind of ["plan", "child", "other", "tasklist-sidecar"]) {
    const app = await host(t)
    if (kind === "plan") app.session.agent = kind
    if (kind === "child") app.session.parentID = "ses_parent"
    if (kind === "other") app.session.location.directory = "/other"
    await app.prompt("msg_test", kind === "tasklist-sidecar" ? kind : undefined)
    await app.write()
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

for (const reason of ["changed code", "new request", "compaction", "reload", "busy child", "busy session", "queued notice"]) {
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
  })
}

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
