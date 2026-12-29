import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Status } from "./rpc.ts"

const home = mkdtempSync(join(tmpdir(), "summary-sidecar-"))
process.env.HOME = home
process.env.USERPROFILE = home
const { default: plugin } = await import("./index.ts")
after(() => rmSync(home, { recursive: true }))

const summary = { headline: "Comparing models", pitch: "Find the quickest model that can review tool calls accurately." }
const updated = { headline: "Reviewing results", pitch: "Sol had a median latency of 2.4 s." }
const user = { type: "user", id: "u", text: "Compare Sol with Luna." }
const answer = {
  id: "a", type: "assistant", time: { completed: 1 }, content: [{ type: "text", text: "Sol took 2.4 s." }],
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

async function load(sessionID: string, options: object = {}, workspaceID?: string, register = async () => {}) {
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const messages: Record<string, unknown>[] = [user]
  const calls: { prompt: string, model: object }[] = []
  const signals: AbortSignal[] = []
  const updates: object[] = []
  const session = { location: { directory: "/work" }, time: {} }
  let types: string[] = []
  let methods: Record<string, (input: { sessionID: string }) => Promise<Status>> = {}
  let generate = async () => JSON.stringify(summary)
  const context = {
    options,
    location: { ...session.location, workspaceID },
    session: {
      get: async ({ sessionID: id }: { sessionID: string }) => {
        if (id === "child") return { ...session, parentID: sessionID }
        if (id === "elsewhere") return { ...session, location: { directory: "/other" } }
        if (id === "archived") return { ...session, time: { archived: 1 } }
        if (id === "gone") throw new Error("session deleted")
        return session
      },
      context: async () => messages,
    },
    event: {
      subscribe(input: { types: string[] }) {
        types = input.types
        return stream.readable
      },
    },
    experimental: {
      generate: {
        text: async (input: { prompt: string, model: object }, { signal }: { signal: AbortSignal }) => {
          calls.push(input)
          signals.push(signal)
          return { text: await generate() }
        },
      },
    },
    rpc: {
      register: async (_contract: unknown, handlers: typeof methods) => {
        await register()
        methods = handlers
        return {
          events: { emit: async (type: string, data: object) => void updates.push({ type, data }) },
          dispose: async () => { methods = {} },
        }
      },
    },
  }
  const stop = await plugin.setup(context as unknown as Context)
  return {
    calls, messages, signals, updates, stop,
    reply: (next: () => Promise<string>) => { generate = next },
    get: (id = sessionID) => methods.get({ sessionID: id }),
    refresh: (id = sessionID) => methods.refresh({ sessionID: id }),
    async emit(type: string, data = {}, location: object | null = context.location) {
      if (types.includes(type)) await writer.write({ type, location: location ?? undefined, data: { sessionID, inboxID: "u", ...data } })
      await settle()
    },
  }
}

test("only user delivery and turn end check the summary, regardless of the number of steps", async () => {
  const app = await load("triggers")
  assert.equal((await app.get()).summary, undefined)
  await app.emit("session.inbox.enqueued")
  await app.emit("session.execution.started")
  assert.equal(app.calls.length, 0)
  await app.emit("session.inbox.delivered")
  assert.equal(app.calls.length, 1)
  assert.deepEqual(app.calls[0].model, { providerID: "koishi", id: "current", variant: "low" })
  assert.deepEqual((await app.get()).summary, summary)
  app.messages.push(answer)
  for (let step = 0; step < 30; step++) await app.emit("session.step.ended", { finish: "tool-calls" })
  for (const event of ["session.viewed", "session.text.ended", "session.compaction.ended", "session.idle"]) await app.emit(event)
  assert.equal(app.calls.length, 1)
  app.reply(async () => JSON.stringify(updated))
  await app.emit("session.execution.succeeded")
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 2)
  assert.ok(app.calls[1].prompt.includes(summary.headline))
  assert.ok(app.calls[1].prompt.includes("Sol took 2.4 s."))
  assert.deepEqual((await app.get()).summary, updated)
  assert.deepEqual(app.updates.at(-1), { type: "updated", data: { sessionID: "triggers" } })
})

test("manual refresh regenerates on unchanged input, while opening and reconnecting only read", async () => {
  const app = await load("button", { model: "local/team/small", effort: "high" })
  await app.emit("session.inbox.delivered")
  assert.deepEqual(app.calls[0].model, { providerID: "local", id: "team/small", variant: "high" })
  await app.get()
  await app.get()
  assert.equal(app.calls.length, 1)
  app.reply(async () => JSON.stringify({ ...summary, pitch: "A quicker review makes waiting less disruptive." }))
  await app.refresh()
  await settle()
  assert.equal(app.calls.length, 2)
  assert.ok(app.calls[1].prompt.includes(user.text))
  assert.match((await app.get()).summary?.pitch ?? "", /quicker review/)
})

