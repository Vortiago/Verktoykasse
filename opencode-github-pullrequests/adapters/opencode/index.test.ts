import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { after, test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { ReadPullRequest } from "../../scripts/github.ts"
import { followPullRequests } from "./index.ts"
import type { WireList } from "./rpc.ts"

const home = mkdtempSync(join(tmpdir(), "opencode-pullrequests-"))
process.env.HOME = home
process.env.USERPROFILE = home
after(() => rmSync(home, { recursive: true, force: true }))

const url = "https://github.com/octo/repo/pull/12"
const otherURL = "https://github.com/octo/repo/pull/99"
const location = { directory: "/work" }

function tool(id: string, command: string, text: string, exit = 0, completed = Date.now()) {
  return { type: "tool", id, name: "bash", state: {
    status: "completed", input: { command }, content: [{ type: "text", text }], metadata: { exit },
  }, time: { created: completed - 1, completed } }
}

type SessionAPI = Context["session"]
type SessionTime = { created: number; updated: number; busy?: number; idle?: number }

async function start(
  t: TestContext,
  read: ReadPullRequest,
  options: Context["options"] = {},
  contexts = new Map<string, object[]>(),
  time: SessionTime = { created: 1, updated: 1 },
  fixture: { waitForGeneration?: Promise<void>; childWorkspaceID?: string; fork?: boolean } = {},
) {
  const notifications: Parameters<SessionAPI["synthetic"]>[0][] = []
  const updates: string[] = []
  const models: { model?: object; prompt: string }[] = []
  const contextReads: string[] = []
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const root = { id: `main-${t.name}`, location, time, ...(fixture.fork ? { fork: {} } : {}) }
  const child = { ...root, id: `child-${t.name}`, parentID: root.id,
    location: { ...location, workspaceID: fixture.childWorkspaceID } }
  let list!: (input: { sessionID: string }) => Promise<WireList>
  let types: string[] = []
  const ctx = {
    options, location,
    model: { default: async () => ({ data: { id: "default-model", providerID: "test-provider" } }) },
    session: {
      list: async ({ parentID }: { parentID?: string | null }) => ({ data: parentID === null ? [root] : [root, child] }),
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === child.id) return child
        if (sessionID === root.id) return root
        throw new Error("Session not found")
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        contextReads.push(sessionID)
        return contexts.get(sessionID) ?? []
      },
      hook: async () => {},
      synthetic: async (input: Parameters<SessionAPI["synthetic"]>[0]) => { notifications.push(input) },
    },
    event: {
      subscribe: (input: { types: string[] }) => {
        types = input.types
        return stream.readable
      },
    },
    experimental: {
      generate: {
        text: async (input: { model?: object; prompt: string }) => {
          models.push(input)
          await fixture.waitForGeneration
          return { text: JSON.stringify({ created: [
            { id: "response:created", url },
            { id: "shell-result", url },
            { id: "response:created", url: otherURL },
            { id: "response:failed", url: otherURL },
          ] }) }
        },
      },
    },
    rpc: {
      register: async (_contract: unknown, handlers: { list: typeof list }) => {
        list = handlers.list
        return {
          events: { emit: async (_type: string, { sessionID }: { sessionID: string }) => { updates.push(sessionID) } },
          dispose: async () => {},
        }
      },
    },
  }
  const stop = await followPullRequests(ctx as unknown as Context, read)
  let stopped: Promise<void> | undefined
  const shutdown = () => stopped ??= (async () => { await stop?.(); await writer.close() })()
  t.after(shutdown)
  return {
    notifications, updates, models, contexts, contextReads, rootID: root.id, childID: child.id, stop: shutdown,
    list: (sessionID = root.id) => list({ sessionID }),
    async emit(type: string, sessionID: string, data = {}, eventLocation = location) {
      // Like the OpenCode event service, deliver only the events the plugin requested.
      if (!types.includes(type)) return
      await writer.write({ type, location: eventLocation, data: { sessionID, ...data } })
      await setImmediate()
    },
  }
}

