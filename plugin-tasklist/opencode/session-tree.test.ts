import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { SessionInfo } from "@opencode/client"
import { createSessionTree } from "./session-tree.ts"

const NOW = 1_000

/** The fields that matter here, over a session that is idle since 20. */
const info = (id: string, fields: object = {}) =>
  ({ id, title: `title of ${id}`, location: { directory: "/work" }, time: { created: 5, updated: 20, busy: 10, idle: 20 }, ...fields }) as unknown as SessionInfo

function track(sessions: SessionInfo[], t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "session-tree-"))
  t.after(() => rmSync(directory, { recursive: true }))
  let delay = 0
  const tree = createSessionTree({
    directory,
    location: "/work",
    now: () => NOW,
    get: async (id) => {
      const found = sessions.find((session) => session.id === id)
      if (!found) throw new Error("not found")
      return found
    },
    children: async (id) => {
      const wait = delay
      delay = 0
      if (wait > 0) await new Promise((done) => setTimeout(done, wait))
      return sessions.filter((session) => session.parentID === id)
    },
    roots: async () => sessions.filter((session) => !session.parentID),
  })
  const path = (id: string) => join(directory, `${id}.json`)
  return { tree, slowNextRead: () => void (delay = 20), has: (id: string) => existsSync(path(id)), read: (id: string) => JSON.parse(readFileSync(path(id), "utf8")) }
}

test("a session file says what the session is and whether it works", async (t) => {
  const model = { providerID: "anthropic", id: "opus" }
  const { tree, read } = track([info("root", { agent: "build", model, time: { created: 5, updated: 30, busy: 30, idle: 20, viewed: 20 } })], t)
  await tree.refresh("root")
  assert.deepEqual(read("root"), {
    id: "root", title: "title of root", directory: "/work", agent: "build", model: "anthropic/opus",
    startedAt: 5, busySince: 30, idleSince: null, viewedAt: 20, outcome: null, updatedAt: NOW, subagents: [],
  })
})

test("an idle session has its last outcome, and no busy time", async (t) => {
  const { tree, read } = track([info("root", { outcome: "failed" })], t)
  await tree.refresh("root")
  const { busySince, idleSince, outcome, viewedAt } = read("root")
  assert.deepEqual({ busySince, idleSince, outcome, viewedAt }, { busySince: null, idleSince: 20, outcome: "failed", viewedAt: null })
})

test("an event of a nested subagent refreshes the file of its root, oldest subagent first", async (t) => {
  const { tree, read, has } = track([
    info("root"),
    info("late", { parentID: "root", time: { created: 9, updated: 9, busy: 9 } }),
    info("early", { parentID: "root" }),
    info("nested", { parentID: "early", agent: "explore" }),
  ], t)
  await tree.refresh("nested")
  const { subagents } = read("root")
  assert.deepEqual(subagents.map((child: { id: string }) => child.id), ["early", "late"])
  assert.equal(subagents[0].subagents[0].agent, "explore")
  assert.equal(subagents[1].busySince, 9)
  assert.equal(has("nested"), false)
})

test("an archived or deleted session loses its file", async (t) => {
  const sessions = [info("a"), info("b")]
  const { tree, has } = track(sessions, t)
  await Promise.all([tree.refresh("a"), tree.refresh("b")])
  sessions[0] = info("a", { time: { created: 5, updated: 30, archived: 30 } })
  sessions.pop()
  await Promise.all([tree.refresh("a"), tree.refresh("b")])
  assert.deepEqual([has("a"), has("b")], [false, false])
})

test("a session of another location gets no file", async (t) => {
  const { tree, has } = track([info("root", { location: { directory: "/elsewhere" } })], t)
  await tree.refresh("root")
  assert.equal(has("root"), false)
})

test("the start writes every root of the location", async (t) => {
  const { tree, has } = track([info("a"), info("b"), info("child", { parentID: "a" })], t)
  await tree.refreshAll()
  assert.deepEqual([has("a"), has("b"), has("child")], [true, true, false])
})

test("a slow refresh cannot overwrite a newer one", async (t) => {
  const sessions = [info("root", { title: "old" })]
  const { tree, read, slowNextRead } = track(sessions, t)
  slowNextRead()
  const slow = tree.refresh("root")
  await new Promise(setImmediate)
  sessions[0] = info("root", { title: "new" })
  await Promise.all([slow, tree.refresh("root")])
  assert.equal(read("root").title, "new")
})

test("a prune removes the file of a session that another server deleted, and rewrites no other", async (t) => {
  const sessions = [info("kept"), info("gone")]
  const { tree, has, read } = track(sessions, t)
  await tree.refreshAll()
  sessions.pop()
  sessions[0] = info("kept", { title: "changed" })
  await tree.prune()
  assert.deepEqual([has("kept"), has("gone")], [true, false])
  assert.equal(read("kept").title, "title of kept")
})

test("a deleted subagent leaves the tree of its root", async (t) => {
  const sessions = [info("root"), info("child", { parentID: "root" }), info("nested", { parentID: "child" })]
  const { tree, has, read } = track(sessions, t)
  await tree.refresh("root")
  sessions.pop()
  await tree.refresh("nested")
  assert.deepEqual(read("root").subagents[0].subagents, [])
  sessions.pop()
  await tree.refresh("child")
  assert.deepEqual(read("root").subagents, [])
  assert.equal(has("root"), true)
})
