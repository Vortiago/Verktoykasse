import assert from "node:assert/strict"
import { test } from "node:test"
import { claimLocation } from "./ownership.ts"

const location = { directory: "/work" }

test("a newer copy stops the one that never got its cleanup", () => {
  const dropped = claimLocation("reload", location)
  assert.ok(dropped.takeOver())
  const current = claimLocation("reload", location)
  assert.ok(!dropped.signal.aborted)
  assert.ok(current.takeOver())
  assert.ok(dropped.signal.aborted)
  assert.ok(!current.signal.aborted)
})

test("an older setup that finishes last stops itself", () => {
  const older = claimLocation("overlap", location)
  const newer = claimLocation("overlap", location)
  assert.ok(newer.takeOver())
  assert.equal(older.takeOver(), false)
  assert.ok(older.signal.aborted)
  assert.ok(!newer.signal.aborted)
})

test("a released location is free, also for a setup that started earlier", () => {
  const older = claimLocation("release", location)
  const newer = claimLocation("release", location)
  newer.takeOver()
  newer.release()
  assert.ok(older.takeOver())
})

test("other plugins, directories and workspaces keep their own copy", () => {
  const claims = [
    claimLocation("one", location),
    claimLocation("two", location),
    claimLocation("one", { directory: "/other" }),
    claimLocation("one", { ...location, workspaceID: "w" }),
  ]
  for (const { takeOver } of claims) assert.ok(takeOver())
  for (const { signal } of claims) assert.ok(!signal.aborted)
})
