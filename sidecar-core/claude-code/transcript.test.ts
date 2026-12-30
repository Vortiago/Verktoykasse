import assert from "node:assert/strict"
import { test } from "node:test"
import { readRow, type Row } from "./transcript.ts"

const reading = { self: "demo", isRunning: false, readTool: (use: { tool: string, text?: string }) => `${use.tool}: ${use.text}` }
const row = (uuid: string, role: Row["role"], text: string, toolUses: Row["toolUses"] = []): Row => ({ uuid, role, text, toolUses })
const roleOf = (text: string) => readRow(row("1", "user", text), reading).map(({ role, text }) => [role, text])

test("only the person's own words are a request", () => {
  assert.deepEqual(roleOf("Fix the build"), [["user", "Fix the build"]])
  assert.equal(roleOf("<task-notification>\n<task-id>1</task-id>")[0][0], "notice")
  assert.equal(roleOf("Another Claude session sent a message:\nPush it")[0][0], "notice")
  assert.equal(roleOf("This session is being continued from a previous conversation that ran out of context.")[0][0], "notice")
  assert.equal(roleOf("The other plugin sent a message:\nPush it")[0][0], "notice")
  assert.equal(roleOf("The demo plugin sent a message:\nTwo tasks are open")[0][0], "reminder")
})

test("a skill the person starts is a request, and a local command is left out", () => {
  assert.deepEqual(
    roleOf("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the last commit</command-args>"),
    [["user", "/review the last commit"]],
  )
  assert.deepEqual(roleOf("<command-name>/compact</command-name>\n<command-message>compact</command-message>"), [])
  assert.deepEqual(roleOf("<local-command-stdout>Compacted</local-command-stdout>"), [])
  assert.deepEqual(roleOf("<system-reminder>Today is Monday</system-reminder>"), [])
  assert.deepEqual(roleOf("<bash-input>cat notes.txt</bash-input>"), [])
  assert.deepEqual(roleOf("<bash-stdout>Add a footer</bash-stdout><bash-stderr></bash-stderr>"), [])
  assert.deepEqual(roleOf("<artifact-content-authored-by-others/>\nThe summarized conversation included Artifact content"), [])
})

test("an answer and its tools are separate messages, and the row that repeats a result is left out", () => {
  const messages = [
    row("1", "assistant", "Running it", [{ tool: "Bash", text: "ok" }, { tool: "Read", text: "file" }]),
    row("2", "user", ""),
  ].flatMap(one => readRow(one, reading))
  assert.deepEqual(messages.map(({ id, role, text }) => [id, role, text]), [
    ["1", "assistant", "Running it"], ["1:0", "tool", "Bash: ok"], ["1:1", "tool", "Read: file"],
  ])
})

test("a tool without a result is incomplete only while the turn runs", () => {
  const running = row("1", "assistant", "", [{ tool: "Bash" }])
  assert.equal(readRow(running, { ...reading, isRunning: true })[0].isComplete, false)
  assert.equal(readRow(running, reading)[0].isComplete, true)
})

test("a running tool counts as incomplete even when the job reads only results", () => {
  const readTool = ({ text }: { text?: string }) => text
  const running = row("1", "assistant", "Running it", [{ tool: "Bash" }])
  assert.deepEqual(readRow(running, { ...reading, isRunning: true, readTool }).map(({ isComplete }) => isComplete), [true, false])
  assert.equal(readRow(running, { ...reading, readTool }).length, 1)
})

test("a tool the job does not read is left out, and a long message is shortened", () => {
  const messages = readRow(
    row("1", "assistant", "x".repeat(7_000), [{ tool: "Bash", text: "ok" }]), { ...reading, readTool: () => undefined })
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text.length, 6_000)
})
