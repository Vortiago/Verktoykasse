// The installed OpenCode CLI must finish a Build turn before the reviewer answers.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import type { Lookup } from "../reviewer.ts"
import { isolated, openCode, type Reply, type Request, WORKTREE } from "./server.ts"
import { hasTerminal, terminal } from "./terminal.ts"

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
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  async function reply(input: Request) {
    if (!input.tools?.length && JSON.stringify(input.messages).includes("Numbered source:")) {
      reviews.push(input)
      started.resolve()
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
  return { main, reviews, reply, started: started.promise, release: release.resolve, done: done.promise }
}

function withReviewer(plugin: string, options: { history?: boolean } = {}) {
  return { plugins: [{ package: plugin, options: { model: "fixture/review#low", ...options } }] }
}

function withHistory(plugin: string) {
  return withReviewer(plugin, { history: true })
}

function reviewTerminal(t: TestContext, reply: Reply, configure = withReviewer) {
  return isolated(t, configure, reply, async (home, env) => terminal(t, home, env))
}

test("OpenCode loads each rule once, reviews after idle and queues one follow-up for Build", async t => {
  const mock = model([FINDING])
  const { api, path, request, home, idle, until } = await openCode(t, withReviewer, mock.reply)
  assert.deepEqual((await api("provider")).map((provider: { id: string }) => provider.id), ["fixture"])
  const status = () => api(`rpc/clean-code-review/status?location[directory]=${encodeURIComponent(home)}`, {
    input: { sessionID: path.split("/")[1] },
  })
  assert.equal(mock.main.length, 2)
  const first = JSON.stringify(mock.main[0].messages)
  for (const heading of ["# Clean code", "# Simplified Technical English"]) assert.equal(first.split(heading).length, 2)
  await until(mock.started)
  const running = await status()
  assert.equal(running.state, "running")
  assert.equal(running.model, "fixture/review#low")
  assert.deepEqual(running.files, [FILE])
  mock.release()
  await until(mock.done)
  await idle()
  const messages = await api(`${path}/context`)
  const notes = messages.filter((message: { type: string, metadata?: { source: string } }) =>
    message.type === "synthetic" && message.metadata?.source === "clean-code-review")
  assert.equal(notes.length, 1)
  const result = await status()
  assert.equal(result.state, "findings")
  assert.equal(result.findings[0].rule, FINDING.rule)
  assert.equal(result.findings[0].path, FILE)
  assert.doesNotMatch(JSON.stringify(result), /const unused|restrictedExample|policyExample/)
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

test("OpenCode keeps review counts across a location reload without restoring files or notes", async t => {
  const mock = model([FINDING])
  const { api, path, home, idle, until, reload } = await openCode(t, withHistory, mock.reply)
  const status = () => api(`rpc/clean-code-review/status?location[directory]=${encodeURIComponent(home)}`, {
    input: { sessionID: path.split("/")[1], includeHistory: true },
  })
  mock.release()
  await until(mock.done)
  await idle()
  const result = await status()
  assert.equal(result.state, "findings")
  assert.equal(result.history?.length, 1)
  assert.equal(result.history[0].modelCalls, 2)
  assert.equal(result.history[0].findingCount, 1)
  await reload()
  const reloaded = await status()
  assert.equal(reloaded.state, "idle")
  assert.deepEqual(reloaded.history, result.history)
  assert.doesNotMatch(JSON.stringify(reloaded), /time\.js|unused|Dead code|fix\.js/)
  assert.equal(mock.reviews.length, 2)
})

test("the open review dialog shows a silent result in the session history", { skip: !hasTerminal }, async t => {
  const mock = model([])
  t.after(() => mock.release())
  const { host, until } = await reviewTerminal(t, mock.reply, withHistory)
  await until(mock.started)
  const running = await until(host.screen(/review: [1-9]\d*s/))
  host.click(running, "review:")
  await until(host.screen(/No reviews recorded yet/))
  mock.release()
  const done = await until(host.screen(/Review history \(UTC\)[\s\S]*clean[\s\S]*0 findings[\s\S]*fixture\/review#low[\s\S]*2 model calls/))
  assert.match(done, /\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d/)
  assert.equal(mock.reviews.length, 2)
  assert.equal(mock.main.length, 2)
})

test("the terminal shows pending edits until Build finishes and updates the open dialog", { skip: !hasTerminal }, async t => {
  const mock = model([])
  const finish = Promise.withResolvers<void>()
  t.after(() => finish.resolve())
  t.after(() => mock.release())
  const reply = async (input: Request) => {
    if (input.tools?.length && mock.main.length === 1) await finish.promise
    return mock.reply(input)
  }
  const { host, until } = await reviewTerminal(t, reply)
  const pending = await until(host.screen(/review: pending/))
  host.click(pending, "review: pending")
  const waiting = await until(host.screen(/Waiting for Build/))
  assert.match(waiting, /fixture\/review#low/)
  assert.doesNotMatch(waiting, /Review history|No reviews recorded/)
  assert.doesNotMatch(waiting, /Files in review|Sent to Build for verification/)
  assert.equal(mock.reviews.length, 0)
  finish.resolve()
  await until(host.screen(/Reviewing the added lines/))
  mock.release()
  await until(host.screen(/No findings in the reviewed lines/))
  host.press("Escape")
  await until(host.screen(/review: ✓/))
  assert.equal(mock.reviews.length, 2)
})

test("the terminal opens a running review and updates the dialog on delivery", { skip: !hasTerminal }, async t => {
  const mock = model([FINDING])
  const { host, until } = await reviewTerminal(t, mock.reply)
  const running = await until(host.screen(/review: [1-9]\d*s/))
  host.click(running, "review:")
  const details = await until(host.screen(/Reviewing the added lines/))
  assert.match(details, /fixture\/review#low/)
  assert.match(details, /src\/time\.js/)
  mock.release()
  await until(mock.done)
  const finished = await until(host.screen(/Suggested fix: Remove it./))
  assert.match(finished, /src\/time\.js:1/)
  assert.match(finished, /Dead code/)
  host.press("Escape")
  await until(host.screen(/review: 1 finding/))
  assert.equal(mock.reviews.length, 2)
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
