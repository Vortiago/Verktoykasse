import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { after, test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { readPullRequest } from "../../scripts/github.ts"
import { followPullRequests } from "./index.ts"
import type { WireList } from "./rpc.ts"

const home = mkdtempSync(join(tmpdir(), "opencode-pullrequests-"))
process.env.HOME = home
process.env.USERPROFILE = home
after(() => rmSync(home, { recursive: true, force: true }))

const url = "https://github.com/octo/repo/pull/12"
const otherURL = "https://github.com/octo/repo/pull/99"
const location = { directory: "/work" }

function tool(id: string, command: string, text: string, exit = 0) {
  return { type: "tool", id, name: "bash", state: {
    status: "completed", input: { command }, content: [{ type: "text", text }], metadata: { exit },
  } }
}

type SessionAPI = Context["session"]

async function start(t: TestContext, read: typeof readPullRequest, options: Context["options"] = {}) {
  const notifications: Parameters<SessionAPI["synthetic"]>[0][] = []
  const updates: string[] = []
  const models: { model?: object; prompt: string }[] = []
  const contexts = new Map<string, object[]>()
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const root = { id: `main-${t.name}`, location, time: { created: 1 } }
  const child = { ...root, id: `child-${t.name}`, parentID: root.id }
  let list!: (input: { sessionID: string }) => Promise<WireList>
  let types: string[] = []
  const ctx = {
    options, location,
    model: { default: async () => ({ data: { id: "default-model", providerID: "test-provider" } }) },
    session: {
      list: async () => ({ data: [root] }),
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === child.id) return child
        if (sessionID === root.id) return root
        throw new Error("Session not found")
      },
      context: async ({ sessionID }: { sessionID: string }) => contexts.get(sessionID) ?? [],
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
          return { text: JSON.stringify({ created: [
            { id: "response:created", url },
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
  const shutdown = async () => { await stop?.(); await writer.close() }
  t.after(shutdown)
  return {
    notifications, updates, models, contexts, rootID: root.id, childID: child.id,
    list: (sessionID = root.id) => list({ sessionID }),
    async emit(type: string, sessionID: string, data = {}, eventLocation = location) {
      assert.ok(types.includes(type))
      await writer.write({ type, location: eventLocation, data: { sessionID, ...data } })
      await setImmediate()
    },
  }
}

test("a child's creation shows on the parent and delivers one synthetic notice that can steer or resume it", async t => {
  const read = t.mock.fn<typeof readPullRequest>(async found => {
    assert.equal(found, url)
    return {
      pullRequest: { url, title: "A draft", state: "draft" },
      events: [{ id: "inline:1", kind: "review" }, { id: "check:1", kind: "ci" }],
      incomplete: false,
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
  await app.emit("session.execution.succeeded", app.childID)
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
