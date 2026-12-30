import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { after, test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { ReadPullRequest } from "../scripts/github.ts"
import { followPullRequests } from "./index.ts"
import type { WireList } from "./rpc.ts"

const home = mkdtempSync(join(tmpdir(), "opencode-pullrequests-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.TMPDIR = process.env.TEMP = home
after(() => rmSync(home, { recursive: true, force: true }))

const url = "https://github.com/octo/repo/pull/12"
const otherURL = "https://github.com/octo/repo/pull/99"
const location = { directory: "/work" }

const MINUTE = 60_000
const command = "gh pr create --repo octo/repo --base main --head docs/example --title Example --body Text"

function tool(id: string, text: string, { exit = 0, completed = Date.now(), ran = completed - 1 }: { exit?: number; completed?: number; ran?: number } = {}) {
  return { type: "tool", id, name: "bash", state: {
    status: "completed", input: { command }, content: [{ type: "text", text }], metadata: { exit },
  }, time: { created: ran, ran, completed } }
}

type SessionAPI = Context["session"]
type SessionTime = { created: number; updated: number; busy?: number; idle?: number }

async function start(
  t: TestContext,
  read: ReadPullRequest,
  contexts = new Map<string, object[]>(),
  time: SessionTime = { created: 1, updated: 1 },
  fixture: { childWorkspaceID?: string; fork?: boolean } = {},
) {
  const notifications: Parameters<SessionAPI["synthetic"]>[0][] = []
  const updates: string[] = []
  const contextReads: string[] = []
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const root = { id: `main-${t.name}`, location, time, ...(fixture.fork ? { fork: {} } : {}) }
  const child = { ...root, id: `child-${t.name}`, parentID: root.id,
    location: { ...location, workspaceID: fixture.childWorkspaceID } }
  let list!: (input: { sessionID: string }) => Promise<WireList>
  let types: string[] = []
  const ctx = {
    options: {}, location,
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
  const stop = await followPullRequests(ctx as unknown as Context, read, async () => "the log")
  let stopped: Promise<void> | undefined
  const shutdown = () => stopped ??= (async () => { await stop?.(); await writer.close() })()
  t.after(shutdown)
  return {
    notifications, updates, contexts, contextReads, rootID: root.id, childID: child.id, stop: shutdown,
    list: (sessionID = root.id) => list({ sessionID }),
    async emit(type: string, sessionID: string, data = {}, eventLocation = location) {
      // Like the OpenCode event service, deliver only the events the plugin requested.
      if (!types.includes(type)) return
      await writer.write({ type, location: eventLocation, data: { sessionID, ...data } })
      await setImmediate()
    },
  }
}

const opened = { url, title: "An example", state: "open" } as const
/** GitHub, where only the first link is new. */
const readOpened: ReadPullRequest = async found => ({
  pullRequest: { ...opened, url: found }, events: [], createdAt: found === url ? Date.now() : 1, incomplete: false,
})
const response = (...content: object[]) => ({ id: "response", type: "assistant", time: { created: 2 }, content })
const linkEvent = { content: [{ type: "text", text: url }] }

test("a child's creation shows on the parent and delivers one synthetic notice that can steer or resume it", async t => {
  const app = await start(t, async found => ({
    ...await readOpened(found),
    events: [{ id: "comment:1", kind: "review" }, { id: "check:1", kind: "ci", name: "gate/lint", jobID: "34" }],
  }))
  app.contexts.set(app.childID, [
    { id: "user", type: "user", time: { created: 1 }, text: otherURL },
    response({ type: "text", text: otherURL }, tool("created", url), tool("unrelated", otherURL)),
  ])
  await app.emit("session.tool.success", app.childID, linkEvent, { directory: "/elsewhere" })
  assert.deepEqual(app.contextReads, [])
  await app.emit("session.tool.success", app.childID, linkEvent)
  // The log is a real file, so the look needs more than one turn of the event loop.
  await t.waitFor(() => assert.ok(app.updates.length > 0))
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })
  assert.ok(app.updates.every(id => id === app.rootID))
  assert.equal(app.notifications.length, 1)
  const update = app.notifications[0]
  assert.equal(update.sessionID, app.rootID)
  assert.equal(update.description, "GitHub pull request update")
  assert.equal(update.delivery, "steer")
  assert.equal(update.resume, true)
  assert.equal(update.metadata?.sidecar, true)
  assert.match(update.text, /1 new review or discussion update/)
  assert.match(update.text, /1 new failing CI check:\n  - gate\/lint, log: /)
  assert.equal(readFileSync(join(home, "opencode", "github-job-34.log"), "utf8"), "the log")
})

test("a tool call counts from its start, and a command that fails afterwards still created its pull request", async t => {
  const now = Date.now()
  const app = await start(t, async found => ({ ...await readOpened(found), createdAt: now - 8 * MINUTE }))
  app.contexts.set(app.rootID, [response(
    tool("watched", url, { ran: now - 9 * MINUTE, completed: now, exit: 1 }),
    tool("viewed", otherURL, { completed: now }),
  )])
  await app.emit("session.tool.success", app.rootID, linkEvent)
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
})

test("a standalone shell result is recognized on shell.ended while the main turn is still busy", async t => {
  const now = Date.now()
  const output = { output: `${url}\n`, size: url.length + 1, cursor: url.length + 1, truncated: false }
  const shell = { type: "shell", id: "shell", shellID: "shell-fixture", command, status: "exited", exit: 0, output, time: { created: now, completed: now } }
  const app = await start(t, readOpened, undefined, { created: 1, updated: 1, busy: 2 })
  app.contexts.set(app.rootID, [shell, { ...shell, id: "pending", status: "running", output: undefined, time: { created: now } }])
  await app.emit("session.shell.ended", app.rootID, { shell: { id: shell.shellID }, output })
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
})

test("reload catches up on an active root's missed tool result, and keeps the list", async t => {
  const time = { created: 1, updated: Date.now(), busy: 2 }
  const before = await start(t, readOpened, undefined, time)
  await before.stop()
  // The tool result was committed to /context while the watcher was not subscribed.
  before.contexts.set(before.rootID, [response(tool("created", `${url}\n`))])
  const reloaded = await start(t, readOpened, before.contexts, time)
  await setImmediate()
  assert.deepEqual(await reloaded.list(), { pullRequests: [opened] })
  await reloaded.stop()
  const again = await start(t, readOpened)
  assert.deepEqual(await again.list(), { pullRequests: [opened] })
})

test("a link that GitHub could not date is asked about again after a reload", async t => {
  const before = await start(t, async () => { throw new Error("GitHub unavailable") })
  before.contexts.set(before.rootID, [response(tool("created", url))])
  await before.emit("session.tool.success", before.rootID, linkEvent)
  assert.deepEqual(await before.list(), { pullRequests: [] })
  await before.stop()
  const after = await start(t, readOpened)
  await setImmediate()
  assert.deepEqual(await after.list(), { pullRequests: [opened] })
  assert.deepEqual(after.contextReads, [])
})

test("a sweep finds a missed result in an idle child, and skips old results and unchanged sessions", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const now = Date.now()
  const reads: string[] = []
  const contexts = new Map<string, object[]>([[`child-${t.name}`, [response(
    tool("historical", "https://github.com/octo/repo/pull/7", { completed: now - 20 * MINUTE }),
    tool("unrelated", otherURL, { completed: now }),
    tool("created", `${url}\n`, { completed: now }),
  )]]])
  const app = await start(t, async found => { reads.push(found); return readOpened(found) }, contexts, { created: 1, updated: now, idle: now })
  await setImmediate()
  assert.deepEqual(await app.list(), { pullRequests: [opened] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })
  assert.deepEqual([...new Set(reads)].sort(), [url, otherURL].sort())

  const contextReads = app.contextReads.length
  t.mock.timers.tick(MINUTE)
  await setImmediate()
  assert.equal(app.contextReads.length, contextReads)
  assert.equal(reads.filter(found => found === otherURL).length, 1)
})

test("a sweep ignores inherited fork messages and a child in another workspace at the same path", async t => {
  const now = Date.now()
  const contexts = new Map<string, object[]>([
    [`main-${t.name}`, [{ ...response(tool("created", url)), time: { created: now - 50 } }]],
    [`child-${t.name}`, [response(tool("created", url))]],
  ])
  const app = await start(t, readOpened, contexts, { created: now, updated: now }, {
    fork: true, childWorkspaceID: "other-workspace",
  })
  await setImmediate()
  assert.deepEqual(app.contextReads, [app.rootID])
  assert.deepEqual(await app.list(), { pullRequests: [] })
})

test("the list RPC distinguishes lookup failure from a valid empty list", async t => {
  const app = await start(t, readOpened)
  await assert.rejects(app.list("unavailable"), /Session not found/)
  assert.deepEqual(await app.list(), { pullRequests: [] })
  assert.deepEqual(await app.list(app.childID), { pullRequests: [] })
})
