// Exercise the visible rows and the lifetime of a sidebar without a terminal.
import assert from "node:assert/strict"
import { test } from "node:test"
import { matchingWorkers, orderedWorkers, parseWorkers, progress, resolutionAction, sidebarWorkers, threadTitle, watchWorkers, workerKey, type Worker } from "../sidebar.ts"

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
  assert.equal(progress(unknown), "Unknown")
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

test("sidebar sorts activity, keeps stable ties, and counts only visible assignments", () => {
  const entry = (id: string, activity: string, other = {}) =>
    ({ ...worker, worker: `ocbox-${id.padStart(8, "0")}`, activity, title: id, ...other })
  const all = parseWorkers(rows(
    entry("1", "idle"), entry("2", "unknown"), entry("3", "failed"), entry("4", "interrupted"),
    entry("5", "queued", { resolvedAt: 1234 }), entry("6", "busy", { resolvedAt: 1234 }),
    entry("7", "permission", { resolvedAt: 1234 }), entry("8", "idle"),
    entry("9", "idle", { resolvedAt: 1234 }), entry("10", "unknown", { queued: 2, resolvedAt: 1234 }),
  ))
  const ordered = ["7", "6", "5", "10", "2", "3", "4", "1", "8"]
  assert.deepEqual(sidebarWorkers(all).map(threadTitle), ordered)
  assert.deepEqual(sidebarWorkers([...all].reverse()).map(threadTitle), ordered)
  assert.deepEqual(orderedWorkers(all).map(threadTitle), [...ordered, "9"])
  assert.deepEqual(matchingWorkers(orderedWorkers(all), " resolved ").map(threadTitle), ["9"])
  assert.deepEqual(matchingWorkers(orderedWorkers(all), "waiting for permission").map(threadTitle), ["7"])
  assert.equal(all.length, 10)
  assert.deepEqual(sidebarWorkers(all).map(resolutionAction),
    [undefined, undefined, undefined, undefined, undefined, "resolve", "resolve", "resolve", "resolve"])
  assert.equal(resolutionAction(all[8]), "reopen")
  assert.equal(sidebarWorkers(all.map(item => item.title === "9" ? { ...item, resolvedAt: null } : item)).length, 10)
})

test("a clicked identity remains bound to its own session across refresh and reorder", () => {
  const entries = parseWorkers(rows({ ...worker, activity: "idle", title: "Clicked" },
    { ...worker, worker: "ocbox-12345679", session: "ses_two", activity: "idle", title: "Neighbour" }))
  const clicked = workerKey(sidebarWorkers(entries)[1])
  const refreshed = sidebarWorkers([{ ...entries[0], activity: "idle" }, { ...entries[1], activity: "failed" }])
  assert.equal(workerKey(refreshed[0]), clicked)
  assert.notEqual(workerKey(refreshed[1]), clicked)
  assert.equal(refreshed.find(item => workerKey(item) === clicked)?.title, "Neighbour")
  const rebound = sidebarWorkers([entries[0], { ...entries[1], session: "ses_new" }])
  assert.equal(rebound.find(item => workerKey(item) === clicked), undefined)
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