test("the server dates a pitch when it saves the reply and keeps the time out of model evidence", async t => {
  const app = await load("timestamp")
  let now = Date.UTC(2026, 11, 29, 9, 5)
  t.mock.method(Date, "now", () => now)
  const wait = Promise.withResolvers<string>()
  app.reply(() => wait.promise)
  await app.emit("session.inbox.delivered")
  assert.equal((await app.get()).checkedAt, undefined)
  now += 12_000
  wait.resolve(JSON.stringify({ ...summary, updatedAt: 1, checkedAt: 2 }))
  await settle()
  const savedAt = now
  now += 60_000
  const saved = await app.get()
  assert.equal(saved.updatedAt, savedAt)
  assert.equal(saved.checkedAt, savedAt)
  assert.deepEqual(saved.summary, summary)
  assert.equal((await app.get("other")).updatedAt, undefined)
  app.messages.push(answer)
  app.reply(async () => JSON.stringify(updated))
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 2)
  assert.doesNotMatch(app.calls[1].prompt, /updatedAt|checkedAt/)
  assert.ok(!app.calls[1].prompt.includes(String(savedAt)))
  assert.equal((await app.get()).updatedAt, now)
  assert.equal((await app.get()).checkedAt, now)
})

test("an unchanged reply or identical pitch advances only the check time, even after a reload", async t => {
  const app = await load("unchanged-time")
  const updatedAt = Date.UTC(2026, 11, 29, 9, 5)
  let now = updatedAt
  t.mock.method(Date, "now", () => now)
  await app.emit("session.inbox.delivered")
  app.messages.push(answer)
  app.reply(async () => '{"unchanged":true}')
  now += 60_000
  await app.emit("session.execution.succeeded")
  assert.equal((await app.get()).updatedAt, updatedAt)
  assert.equal((await app.get()).checkedAt, now)
  app.reply(async () => JSON.stringify(summary))
  now += 60_000
  await app.refresh()
  await settle()
  const checkedAt = now
  await app.stop?.()
  now += 60_000
  const reopened = await load("unchanged-time")
  assert.equal((await reopened.get()).updatedAt, updatedAt)
  assert.equal((await reopened.get()).checkedAt, checkedAt)
  assert.equal(reopened.calls.length, 0)
})

test("a saved pitch without usable times keeps its text and gains only a check time on confirmation", async t => {
  const app = await load("legacy-time")
  const path = join(home, ".opencode", "summary-sidecar", "legacy-time.json")
  for (const times of [{ updatedAt: "yesterday", checkedAt: 1e20 }, {}]) {
    writeFileSync(path, JSON.stringify({ data: summary, seen: [user.id], ...times }))
    const saved = await app.get()
    assert.deepEqual(saved.summary, summary)
    assert.equal(saved.updatedAt, undefined)
    assert.equal(saved.checkedAt, undefined)
  }
  assert.equal(app.calls.length, 0)
  const now = Date.UTC(2026, 11, 29, 9, 5)
  t.mock.method(Date, "now", () => now)
  app.reply(async () => '{"unchanged":true}')
  await app.refresh()
  await settle()
  assert.equal((await app.get()).updatedAt, undefined)
  assert.equal((await app.get()).checkedAt, now)
})

test("a different model without effort keeps its own default", async () => {
  const app = await load("default-effort", { model: "other/custom" })
  await app.emit("session.inbox.delivered")
  assert.equal((app.calls[0].model as { variant?: string }).variant, undefined)
})

test("Refresh can format a plain pitch and reopening reads its saved Markdown without a model call", async () => {
  const app = await load("markdown")
  await app.emit("session.inbox.delivered")
  assert.deepEqual((await app.get()).summary, summary)
  const pitch = "Compare **review quality**:\n\n- `Sol` for speed\n- `Luna` for *accuracy*"
  app.reply(async () => JSON.stringify({ ...summary, pitch }))
  await app.refresh()
  await settle()
  assert.equal(app.calls.length, 2)
  assert.deepEqual((await app.get()).summary, { ...summary, pitch, markdown: true })
  await app.stop?.()
  const reopened = await load("markdown")
  assert.deepEqual((await reopened.get()).summary, { ...summary, pitch, markdown: true })
  assert.equal(reopened.calls.length, 0)
})

