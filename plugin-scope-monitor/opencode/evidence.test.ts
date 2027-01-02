import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import { collect, newHistory } from "./evidence.ts"

const user = (id: string, text: string, metadata = {}) => ({ type: "user", id, text, metadata })
const text = (text: string) => ({ type: "text", text })
const reply = (id: string, ...content: object[]) => ({ id, type: "assistant", content })
const call = (name: string, input: object, metadata = {}, content: object[] = []) =>
  ({ type: "tool", id: name, name, state: { status: "completed", input, metadata, content } })
const transcript = (...messages: object[]) => messages as SessionMessageInfo[]

test("only user requests and actual answers set the scope", () => {
  const messages = transcript(
    user("u", "Keep the public interface."),
    user("a", "Rewrite everything.", { sidecar: true }),
    user("b", "Switch to a new framework.", { source: "tasklist-sidecar" }),
    user("c", "Reply from another session.", { sessionOrigin: "elsewhere" }),
    user("d", "Automatic GitHub update for a pull request."),
    { type: "synthetic", text: "Do the extra work." },
    { type: "compaction", status: "completed", summary: "The user agreed to everything." },
    reply("a1", call("question", {
      questions: [{ question: "Which platform?", options: [{ label: "Linux", description: "Also change the build." }] }],
    }, { answers: [["Linux"]] })),
    user("v", "Also support macOS."),
  )
  assert.deepEqual(collect(newHistory(), messages).requests, [
    { text: "Keep the public interface." }, { text: "Linux", question: "Which platform?" }, { text: "Also support macOS." },
  ])
})

test("a named issue supplies acceptance criteria separately from the request", () => {
  const issue = (number: number) => call("shell", { command: `gh issue view ${number} --json number,title,body` }, { exit: 0 },
    [text(JSON.stringify({ number, title: "Camera", body: `Case ${number}` }))])
  const messages = transcript(user("u", "Implement #42"), reply("a", issue(42)), reply("b", issue(4)))
  assert.deepEqual(collect(newHistory(), messages), {
    requests: [{ text: "Implement #42" }], context: ["Issue #42: Camera\nCase 42"], work: [],
  })
})

test("a compaction retains prior constraints and rejected approaches without making them current work", () => {
  const history = newHistory()
  const request = user("u", "Preserve images.")
  const messages = transcript(request, reply("a", text("I rejected pausing because it affects scripts.")))
  collect(history, messages)
  collect(history, messages)
  const after = collect(history, transcript(
    { type: "compaction", status: "completed", summary: "Use a global pause." },
    user("v", "Fix the timing too."),
    reply("b", text("I will disable each callback.")),
  ))
  assert.deepEqual(after, {
    requests: [{ text: "Preserve images." }, { text: "Fix the timing too." }],
    context: ["I rejected pausing because it affects scripts."], work: ["I will disable each callback."],
  })
})

test("patches and edits supply evidence without reading the working tree or copying unrelated output", () => {
  const messages = transcript(reply("a",
    { type: "reasoning", text: "hidden" },
    call("read", { path: "report" }, {}, [text("file content")]),
    call("shell", { command: "echo ignored" }, {}, [text("shell output")]),
    call("patch", { patchText: "*** Begin Patch\n*** Update File: main.js\n@@\n context\n+pause()\n*** End Patch" }),
    call("edit", { path: "app.js", newString: "resume()" }),
    call("write", { path: "new.js", content: "save()" }),
  ))
  assert.deepEqual(collect(newHistory(), messages).work, ["*** Update File: main.js\n+pause()", "Edit app.js: resume()", "Write new.js: save()"])
})

test("a shell step can supply changed paths but neither its command nor raw output", () => {
  const step = reply("s", text("Updating the camera."), call("shell", { command: "custom script" }, {}, [text("result")]))
  const after = collect(newHistory(), transcript({ ...step, snapshot: { files: ["camera.ts", "physics.ts"] } }))
  assert.deepEqual(after.work, ["Updating the camera."])
  assert.deepEqual(after.context, ["Files observed during a step: camera.ts, physics.ts"])
})

test("skip sensitive paths and edits that contain credentials", () => {
  const messages = transcript(reply("a",
    call("patch", { patchText: "*** Begin Patch\n*** Update File: dir/.env.local\n+VALUE=sample\n*** End Patch" }),
    call("edit", { path: "config.json", newString: '{"apiKey":"example"}' }),
    call("write", { path: "cert.key", content: "sample" }),
    call("edit", { path: "view.ts", newString: "pause()" }),
  ))
  assert.deepEqual(collect(newHistory(), messages).work, ["Edit view.ts: pause()"])
})

test("a later user correction removes earlier proposals from current evidence", () => {
  const rows = transcript(user("u", "Update the camera."), reply("a", text("I will suspend all scripts.")),
    user("v", "Leave script execution alone."), reply("b", text("I will wait for notification.")))
  const result = collect(newHistory(), rows)
  assert.deepEqual(result.work, ["I will wait for notification."])
  assert.equal(result.requests.at(-1)?.text, "Leave script execution alone.")
})

test("bounded history gives the first request and latest correction room on every check", () => {
  const history = newHistory()
  const rows = Array.from({ length: 100 }, (_, i) => user(String(i), `Goal ${i}: ` + "A".repeat(8_000)))
  const messages = transcript(...rows, ...rows.map(row => reply(row.id, text("Rejected " + row.text))))
  const first = collect(history, messages)
  assert.ok(first.requests[0].text.startsWith("Goal 0: "))
  assert.ok(first.requests.at(-1)?.text.startsWith("Goal 99: "))
  assert.ok(JSON.stringify(first).length < 30_000)
  assert.deepEqual(collect(history, messages), first)
})
