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

function session({ isInteractive = true, saved = null as View<string[]> | null, intervalMs = undefined as number | undefined } = {}) {
  const hooks = new Map<string, Hook[]>()
  const rows: Row[] = []
  const reminders: string[] = []
  const models: Record<string, unknown>[] = []
  const waits: (() => void)[] = []
  const app = {
    rows, reminders, models,
    view: saved,
    isCardShown: true,
    reply: async (prompt: string): Promise<object> => ({ isAnswered: true, text: `{"read":${prompt}}` }),
  }
  const $ = {
    session: { messages: async () => [...rows] },
    model: { complete: (input: { prompt: string }) => { models.push(input); return app.reply(input.prompt) } },
    prompt: { submit: async ({ text }: { text: string }) => { reminders.push(text); return { text } } },
    clock: { sleep: (ms: number, { signal }: { signal?: AbortSignal } = {}) => !signal
      ? new Promise<void>(resolve => waits.push(resolve))
      : ms > 1_000
      ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
      : Promise.resolve() },
  }
  const on = (event: string, ...rest: unknown[]) => { hooks.set(event, [...hooks.get(event) ?? [], rest.at(-1) as Hook]) }
  const follower = createFollower({
    self: "demo", job, model: "haiku", effort: "low", retryDelaysMs: [0], intervalMs,
    timeout: { ms: 60_000, problem: "Timed out." }, readTool: use => use.text,
  })
  followSession(on as never, follower)
  const raise = async (event: string, e: Record<string, unknown> = {}, during: () => unknown = () => {}) => {
    for (const hook of hooks.get(event) ?? []) await hook($, e, async () => during())
  }
  const emit = async (...input: Parameters<typeof raise>) => {
    await raise(...input)
    await settle()
  }
  const start = async () => {
    attachSession($ as never, follower, { isInteractive }, {
      load: async () => app.view,
      update: async change => {
        app.view = change(app.view)
        if (app.isCardShown) follower.drawn()
      },
    })
    await settle()
  }
  return Object.assign(app, {
    follower, emit, start, clock: $.clock, session: $.session,
    /** The interval is over for every look that waits. */
    async wake() {
      for (const resolve of waits.splice(0)) resolve()
      await settle()
    },
    async prompt(uuid: string, text: string) {
      // Claude Code reports the turn right after its prompt.
      await raise("session.append", { door: "prompt", uuid, origin: { kind: "composer" }, message: { content: text } }, () => rows.push({ uuid, role: "user", text }))
      await emit("turn.start", { turnId: uuid })
    },
    /** Typed, queued or sent by a program while a turn runs. Claude Code wraps the text for the model. */
    async deliver(uuid: string, kind: string, text: string) {
      await raise("prompt.submit", { text, origin: { kind }, turnId: "1" })
      await emit("session.append", {
        door: "delivery", uuid, origin: { kind },
        message: { content: [{ type: "text", text: `<system-reminder>\nReceived while you were working:\n${text}\n</system-reminder>` }] },
      })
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
  await app.deliver("9", "composer", "And the title")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "user: And the title"])
  await app.finish("2", "Fixed both")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "user: And the title", "assistant: Fixed both"])
})

test("a notification or another session's message during a turn is a notice, and waits for the end of the turn", async () => {
  for (const kind of ["task-notification", "peer"]) {
    const app = session()
    await app.start()
    await app.prompt("1", "Fix the build")
    await app.deliver("9", kind, "The tests passed")
    assert.equal(app.models.length, 1, kind)
    await app.finish("2", "Fixed")
    assert.deepEqual(app.view?.data, ["user: Fix the build", "notice: The tests passed", "assistant: Fixed"], kind)
  }
})

test("a message taken back from the queue is not read from a later notification that repeats its words", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  await app.emit("prompt.submit", { text: "tests", origin: { kind: "composer" }, turnId: "1" })
  await app.deliver("9", "task-notification", "The tests passed")
  assert.deepEqual(app.view?.data, ["user: Fix the build"])
})

