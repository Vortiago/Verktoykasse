import assert from "node:assert/strict"
import { test } from "node:test"
import type { WireTask } from "./rpc.ts"
import { taskListKey } from "./sidebar.ts"

function task(id: string, status: WireTask["status"] = "completed"): WireTask {
  return { id, subject: `Task ${id}`, status, source: "user" }
}

test("dropping the first task keeps the group open, but replacing the whole list resets it", () => {
  const initial = { model: "test", tasks: [task("1"), task("2")] }
  const updated = { model: "test", tasks: [task("2"), task("3")] }
  const replacement = { model: "test", tasks: [task("4"), task("5")] }
  const key = taskListKey(initial)
  assert.ok(key)
  assert.equal(taskListKey(updated, initial, key), key)
  assert.notEqual(taskListKey(replacement, updated, key), key)
})
