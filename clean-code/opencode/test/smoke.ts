// The installed OpenCode CLI must finish a Build turn before the reviewer answers.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Lookup } from "../reviewer.ts"
import { openCode, type Request, WORKTREE } from "./server.ts"

const QUOTE = "const unused = 1;"
const CONTENT = [QUOTE, ...Array.from({ length: 9 }, (_, n) => `show(${n});`)].join("\n")
const FILE = "src/time.js"
const FINDING = { path: FILE, line: 1, quote: QUOTE, rule: "Dead code", reason: "Unused.", fix: "Remove it." }

function write(request: Request, file: string) {
  const path = `${WORKTREE}/${file}`
  const patchText = `*** Begin Patch\n*** Add File: ${path}\n+${CONTENT.replaceAll("\n", "\n+")}\n*** End Patch`
  const patch = request.tools?.some(tool => tool.function.name === "patch")
  const args = patch ? { patchText } : { path, content: CONTENT }
  const tool = { name: patch ? "patch" : "write", arguments: JSON.stringify(args) }
  return { tool_calls: [{ type: "function", id: file === FILE ? "first" : "fix", function: tool }] }
}

function model(findings: typeof FINDING[], lookups: Lookup[] =
  ["src/banner.js", "src/denied.js", "src/blocked.js"].map(path => ({ path, start: 1, end: 40 }))) {
  const main: Request[] = []
  const reviews: Request[] = []
  const release = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  async function reply(input: Request) {
    if (!input.tools?.length && JSON.stringify(input.messages).includes("Numbered source:")) {
      reviews.push(input)
      await release.promise
      if (reviews.length === 1) return { content: JSON.stringify({ lookups }) }
      if (!findings.length) done.resolve()
      return { content: JSON.stringify({ findings }) }
    }
    if (!input.tools?.length) return { content: "Title" }
    main.push(input)
    if (main.length === 1) return write(input, FILE)
    if (main.length === 3) return write(input, "src/fix.js")
    if (main.length === 4) done.resolve()
    return { content: "Done." }
  }
  return { main, reviews, reply, release: release.resolve, done: done.promise }
}

test("OpenCode loads each rule once, reviews after idle and queues one follow-up for Build", async t => {
  const mock = model([FINDING])
  const configure = (plugin: string) => ({ plugins: [{ package: plugin, options: { model: "fixture/review#low" } }] })
  const { api, path, request, home, idle, until } = await openCode(t, configure, mock.reply)
  assert.equal(mock.main.length, 2)
  const first = JSON.stringify(mock.main[0].messages)
  for (const heading of ["# Clean code", "# Simplified Technical English"]) assert.equal(first.split(heading).length, 2)
  mock.release()
  await until(mock.done)
  await idle()
  const messages = await api(`${path}/context`)
  const notes = messages.filter((message: { type: string, metadata?: { source: string } }) =>
    message.type === "synthetic" && message.metadata?.source === "clean-code-review")
  assert.equal(notes.length, 1)
  assert.equal(notes[0].metadata.requestID, request.id)
  assert.equal(mock.reviews.length, 2)
  assert.ok(mock.reviews.every(input => input.model === "review" && !input.tools?.length && input.reasoning_effort === "low"))
  assert.match(JSON.stringify(mock.reviews[1].messages), /show\(activeDelay\)/)
  for (const marker of ["restrictedExample", "policyExample"]) {
    assert.equal(JSON.stringify(mock.reviews).includes(marker), false, marker)
  }
  assert.deepEqual(await api(`${path}/permission`), [])
  assert.equal(mock.main.length, 4)
  assert.match(JSON.stringify(mock.main[2].messages), /time\.js:1/)
  assert.ok(readFileSync(join(home, WORKTREE, "src/fix.js"), "utf8").includes(QUOTE))
})

test("a permission plugin loaded later can withhold a search without waiting for the user", async t => {
  const mock = model([], [{ symbol: "activeDelay" }])
  const ask = fileURLToPath(new URL("ask", import.meta.url))
  const { api, path, until, ids } = await openCode(t, plugin => ({ plugins: [plugin, ask] }), mock.reply)
  assert.ok(ids.includes("ask-for-search"))
  mock.release()
  await until(mock.done)
  const reply = JSON.stringify(mock.reviews[1].messages)
  assert.match(reply, /unavailable/)
  assert.doesNotMatch(reply, /show\(activeDelay\)/)
  assert.deepEqual(await api(`${path}/permission`), [])
})

for (const variant of [undefined, "low"]) {
  test(`a clean review inherits Build (${variant ?? "server default"}) and leaves the session idle`, async t => {
    const mock = model([])
    const selection = variant ? { model: { providerID: "fixture", id: "build", variant } } : {}
    const { api, path, until, idle } = await openCode(t, plugin => ({ plugins: [plugin] }), mock.reply, selection)
    mock.release()
    await until(mock.done)
    await idle()
    assert.equal(mock.reviews.length, 2)
    for (const input of [...mock.main, ...mock.reviews]) {
      assert.equal(input.model, "build")
      assert.equal(input.reasoning_effort, variant, input.tools?.length ? "Build" : "review")
    }
    assert.equal(mock.main.length, 2)
    assert.deepEqual((await api(`${path}/context`)).filter((message: { type: string }) => message.type === "synthetic"), [])
  })
}