test("a skill the person starts is read at once, like a typed request", async () => {
  const app = session()
  await app.start()
  const text = "<command-message>review</command-message>\n<command-name>/review</command-name>"
  app.rows.push({ uuid: "1", role: "user", text })
  await app.emit("session.append", { door: "command", uuid: "1", origin: { kind: "composer" }, message: { content: text } })
  await app.emit("turn.start", { turnId: "1" })
  assert.deepEqual(app.view?.data, ["user: /review"])
})

test("with an interval, only the end of a turn starts a look, and later turns share the next one", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000 })
  await app.start()
  app.follower.drawn()
  await app.prompt("1", "Fix the build")
  await app.deliver("9", "composer", "And the title")
  assert.equal(app.models.length, 0)
  await app.finish("2", "Fixed both")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "user: And the title", "assistant: Fixed both"])
  await app.prompt("3", "Now the notes")
  await app.finish("4", "Written")
  await app.prompt("5", "And the date")
  await app.finish("6", "Added")
  assert.equal(app.models.length, 1)
  t.mock.timers.setTime(1_300_000)
  await app.wake()
  assert.equal(app.models.length, 2)
  assert.deepEqual(app.view?.data.slice(3), ["user: Now the notes", "assistant: Written", "user: And the date", "assistant: Added"])
})

test("with an interval, a card that is not on the screen costs nothing until it is drawn", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000 })
  app.isCardShown = false
  await app.start()
  await app.prompt("1", "Fix the build")
  await app.finish("2", "Fixed")
  assert.equal(app.models.length, 0)
  app.follower.drawn()
  await settle()
  assert.equal(app.models.length, 1)
  await app.prompt("3", "Now the notes")
  await app.finish("4", "Written")
  t.mock.timers.setTime(1_300_000)
  await app.wake()
  assert.equal(app.models.length, 1)
  app.follower.drawn()
  await settle()
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Fixed", "user: Now the notes", "assistant: Written"])
})

test("with an interval, a failed check waits as long as one that worked", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000 })
  await app.start()
  app.follower.drawn()
  app.reply = async () => ({ isAnswered: true, text: "no JSON" })
  await app.prompt("1", "Fix the build")
  await app.finish("2", "Fixed")
  const { length } = app.models
  assert.ok(length)
  await app.prompt("3", "Now the notes")
  await app.finish("4", "Written")
  assert.equal(app.models.length, length)
  t.mock.timers.setTime(1_300_000)
  await app.wake()
  assert.ok(app.models.length > length)
})

test("with an interval, a turn that ends during a check waits for the next one", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000 })
  await app.start()
  app.follower.drawn()
  const { reply } = app
  const held = Promise.withResolvers<void>()
  app.reply = async prompt => { await held.promise; return reply(prompt) }
  await app.prompt("1", "Fix the build")
  await app.finish("2", "Fixed")
  await app.prompt("3", "Now the notes")
  await app.finish("4", "Written")
  held.resolve()
  await settle()
  assert.equal(app.models.length, 1)
})

test("with an interval, a check that is due during a turn waits for its end", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000 })
  await app.start()
  app.follower.drawn()
  await app.prompt("1", "Fix the build")
  await app.finish("2", "Fixed")
  await app.prompt("3", "Now the notes")
  await app.finish("4", "Written")
  await app.prompt("5", "And the date")
  t.mock.timers.setTime(1_300_000)
  await app.wake()
  assert.equal(app.models.length, 1)
  await app.finish("6", "Added")
  assert.equal(app.models.length, 2)
})

test("with an interval, a card that is first drawn during a turn waits for its end", async () => {
  const app = session({ intervalMs: 300_000 })
  app.isCardShown = false
  await app.start()
  await app.prompt("1", "Fix the build")
  app.follower.drawn()
  await settle()
  assert.equal(app.models.length, 0)
  await app.finish("2", "Fixed")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Fixed"])
})

test("with an interval, a reload keeps the time of the last check, and a cleared session starts afresh", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const app = session({ intervalMs: 300_000, saved: { data: [], busy: false, checkedAt: 999_000 } })
  app.rows.push({ uuid: "1", role: "user", text: "Fix the build" })
  await app.start()
  app.follower.drawn()
  await settle()
  assert.equal(app.models.length, 0)
  await app.emit("session.end")
  app.view = null
  await app.prompt("2", "Another subject")
  await app.wake()
  assert.equal(app.models.length, 0)
  await app.finish("3", "Done")
  assert.equal(app.models.length, 1)
})

