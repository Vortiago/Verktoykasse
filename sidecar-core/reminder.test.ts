import assert from "node:assert/strict"
import { test } from "node:test"
import { isSidecarPrompt, reminderMetadata } from "./reminder.ts"

test("a prompt from any sidecar is recognised, also one saved before the marker", () => {
  assert.ok(isSidecarPrompt({ metadata: reminderMetadata("a-new-sidecar") }))
  assert.ok(isSidecarPrompt({ metadata: { source: "tasklist-sidecar" } }))
})

test("a user's message is no sidecar prompt", () => {
  assert.ok(!isSidecarPrompt({}))
  assert.ok(!isSidecarPrompt({ metadata: { source: "editor" } }))
})