test("a child's creation shows on the parent and delivers one synthetic notice that can steer or resume it", async t => {
  const read = t.mock.fn<ReadPullRequest>(async found => {
    assert.equal(found, url)
    return {
      pullRequest: { url, title: "A draft", state: "draft" },
      events: [{ id: "inline:1", kind: "review" }, { id: "check:1", kind: "ci" }],
      createdAt: 0, incomplete: false,
    }
  })
  const app = await start(t, read, { model: "test-provider/recognizer", effort: "low" })
  app.contexts.set(app.childID, [
    { id: "user", type: "user", text: otherURL },
    { id: "response", type: "assistant", time: { created: 2 }, content: [
      { type: "text", text: otherURL },
      tool("created", "gh pr create --draft", url),
      tool("failed", "gh pr create", otherURL, 1),
      tool("unrelated", "gh pr view", otherURL),
    ] },
  ])

  await app.emit("session.execution.succeeded", app.childID, {}, { directory: "/elsewhere" })
  assert.equal(app.models.length, 0)
  await app.emit("session.tool.success", app.childID, { content: [{ type: "text", text: url }] })
  assert.equal(app.models.length, 1)
  assert.deepEqual(app.models[0].model, { providerID: "test-provider", id: "recognizer", variant: "low" })
  assert.match(app.models[0].prompt, /gh pr create --draft/)
  assert.match(app.models[0].prompt, /gh pr view/)
  assert.doesNotMatch(app.models[0].prompt, /response:failed/)
  assert.equal(read.mock.callCount(), 1)
  assert.deepEqual(await app.list(), { pullRequests: [{ url, title: "A draft", state: "draft" }] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })
  assert.ok(app.updates.length > 0 && app.updates.every(id => id === app.rootID))
  assert.equal(app.notifications.length, 1)
  const update = app.notifications[0]
  assert.equal(update.sessionID, app.rootID)
  assert.equal(update.description, "GitHub pull request update")
  assert.equal(update.delivery, "steer")
  assert.equal(update.resume, true)
  assert.equal(update.metadata?.sidecar, true)
  assert.match(update.text, /1 new review or discussion update/)
  assert.match(update.text, /1 new failing CI check/)
})

const opened = { url, title: "An example", state: "open" } as const
const readOpened: ReadPullRequest = async () => ({ pullRequest: opened, events: [], createdAt: 0, incomplete: false })
const command = "gh pr create --repo octo/repo --base main --head docs/example --title Example --body Text"
const shellOutput = { output: `${url}\n`, size: url.length + 1, cursor: url.length + 1, truncated: false }
const shellResult = {
  type: "shell", id: "shell-result", shellID: "shell-fixture", command, status: "exited", exit: 0,
  output: shellOutput, time: { created: 2, completed: 3 }, metadata: { background: true },
}

test("a standalone shell result is recognized on shell.ended while the main turn is still busy", async t => {
  const app = await start(t, readOpened, {}, undefined, { created: 1, updated: Date.now(), busy: 2 })
  app.contexts.set(app.rootID, [
    { ...shellResult, id: "failed-shell", exit: 1 },
    { ...shellResult, id: "pending-shell", status: "running" },
    shellResult,
  ])
  await app.emit("session.shell.ended", app.rootID, {
    shell: { id: shellResult.shellID, command, status: "exited", exit: 0, time: { started: 2, completed: 3 } },
    output: shellOutput,
  })
  assert.equal(app.models.length, 1)
  assert.match(app.models[0].prompt, /gh pr create --repo octo\/repo/)
  assert.doesNotMatch(app.models[0].prompt, /failed-shell|pending-shell/)
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
})

test("reload catches up on an active root's unread tool result without replaying a saved look", async t => {
  const time = { created: 1, updated: Date.now(), busy: 2 }
  const before = await start(t, readOpened, {}, undefined, time)
  await before.stop()
  // The tool result was committed to /context while the watcher was not subscribed.
  before.contexts.set(before.rootID, [{
    id: "response", type: "assistant", time: { created: 2 },
    content: [tool("created", command, `${url}\n`)],
  }])
  const reloaded = await start(t, readOpened, {}, before.contexts, time)
  await setImmediate()
  assert.equal(reloaded.models.length, 1)
  assert.deepEqual(await reloaded.list(), { pullRequests: [opened] })
  await reloaded.stop()
  const again = await start(t, readOpened, {}, before.contexts, time)
  await setImmediate()
  assert.equal(again.models.length, 0)
  assert.deepEqual(await again.list(), { pullRequests: [opened] })
})

