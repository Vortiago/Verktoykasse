// The sidebar groups a copy so the sidecar can keep the full list in creation order.
import assert from "node:assert/strict"
import { test } from "node:test"
import type { WireTask } from "./rpc.ts"
import { sidebarTasks, taskListKey } from "./sidebar.ts"

function task(id: string, status: WireTask["status"] = "completed"): WireTask {
  return { id, subject: `Task ${id}`, status, source: "user" }
}

test("all open tasks precede the five most recent completions, even when the first task finishes last", () => {
  const last = { ...task("1"), completionOrder: 7 }
  const pending = task("2", "pending")
  const blocked = task("4", "blocked")
  const waiting = task("6", "waiting")
  const active = task("11", "in_progress")
  const [first, second, ...recent] = ["3", "5", "7", "8", "9", "10"].map((id, index) => ({
    ...task(id), completionOrder: index + 1,
  }))
  const tasks = Object.freeze([last, pending, first, blocked, second, waiting, ...recent, active])
  assert.deepEqual(sidebarTasks(tasks), {
    visible: [pending, blocked, waiting, active, last, ...recent.toReversed()],
    older: [second, first],
  })
})

test("lists with at most five completions have no older group", () => {
  assert.deepEqual(sidebarTasks([]), { visible: [], older: [] })
  const active = task("6", "in_progress")
  const done = ["1", "2", "3", "4", "5"].map(id => task(id))
  assert.deepEqual(sidebarTasks([...done, active]), { visible: [active, ...done.toReversed()], older: [] })
})

test("existing completions use list order behind a newly recorded completion", () => {
  const latest = { ...task("1"), completionOrder: 1 }
  const tasks = [latest, task("2"), task("3"), task("4"), task("5"), task("6")]
  assert.deepEqual(sidebarTasks(tasks), {
    visible: [latest, task("6"), task("5"), task("4"), task("3")],
    older: [task("2")],
  })
})

test("dropping the first task keeps the group open, but replacing the whole list resets it", () => {
  const initial = { model: "test", tasks: [task("1"), task("2")] }
  const updated = { model: "test", tasks: [task("2"), task("3")] }
  const replacement = { model: "test", tasks: [task("4"), task("5")] }
  const key = taskListKey(initial)
  assert.ok(key)
  assert.equal(taskListKey(updated, initial, key), key)
  assert.notEqual(taskListKey(replacement, updated, key), key)
})
