// Drives the module as Claude Code does: through the hooks it registers and the calls it makes.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Job } from "../sidecar.js"
import { attachSession, createFollower, followSession, type View } from "./follow-session.ts"
import type { Row } from "./transcript.ts"

type Hook = ($: unknown, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>

/** Keeps every message it read, and asks for a reminder while one says "open". */
const job: Job<string[]> = {
  maxUnreadChars: Infinity,
  emptyData: () => [],
  buildPrompt: (_data, look) => JSON.stringify(look.unread.map(({ role, text }) => `${role}: ${text}`)),
  applyReply: (data, reply) => {
    const read = reply.read as string[]
    return { data: [...data, ...read], report: read.length, reminder: read.some(text => text.includes("open")) ? "Still open" : null }
  },
  openItems: data => data.some(text => text.includes("open")) ? "open" : "",
}

function session({ isInteractive = true, saved = null as View<string[]> | null } = {}) {
  const hooks = new Map<string, Hook[]>()
  const rows: Row[] = []
  const reminders: string[] = []
  const models: Record<string, unknown>[] = []
  const app = {
    rows, reminders, models,
    view: saved,
    reply: async (prompt: string): Promise<object> => ({ isAnswered: true, text: `{"read":${prompt}}` }),
  }
  const $ = {
    session: { messages: async () => [...rows] },
    model: { complete: (input: { prompt: string }) => { models.push(input); return app.reply(input.prompt) } },
    prompt: { submit: async ({ text }: { text: string }) => { reminders.push(text); return { text } } },
    clock: { sleep: (ms: number, { signal }: { signal: AbortSignal }) => ms > 1_000
      ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
      : Promise.resolve() },
  }
  const on = (event: string, ...rest: unknown[]) => { hooks.set(event, [...hooks.get(event) ?? [], rest.at(-1) as Hook]) }
  const follower = createFollower({
    self: "demo", job, model: "haiku", effort: "low", retryDelaysMs: [0],
    timeout: { ms: 60_000, problem: "Timed out." }, readTool: use => use.text,
  })
  followSession(on as never, follower)
  const raise = async (event: string, e: Record<string, unknown> = {}, during = () => {}) => {
    for (const hook of hooks.get(event) ?? []) await hook($, e, async () => during())
  }
  const emit = async (...input: Parameters<typeof raise>) => {
    await raise(...input)
    await settle()
  }
  const start = async () => {
    attachSession($ as never, follower, { isInteractive }, {
      load: async () => app.view,
      update: async change => { app.view = change(app.view) },
    })
    await settle()
  }
  return Object.assign(app, {
    follower, emit, start,
    async prompt(uuid: string, text: string) {
      // Claude Code reports the turn right after its prompt.
      await raise("session.append", { door: "prompt", uuid, message: { content: text } }, () => rows.push({ uuid, role: "user", text }))
      await emit("turn.start", { turnId: uuid })
    },
    async finish(uuid: string, text: string, stop: object = {}, reason = "answer") {
      rows.push({ uuid, role: "assistant", text })
      await emit("classic.Stop", { background_tasks: [], session_crons: [], permission_mode: "auto", ...stop })
      await emit("turn.complete", { reason })
    },
  })
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate) }

test("a request and its answer each update the view once", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  assert.deepEqual(app.view?.data, ["user: Fix the build"])
  await app.finish("2", "Fixed")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Fixed"])
  assert.equal(app.view?.busy, false)
  assert.equal(app.models.length, 2)
  assert.equal(app.models[0].model, "haiku")
})

test("a reload continues after the last row that was read", async () => {
  const before = session()
  await before.start()
  await before.prompt("1", "Fix the build")
  const after = session({ saved: { ...before.view!, busy: true } })
  after.rows.push(...before.rows)
  await after.start()
  assert.equal(after.view?.busy, false)
  await after.finish("2", "Fixed")
  assert.deepEqual(after.view?.data, ["user: Fix the build", "assistant: Fixed"])
})