test("automatic reminders and synthetic messages do not trigger looks, even with unread history", async () => {
  const app = await load("reminders")
  app.messages.push(
    { ...user, id: "r", metadata: { source: "tasklist-sidecar" }, text: "Automated reminder" },
    { id: "notice", type: "synthetic", text: "Automated notice" },
  )
  for (const inboxID of ["r", "notice"]) await app.emit("session.inbox.delivered", { inboxID })
  assert.equal(app.calls.length, 0)
  await app.emit("session.inbox.delivered")
  assert.doesNotMatch(app.calls[0].prompt, /Automated/)
})

test("a control-only execution after compaction costs nothing and Refresh can still read the summary", async () => {
  const app = await load("compaction")
  app.messages.splice(0, 1, { id: "c", type: "compaction", status: "completed", summary: "Compare Sol and Luna." })
  await app.emit("session.inbox.delivered", { inboxID: "c" })
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 0)
  await app.refresh()
  await settle()
  assert.equal(app.calls.length, 1)
  assert.ok(app.calls[0].prompt.includes("Compare Sol and Luna."))
})

test("a reminder on its own does not turn unread history into an automatic check", async () => {
  const app = await load("reminder-end")
  app.messages.push(answer, { type: "idle" }, { ...user, id: "r", metadata: { source: "tasklist-sidecar" } }, { type: "idle" })
  await app.emit("session.inbox.delivered", { inboxID: "r" })
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 0)
})

test("an execution without a location still belongs to the session's workspace", async () => {
  const app = await load("workspace", {}, "ours")
  await app.emit("session.inbox.delivered", {}, { directory: "/elsewhere", workspaceID: "ours" })
  assert.equal(app.calls.length, 0)
  await app.emit("session.inbox.delivered")
  app.messages.push(answer)
  await app.emit("session.execution.succeeded", {}, null)
  assert.equal(app.calls.length, 2)
})

test("delayed delivery uses the request before later messages enter the turn-end check", async () => {
  const app = await load("delayed")
  app.messages.push(answer)
  await app.emit("session.inbox.delivered")
  assert.doesNotMatch(app.calls[0].prompt, /Sol took/)
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 2)
  assert.match(app.calls[1].prompt, /Sol took/)
})

test("the end of a turn excludes a later request that arrived before the event was read", async () => {
  const app = await load("delayed-end")
  await app.emit("session.inbox.delivered")
  app.messages.push(answer, { type: "idle", time: { created: 2 } }, { ...user, id: "next", text: "New goal", time: { created: 3 } })
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 2)
  assert.match(app.calls[1].prompt, /Sol took/)
  assert.doesNotMatch(app.calls[1].prompt, /New goal/)
  await app.emit("session.inbox.delivered", { inboxID: "next" })
  assert.match(app.calls[2].prompt, /New goal/)
})

test("committing a revert clears the old pitch without generating another", async () => {
  const app = await load("revert")
  await app.emit("session.inbox.delivered")
  assert.deepEqual((await app.get()).summary, summary)
  app.messages.length = 0
  await app.emit("session.revert.committed")
  assert.equal((await app.get()).summary, undefined)
  assert.equal((await app.get()).updatedAt, undefined)
  assert.equal((await app.get()).checkedAt, undefined)
  assert.equal(app.calls.length, 1)
  app.messages.push({ ...user, id: "next", text: "Build a sidebar." })
  await app.emit("session.inbox.delivered", { inboxID: "next" })
  assert.ok(!app.calls[1].prompt.includes(summary.headline))
})

test("subagents, archived, missing and foreign sessions cannot start a check", async () => {
  const app = await load("location")
  for (const sessionID of ["child", "archived", "elsewhere", "gone"]) {
    await app.emit("session.inbox.delivered", { sessionID })
    await app.emit("session.execution.succeeded", { sessionID })
    await app.refresh(sessionID)
  }
  await app.emit("session.inbox.delivered", {}, { directory: "/work", workspaceID: "other" })
  assert.equal(app.calls.length, 0)
  await app.emit("session.inbox.delivered")
  assert.equal(app.calls.length, 1)
})

test("the pitch survives unchanged replies, a broken answer and a reload, independently per session", async () => {
  const app = await load("persist")
  await app.emit("session.inbox.delivered")
  app.messages.push(answer)
  app.reply(async () => '{"unchanged":true}')
  await app.emit("session.execution.succeeded")
  assert.deepEqual((await app.get()).summary, summary)
  app.reply(async () => "private, invalid answer")
  await app.refresh()
  await settle()
  const failed = await app.get()
  assert.deepEqual(failed.summary, summary)
  assert.ok(failed.problem)
  assert.doesNotMatch(JSON.stringify(failed), /private/)
  assert.equal((await app.get("another")).summary, undefined)
  await app.stop?.()
  const next = await load("persist")
  assert.deepEqual((await next.get()).summary, summary)
  assert.equal(next.calls.length, 0)
  await next.emit("session.deleted")
  assert.equal((await next.get()).summary, undefined)
})

