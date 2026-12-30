// Exercise the visible rows and the lifetime of a sidebar without a terminal.
import assert from "node:assert/strict"
import { test } from "node:test"
import { parseWorkers, progress, resolutionAction, threadTitle, watchWorkers, type Worker } from "../sidebar.ts"

const worker = {
  worker: "ocbox-12345678", session: "ses_one", project: "/test/project", model: "fixture/echo",
  status: "running", activity: "busy", tasks: [], headline: null, pitch: null,
}
const rows = (...values: unknown[]) => values.map(value => JSON.stringify(value)).join("\n")
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test("a stable assignment title survives a change to the summary headline", () => {
  const named = { ...worker, title: "GitHub PR watcher", project: "/repos/Toolbox/main" }
  const entries = parseWorkers(rows(
    { ...named, headline: "Review notifications" },
    { ...named, headline: "Updating examples" },
    { ...named, title: worker.worker, headline: "Review notifications" },
    { ...named, title: "   ", headline: "Review notifications" },
  ))
  assert.deepEqual(entries.map(threadTitle), [
    "GitHub PR watcher", "GitHub PR watcher", "Review notifications", "Review notifications",
  ])
})

test("a thread without a title or summary uses its current task or project", () => {
  const checkout = { ...worker, project: "/repos/Toolbox/main" }
  const entries = parseWorkers(rows(
    { ...checkout, tasks: [{ subject: "Read", status: "completed" }, { subject: "Test", status: "in_progress" }] },
    { ...checkout, tasks: [{ subject: "Read", status: "completed" }, { subject: "Check the build", status: "blocked" }] },
    { ...checkout, tasks: [{ subject: "Read", status: "pending" }] },
    checkout, worker, { ...checkout, project: "main" }, { ...checkout, project: "C:\\repos\\Demo\\Main\\" },
  ))
  assert.deepEqual(entries.map(threadTitle), ["Test", "Check the build", "Read", "Toolbox", "project", "Thread", "Demo"])
})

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

test("a reply and a finished checklist both leave the assignment open", () => {
  const entries = parseWorkers(rows(
    { ...worker, activity: "succeeded" },
    { ...worker, activity: "idle", resolvedAt: null, tasks: [{ status: "completed", subject: "Test" }] },
  ))
  assert.deepEqual(entries.map(progress), ["Idle", "Idle · 1/1"])
  assert.deepEqual(entries.map(resolutionAction), ["resolve", "resolve"])
})

test("only a valid host timestamp marks an assignment resolved", () => {
  const entries = parseWorkers(rows(...[0, 1234, -1, 1.5, "1234", true].map(resolvedAt =>
    ({ ...worker, activity: "idle", resolvedAt }))))
  assert.deepEqual(entries.map(progress), ["Resolved", "Resolved", "Idle", "Idle", "Idle", "Idle"])
  assert.deepEqual(entries.map(resolutionAction), ["reopen", "reopen", "resolve", "resolve", "resolve", "resolve"])
})

test("working and permission waits remain visible during a follow-up", () => {
  const entries = parseWorkers(rows(
    { ...worker, resolvedAt: 1234 },
    { ...worker, activity: "permission", resolvedAt: 1234 },
  ))
  assert.deepEqual(entries.map(progress), ["Working", "Waiting for permission"])
  assert.deepEqual(entries.map(resolutionAction), [undefined, undefined])
})

test("blocked tasks stay visible after the worker replies", () => {
  const [entry] = parseWorkers(rows({ ...worker, activity: "succeeded", tasks: [
    { status: "completed", subject: "Compile" }, { status: "blocked", subject: "Ask for access" },
  ] }))
  assert.equal(progress(entry), "Idle · 1/2 · blocked")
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