test("a conversation that already runs is read at once, from the last compaction on", async () => {
  const app = session()
  app.rows.push(
    { uuid: "1", role: "user", text: "Old request" },
    { uuid: "2", role: "user", text: "This session is being continued from a previous conversation" },
    { uuid: "3", role: "user", text: "New request" },
  )
  await app.start()
  assert.deepEqual(app.view?.data, ["notice: This session is being continued from a previous conversation", "user: New request"])
  const again = session({ saved: app.view })
  again.rows.push(...app.rows)
  await again.start()
  assert.equal(again.models.length, 0)
})

test("a tool that runs during a look is read when its result arrives", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  const running: Row = { uuid: "2", role: "assistant", text: "Running it", toolUses: [{ tool: "Bash" }] }
  app.rows.push(running)
  app.follower.refresh()
  await settle()
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Running it"])
  app.rows[1] = { ...running, toolUses: [{ tool: "Bash", text: "12 passed" }] }
  await app.finish("3", "Done")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Running it", "tool: 12 passed", "assistant: Done"])
})

test("a message typed during a turn is read, although it never becomes a row", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  await app.emit("prompt.submit", { text: "And the title", origin: { kind: "composer" }, turnId: "1" })
  await app.emit("session.append", {
    door: "delivery", uuid: "9", origin: { kind: "composer" },
    message: { content: [{ type: "text", text: "<system-reminder>\nThe user sent a new message while you were working:\nAnd the title\n" }] },
  })
  assert.deepEqual(app.view?.data, ["user: Fix the build", "user: And the title"])
  await app.finish("2", "Fixed both")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "user: And the title", "assistant: Fixed both"])
})

test("open work gets a reminder once the model stops, but not while something else will wake it", async () => {
  for (const [stop, reason, sent] of [
    [{}, "answer", 1],
    [{ background_tasks: [{ id: "a" }] }, "answer", 0],
    [{ session_crons: [{ id: "a" }] }, "answer", 0],
    [{ permission_mode: "plan" }, "answer", 0],
    [{}, "aborted", 0],
  ] as const) {
    const app = session()
    await app.start()
    await app.prompt("1", "Fix the build")
    await app.finish("2", "One is open", stop, reason)
    assert.equal(app.reminders.length, sent, JSON.stringify([stop, reason]))
  }
})

test("a model that does not answer becomes a problem, and the next look clears it", async () => {
  const app = session()
  const answer = app.reply
  app.reply = async () => ({ isAnswered: false, reason: "api-error", error: "overloaded" })
  await app.start()
  await app.prompt("1", "Fix the build")
  assert.match(app.view?.problem ?? "", /api-error/)
  assert.equal(app.view?.busy, false)
  app.reply = answer
  app.follower.refresh()
  await settle()
  assert.equal(app.view?.problem, undefined)
  assert.deepEqual(app.view?.data, ["user: Fix the build"])
})

test("a reply the job cannot use is a problem in plain words, without quoting it", async () => {
  const app = session()
  app.reply = async () => ({ isAnswered: true, text: "secret words" })
  await app.start()
  await app.prompt("1", "Fix the build")
  assert.equal(app.view?.problem, "The haiku reply was not usable.")
})

test("the view keeps its update time when a check changes nothing", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  const { updatedAt } = app.view!
  app.reply = async () => ({ isAnswered: true, text: '{"read":[]}' })
  await new Promise(resolve => setTimeout(resolve, 3))
  await app.finish("2", "Done")
  assert.equal(app.view?.updatedAt, updatedAt)
  assert.ok(app.view!.checkedAt! > updatedAt!)
})

test("a cleared session starts empty and is followed again", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  await app.emit("session.end", { reason: "clear" })
  app.rows.length = 0
  app.view = null
  await app.prompt("2", "Write the notes")
  assert.deepEqual(app.view, { ...app.view!, data: ["user: Write the notes"], cursor: "2", busy: false })
})

test("a subagent and a script run start no look", async () => {
  const app = session()
  await app.start()
  app.rows.push({ uuid: "1", role: "assistant", text: "Subagent" })
  await app.emit("turn.start", { agentId: "a1" })
  await app.emit("turn.complete", { agentId: "a1", reason: "answer" })
  const script = session({ isInteractive: false })
  await script.start()
  await script.prompt("1", "Fix the build")
  assert.equal(app.models.length + script.models.length, 0)
})