test("reload resumes an interrupted idle root look even outside the recent discovery window", async t => {
  const old = Date.now() - 20 * 60_000
  const clock = { created: 1, updated: old, idle: old }
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const before = await start(t, readOpened, {}, undefined, clock, { waitForGeneration: gate.promise })
  before.contexts.set(before.rootID, [{
    id: "response", type: "assistant", time: { created: old - 1 },
    content: [tool("created", command, `${url}\n`, 0, old)],
  }])
  await before.emit("session.execution.succeeded", before.rootID)
  assert.equal(before.models.length, 1)
  assert.deepEqual(await before.list(), { pullRequests: [] })
  await before.stop()
  gate.resolve()

  const history = before.contexts.get(before.rootID)!
  history.unshift({
    id: "older", type: "assistant", time: { created: old - 100 },
    content: [tool("unrelated", command, otherURL, 0, old - 50)],
  })
  const after = await start(t, readOpened, {}, before.contexts, clock)
  await setImmediate()
  assert.equal(after.models.length, 1)
  assert.doesNotMatch(after.models[0].prompt, /older:unrelated/)
  assert.deepEqual(await after.list(), { pullRequests: [opened] })
  await after.stop()

  const again = await start(t, readOpened, {}, before.contexts, clock)
  await setImmediate()
  assert.deepEqual(again.contextReads, [])
})

test("catch-up discovers a missed result in an idle child and skips unchanged contexts on later sweeps", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const now = Date.now()
  const clock = { created: 1, updated: now, idle: now }
  const contexts = new Map<string, object[]>([[`child-${t.name}`, [{
    id: "response", type: "assistant", time: { created: 2 },
    content: [
      tool("historical", command, otherURL, 0, now - 20 * 60_000),
      tool("created", command, `${url}\n`, 0, now),
    ],
  }]]])
  const app = await start(t, readOpened, {}, contexts, clock)
  await setImmediate()
  assert.equal(app.models.length, 1)
  assert.doesNotMatch(app.models[0].prompt, /response:historical/)
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })

  const reads = app.contextReads.length
  t.mock.timers.tick(60_000)
  await setImmediate()
  assert.equal(app.contextReads.length, reads)
  assert.equal(app.models.length, 1)
})

test("catch-up ignores inherited fork messages and a child in another workspace at the same path", async t => {
  const now = Date.now()
  const contexts = new Map<string, object[]>([
    [`main-${t.name}`, [{
      id: "response", type: "assistant", time: { created: now - 50 },
      content: [tool("created", command, url, 0, now - 40)],
    }]],
    [`child-${t.name}`, [{ ...shellResult, time: { created: now, completed: now } }]],
  ])
  const app = await start(t, readOpened, {}, contexts, { created: now, updated: now }, {
    fork: true, childWorkspaceID: "other-workspace",
  })
  await setImmediate()
  assert.deepEqual(app.contextReads, [app.rootID])
  assert.equal(app.models.length, 0)
  assert.deepEqual(await app.list(), { pullRequests: [] })
})

test("without model options the watcher lets OpenCode choose its default", async t => {
  const app = await start(t, async () => { throw new Error("GitHub unavailable") })
  app.contexts.set(app.rootID, [{
    id: "lookup", type: "assistant", content: [tool("view", "gh pr view", url)],
  }])
  await app.emit("session.execution.succeeded", app.rootID)
  assert.equal(app.models.length, 1)
  assert.equal(Object.hasOwn(app.models[0], "model"), false)
})

test("an effort setting without a model applies to OpenCode's default", async t => {
  const app = await start(t, async () => { throw new Error("GitHub unavailable") }, { effort: "low" })
  app.contexts.set(app.rootID, [{
    id: "lookup", type: "assistant", content: [tool("view", "gh pr view", url)],
  }])
  await app.emit("session.execution.succeeded", app.rootID)
  assert.equal(app.models.length, 1)
  assert.deepEqual(app.models[0].model, { providerID: "test-provider", id: "default-model", variant: "low" })
})

test("the list RPC distinguishes lookup failure from a valid empty list", async t => {
  const app = await start(t, readOpened)
  await assert.rejects(app.list("unavailable"), /Session not found/)
  assert.deepEqual(await app.list(), { pullRequests: [] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })
})