test("with an interval, a refresh looks at once", async () => {
  const app = session({ intervalMs: 300_000 })
  await app.start()
  app.follower.drawn()
  await app.prompt("1", "Fix the build")
  await app.finish("2", "Fixed")
  app.follower.refresh()
  await settle()
  assert.equal(app.models.length, 2)
})

test("two Refresh presses before a redraw share one review", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  app.follower.refresh()
  app.follower.refresh()
  await settle()
  assert.equal(app.models.length, 2)
  assert.equal(app.view?.busy, false)
})

for (const stalled of ["read", "model"]) {
  test(`Refresh releases a stalled Claude Code ${stalled} and ignores its late result`, async t => {
    const app = session()
    await app.start()
    await app.prompt("1", "Fix the build")
    const saved = app.view!.data
    const deadline = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    t.mock.method(app.clock, "sleep", () => deadline.promise, { times: 1 })
    if (stalled === "read") {
      t.mock.method(app.session, "messages", async () => {
        await held.promise
        return [{ uuid: "2", role: "user", text: "Late request" }]
      }, { times: 1 })
    } else {
      t.mock.method(app, "reply", async () => {
        await held.promise
        return { isAnswered: true, text: '{"read":["Late answer"]}' }
      }, { times: 1 })
    }
    app.follower.refresh()
    await settle()
    assert.equal(app.view?.busy, true)
    deadline.resolve()
    await settle()
    assert.equal(app.view?.busy, false)
    assert.equal(app.view?.problem, "Timed out.")
    assert.deepEqual(app.view?.data, saved)
    await app.prompt("2", "Check the fix")
    held.resolve()
    await settle()
    assert.equal(app.view?.problem, undefined)
    assert.deepEqual(app.view?.data, [...saved, "user: Check the fix"])
  })
}

test("a manual status request suppresses a competing reminder and clears on rewind", async () => {
  const app = session()
  let sending = true
  app.follower.parts.hasPendingPrompt = () => sending
  app.follower.parts.onForget = () => { sending = false }
  await app.start()
  await app.prompt("1", "Check the build")
  await app.finish("2", "The build is open")
  assert.deepEqual(app.reminders, [])
  await app.emit("session.load", {}, () => ({ id: "session" }))
  assert.equal(sending, false)
  await app.prompt("3", "Check the release")
  await app.finish("4", "The release is open")
  assert.deepEqual(app.reminders, ["Still open"])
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

test("a rewind drops the look at the removed turn, and reads again what the restored view has not seen", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  const restored = app.view
  await app.finish("2", "Fixed")
  const answer = app.reply
  let release = () => {}
  app.reply = prompt => new Promise(resolve => { release = () => resolve(answer(prompt)) })
  await app.prompt("3", "Delete the tests")
  await app.emit("session.load", {}, () => {
    app.rows.length = 2
    app.view = restored
    return { id: "session" }
  })
  release()
  await settle()
  assert.deepEqual(app.view?.data, ["user: Fix the build"])
  app.reply = answer
  await app.prompt("4", "Write the notes")
  assert.deepEqual(app.view?.data, ["user: Fix the build", "assistant: Fixed", "user: Write the notes"])
})

test("a rewind to a view that was saved during a look does not show an update", async () => {
  const app = session()
  await app.start()
  await app.prompt("1", "Fix the build")
  await app.emit("session.load", {}, () => {
    app.view = { ...app.view!, busy: true }
    return { id: "session" }
  })
  assert.equal(app.view?.busy, false)
})

test("a rewind that another plugin refuses keeps the running look", async () => {
  const app = session()
  await app.start()
  const answer = app.reply
  let release = () => {}
  app.reply = prompt => new Promise(resolve => { release = () => resolve(answer(prompt)) })
  await app.prompt("1", "Fix the build")
  await app.emit("session.load", {}, () => ({ skip: "on hold" }))
  release()
  await settle()
  assert.deepEqual(app.view?.data, ["user: Fix the build"])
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