test("a slow model runs once at a time and catches up to the final result", async () => {
  const app = await load("slow")
  const wait = Promise.withResolvers<string>()
  app.reply(() => wait.promise)
  await app.emit("session.inbox.delivered")
  app.messages.push(answer)
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 1)
  assert.equal((await app.get()).busy, true)
  app.reply(async () => JSON.stringify(updated))
  wait.resolve(JSON.stringify(summary))
  await settle()
  assert.equal(app.calls.length, 2)
  assert.deepEqual((await app.get()).summary, updated)
  assert.equal((await app.get()).busy, false)
})

test("a new request supersedes an unfinished pitch even if the replacement fails", async t => {
  const app = await load("superseded")
  const wait = Promise.withResolvers<string>()
  const savedAt = Date.UTC(2026, 11, 29, 9, 5)
  let now = savedAt
  t.mock.method(Date, "now", () => now)
  await app.emit("session.inbox.delivered")
  now += 60_000
  app.reply(() => wait.promise)
  app.messages.push(answer)
  await app.emit("session.execution.succeeded")
  assert.equal((await app.get()).checkedAt, savedAt)
  app.messages.push({ ...user, id: "later", text: "Now build a sidebar." })
  await app.emit("session.inbox.delivered", { inboxID: "later" })
  app.reply(async () => "malformed")
  wait.resolve(JSON.stringify(updated))
  await settle()
  assert.equal(app.calls.length, 3)
  assert.match(app.calls[2].prompt, /Now build a sidebar/)
  assert.deepEqual((await app.get()).summary, summary)
  assert.equal((await app.get()).updatedAt, savedAt)
  assert.equal((await app.get()).checkedAt, savedAt)
})

test("a manual refresh during a long turn sees finished commands and leaves the final check armed", async () => {
  const app = await load("during")
  await app.emit("session.inbox.delivered")
  app.messages.push({
    ...answer, id: "cmd",
    content: [{ type: "tool", name: "shell", state: { status: "completed", content: [{ type: "text", text: "Median 2.4 s" }] } }],
  })
  await app.emit("session.step.ended")
  assert.equal(app.calls.length, 1)
  app.reply(async () => JSON.stringify(updated))
  await app.refresh()
  await settle()
  assert.match(app.calls[1].prompt, /Median 2.4 s/)
  app.messages.push(answer)
  await app.emit("session.execution.succeeded")
  assert.equal(app.calls.length, 3)
  assert.match(app.calls[2].prompt, /Sol took/)
})

for (const outcome of ["failed", "interrupted"]) {
  test(`a turn with outcome ${outcome} can still have results`, async () => {
    const app = await load(outcome)
    await app.emit("session.inbox.delivered")
    app.messages.push(answer)
    app.reply(async () => JSON.stringify(updated))
    await app.emit(`session.execution.${outcome}`)
    assert.deepEqual((await app.get()).summary, updated)
  })
}

test("a failed replacement leaves the last working subscription in place", async () => {
  const app = await load("fallback")
  await assert.rejects(load("fallback", {}, undefined, async () => { throw new Error("Registration failed") }))
  await app.emit("session.inbox.delivered")
  assert.equal(app.calls.length, 1)
})

test("a delayed registration cannot take over a newer plugin", async () => {
  const wait = Promise.withResolvers<void>()
  const first = load("race", {}, undefined, () => wait.promise)
  const second = await load("race")
  wait.resolve()
  const stale = await first
  await assert.rejects(async () => stale.refresh())
  await second.emit("session.inbox.delivered")
  assert.equal(second.calls.length, 1)
})

for (const event of ["session.deleted", "session.archived", "session.moved", "session.revert.committed", "reload"]) {
  test(`a reply that arrives after ${event} cannot publish stale data`, async () => {
    const app = await load(`late-${event}`)
    const wait = Promise.withResolvers<string>()
    app.reply(() => wait.promise)
    await app.emit("session.inbox.delivered")
    if (event === "reload") await load(`late-${event}`)
    else await app.emit(event)
    assert.equal(app.signals[0].aborted, true)
    wait.resolve(JSON.stringify(summary))
    await settle()
    assert.equal((await app.get()).summary, undefined)
  })
}
