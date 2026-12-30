import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { atTurnEnd, toMessages } from "./messages.ts"

const read = (...messages: object[]) => toMessages(messages as SessionMessageInfo[])

test("only visible conversation and completed measurements reach the summary model", () => {
  const state = {
    status: "completed", input: { command: "private input" }, metadata: { exit: 0 },
    content: [{ type: "text", text: "Median 2.4 s" }],
  }
  const messages = read(
    { id: "u", type: "user", text: "Compare the models" },
    { id: "s", type: "system", text: "private instructions" },
    { id: "a", type: "assistant", time: { completed: 1 }, content: [
      { type: "reasoning", text: "private reasoning" },
      { type: "tool", name: "shell", state },
      { type: "tool", name: "read", state: { ...state, content: [{ type: "text", text: "private file" }] } },
      { type: "text", text: "Sol leads." },
    ] },
    { id: "active", type: "assistant", time: {}, content: [{ type: "text", text: "unfinished" }] },
  )
  assert.deepEqual(messages.map(message => [message.role, message.text]), [
    ["user", "Compare the models"], ["tool", "Median 2.4 s"], ["assistant", "Sol leads."],
  ])
  assert.equal(new Set(messages.map(message => message.id)).size, messages.length)
})

test("a completed compaction can give an old session context without becoming a new request", () => {
  const [message] = read({ id: "c", type: "compaction", status: "completed", summary: "Comparing two models." })
  assert.equal(message.role, "notice")
  assert.equal(message.text, "Comparing two models.")
})

test("Refresh can include successful standalone shell results without command text", () => {
  const command = { id: "cmd", type: "shell", command: "private command", status: "exited", exit: 0, output: { output: "Median 2.4 s" } }
  const messages = read(command, { ...command, id: "bad", exit: 1 }, { ...command, id: "live", status: "running" })
  assert.deepEqual(messages, [{ id: "cmd", role: "tool", text: "Median 2.4 s", isComplete: true }])
})

test("a turn ending before a second answer cannot read that answer", () => {
  const infos = [1, 4].flatMap(created => [
    { id: `u${created}`, type: "user", text: "Check the result", time: { created } },
    { id: `a${created}`, type: "assistant", time: { created: created + 1, completed: created + 1 }, content: [{ type: "text", text: "Done" }] },
    { id: `i${created}`, type: "idle", time: { created: created + 2 } },
  ]) as SessionMessageInfo[]
  assert.deepEqual(atTurnEnd(infos, 3)?.map(message => message.id), ["u1", "a1:0"])
})
