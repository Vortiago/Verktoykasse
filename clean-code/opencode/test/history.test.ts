// The server can replace a plugin instance while its last review is still saving.
import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewHistory } from "../history.ts"

const location = { directory: "/project" }
const entry = {
  state: "clean", model: "provider/model#low", durationMs: 8_500, finishedAt: 1_800_000_000_000,
  findingCount: 0, modelCalls: 1,
} as const

function store() {
  const saved = new Map<string, unknown>()
  return {
    get: async (key: string) => saved.get(key),
    set: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)) },
    remove: async (key: string) => { saved.delete(key) },
  }
}

test("keep the latest twenty results per session, newest first, across reloads", async () => {
  const storage = store()
  const history = reviewHistory(storage, location)
  for (let index = 0; index < 23; index++) history.append("ses_first", { ...entry, durationMs: index })
  history.append("ses_second", entry)
  const reloaded = reviewHistory(storage, location)
  const result = await reloaded.read("ses_first")
  assert.deepEqual(result.history.map(item => item.durationMs), Array.from({ length: 20 }, (_, index) => 22 - index))
  assert.deepEqual((await reloaded.read("ses_second")).history, [entry])
  assert.deepEqual((await reviewHistory(storage, { directory: "/else" }).read("ses_first")).history, [])
  assert.deepEqual((await reviewHistory(storage, { ...location, workspaceID: "other" }).read("ses_first")).history, [])
  assert.equal((await storage.get("ses_first")), undefined)
})

test("a slow save cannot replace a later result or resurrect a deleted session", async () => {
  const storage = store()
  const release = Promise.withResolvers<void>()
  const set = storage.set
  storage.set = async (key, value) => {
    await release.promise
    return set(key, value)
  }
  const first = reviewHistory(storage, location)
  first.append("ses_1", entry)
  first.append("ses_2", entry)
  const second = reviewHistory(storage, location)
  second.append("ses_1", { ...entry, state: "timeout" })
  second.remove("ses_2")
  release.resolve()
  assert.deepEqual((await second.read("ses_1")).history.map(item => item.state), ["timeout", "clean"])
  assert.deepEqual((await second.read("ses_2")).history, [])
})

test("invalid stored records cannot inject text or fields into the status", async () => {
  const storage = store()
  storage.get = async () => [
    { ...entry, files: ["private.js"] }, null, { ...entry, model: "model\u001b[2J" },
    { ...entry, state: "running" }, { ...entry, durationMs: -1 }, { ...entry, finishedAt: 1e30 },
    { ...entry, modelCalls: "two" }, { ...entry, findingCount: 0.5 },
  ]
  const { history } = await reviewHistory(storage, location).read("ses_1")
  assert.deepEqual(history, [entry])
})

test("a saved recheck cannot claim a result that contradicts its counts", async () => {
  const storage = store()
  const recheck = { resolved: 1, open: 0, unverified: 0 }
  const resolved = { ...entry, state: "resolved", recheck }
  storage.get = async () => [
    { ...resolved, recheck: { ...recheck, path: "private.js" } },
    { ...entry, recheck }, { ...entry, state: "resolved" }, { ...resolved, findingCount: 1 },
    { ...resolved, recheck: { ...recheck, unverified: 1 } }, { ...resolved, recheck: { ...recheck, open: 1 } },
    { ...resolved, state: "open" }, { ...resolved, state: "unverified" },
    { ...resolved, recheck: { ...recheck, resolved: 6 } },
  ]
  const { history } = await reviewHistory(storage, location).read("ses_1")
  assert.deepEqual(history, [resolved])
})

test("cancelled history cannot display an arbitrary reason from storage", async () => {
  const storage = store()
  const cancelled = { ...entry, state: "cancelled" }
  storage.get = async () => [{ ...cancelled, cancelReason: "private error", addedLines: 12, fileCount: -1, lookups: 2 }]
  const { history } = await reviewHistory(storage, location).read("ses_1")
  assert.deepEqual(history, [cancelled])
})

test("storage errors expose no details and do not poison the next save", async t => {
  const storage = store()
  const history = reviewHistory(storage, location)
  const warnings = t.mock.method(console, "warn", () => {})
  const set = storage.set
  storage.set = async () => { throw new Error("private error") }
  history.append("ses_1", entry)
  assert.equal((await history.read("ses_1")).historyUnavailable, true)
  storage.set = set
  history.append("ses_1", entry)
  assert.deepEqual(await history.read("ses_1"), { history: [entry] })
  storage.get = async () => { throw new Error("private error") }
  assert.deepEqual(await history.read("ses_1"), { history: [], historyUnavailable: true })
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /private error/)
})
