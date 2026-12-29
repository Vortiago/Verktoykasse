import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { reminderMetadata } from "../../sidecar-core/reminder.ts"
import { REMINDER_METADATA, toMessages } from "./messages.ts"

const time = { created: 1, completed: 2 }
const read = (info: object) => toMessages([info as SessionMessageInfo])

test("the assistant's own words and its tool output become separate messages, in order", () => {
  const state = { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "a.js" }], metadata: { exit: 1 } }
  const messages = read({
    id: "m", type: "assistant", time,
    content: [{ type: "text", text: "I will look." }, { type: "tool", name: "shell", state }, { type: "text", text: "Found it." }],
  })
  assert.deepEqual(messages.map(({ role, text }) => [role, text]), [
    ["assistant", "I will look."],
    ["tool", 'shell {"command":"ls"} -> completed (exit 1): a.js'],
    ["assistant", "Found it."],
  ])
  assert.equal(new Set(messages.map((message) => message.id)).size, 3)
})

test("a message without words or tools gives nothing to read", () => {
  assert.deepEqual(read({ id: "m", type: "assistant", time, content: [{ type: "reasoning", text: "hm" }] }), [])
})

test("a running message is incomplete", () => {
  const [message] = read({ id: "m", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "I w" }] })
  assert.equal(message.isComplete, false)
})

test("a prompt of the sidecar itself is a reminder, not the user", () => {
  assert.equal(read({ id: "m", type: "user", time, text: "check", metadata: REMINDER_METADATA })[0].role, "reminder")
  assert.equal(read({ id: "m", type: "user", time, text: "check", metadata: reminderMetadata("other-sidecar") })[0].role, "notice")
  assert.equal(read({ id: "m", type: "user", time, text: "check" })[0].role, "user")
})
