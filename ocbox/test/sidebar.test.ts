// Exercise the visible rows and the lifetime of a sidebar without a terminal.
import assert from "node:assert/strict"
import { test } from "node:test"
import { parseWorkers, progress, watchWorkers, type Worker } from "../sidebar.ts"

const worker = {
  worker: "ocbox-12345678", session: "ses_one", project: "/test/project", model: "fixture/echo",
  status: "running", activity: "busy", tasks: [], headline: null, pitch: null,
}
const rows = (...values: unknown[]) => values.map(value => JSON.stringify(value)).join("\n")
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test("a running container alone says nothing about the session", () => {
  const [idle, unknown, stopped] = parseWorkers(rows(
    { ...worker, activity: "idle" },
    { ...worker, activity: "unknown" },
    { ...worker, status: "exited" },
  ))
  assert.equal(progress(idle), "Idle")
  assert.equal(progress(unknown), "Container running")
  assert.equal(progress(stopped), "Container exited")
})

test("blocked tasks stay open even when the worker has replied", () => {
  const [entry] = parseWorkers(rows({ ...worker, activity: "succeeded", tasks: [
    { status: "completed", subject: "Compile" }, { status: "blocked", subject: "Ask for access" },
  ] }))
  assert.equal(progress(entry), "Replied · 1/2 · blocked")
})

test("a permission wait takes priority over task progress", () => {
  const [entry] = parseWorkers(rows({ ...worker, activity: "permission", tasks: [
    { status: "in_progress", subject: "Investigate" },
  ] }))
  assert.equal(progress(entry), "Waiting for permission · 0/1")
})

test("invalid rows and terminal controls do not spoil another worker", () => {
  const entries = parseWorkers(`invalid\n${rows(null, {}, { ...worker, worker: [worker.worker] }, {
    ...worker, headline: "Build\u001b\nreport", pitch: "First\nSecond\u0007",
    tasks: [{ subject: "Run\u0000 tests", status: "waiting" }, null],
  })}\n`)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].headline, "Build report")
  assert.equal(entries[0].pitch, "First\nSecond")
  assert.deepEqual(entries[0].tasks, [{ subject: "Run tests", status: "waiting" }])
  assert.equal(progress(entries[0]), "Working · 0/1 · waiting")
  assert.deepEqual(parseWorkers(""), [])
})

test("measurements keep their column labels and omit malformed rows", () => {
  const [entry] = parseWorkers(rows({ ...worker, results: {
    scope: "Two builds", columns: ["Before", "After"], rows: [["Time", "8s", "5s"], [], [null], ["Missing", "1s"]],
  } }))
  assert.equal(entry.measurements, "Two builds\nTime · Before: 8s · After: 5s")
})

test("closing a sidebar aborts a slow read and ignores its late reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = Promise.withResolvers<Worker[]>()
  const seen: (Worker[] | undefined)[] = []
  const reads: AbortSignal[] = []
  const dispose = watchWorkers("ses_parent", value => seen.push(value), (id, signal) => {
    assert.equal(id, "ses_parent")
    reads.push(signal)
    return pending.promise
  })
  t.mock.timers.tick(60_000)
  assert.equal(reads.length, 1)
  dispose()
  assert.ok(reads[0].aborted)
  pending.resolve(parseWorkers(rows(worker)))
  await settle()
  t.mock.timers.tick(60_000)
  assert.equal(reads.length, 1)
  assert.deepEqual(seen, [])
})

test("a failed refresh clears stale activity and the next read recovers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const seen: (Worker[] | undefined)[] = []
  const entries = parseWorkers(rows(worker))
  const dispose = watchWorkers("ses_parent", value => seen.push(value), async () => {
    if (seen.length === 1) throw new Error("Podman unavailable")
    return seen.length ? [] : entries
  })
  await settle()
  t.mock.timers.tick(60_000)
  await settle()
  t.mock.timers.tick(60_000)
  await settle()
  dispose()
  assert.deepEqual(seen, [entries, undefined, []])
})
