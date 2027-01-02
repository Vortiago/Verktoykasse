// Only the agent's response to a delivered review can start a silent check of the original findings.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { code, finding, host, path, quote } from "./host.ts"

type Host = Awaited<ReturnType<typeof host>>
const resolved = { results: [{ id: 1, status: "resolved" }] }

async function finish(app: Host) {
  await app.idle()
  await app.emit()
}

async function deliverNote(app: Host) {
  const inboxID = app.notes[0].id
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.run("experimental.step", { first: true })
  await app.emit("session.inbox.delivered", { inboxID })
}

async function deliverFinding(app: Host, content = code) {
  await app.prompt()
  await app.write(content)
  await finish(app)
  await deliverNote(app)
}

test("a delivered note owns one silent recheck of a one-line correction", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write(code.replace(`${quote}\n`, ""))
  assert.equal((await app.status()).state, "pending")
  app.reply(async () => resolved)
  await app.idle()
  await Promise.all([app.emit(), app.emit()])
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 0 })
  assert.equal(result.findings[0].resolution, "resolved")
  assert.deepEqual(result.history?.map(row => [row.state, row.findingCount, row.modelCalls]), [
    ["resolved", 0, 1], ["findings", 1, 1],
  ])
  assert.deepEqual(result.history?.[0].recheck, result.recheck)
  assert.doesNotMatch(JSON.stringify(result.history), /time\.js|unused|Dead code/)
  assert.doesNotMatch(JSON.stringify(result), /const unused/)
})

test("a correction can finish before the original delivery returns without reversing history", async t => {
  const app = await host(t, { history: true })
  const queued = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  app.ctx.session.synthetic = async note => {
    app.notes.push(note)
    queued.resolve()
    await release.promise
  }
  await app.prompt()
  await app.write()
  const delivery = finish(app)
  await queued.promise
  await deliverNote(app)
  await app.write("show(1)")
  app.reply(async () => resolved)
  await finish(app)
  release.resolve()
  await delivery
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.history?.map(row => row.state), ["resolved", "findings"])
  assert.equal(app.notes.length, 1)
})

test("a new request during a pending recheck cannot restore the previous finding", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("show(1)")
  await app.prompt("msg_new")
  const result = await app.status()
  assert.equal(result.state, "idle")
  assert.deepEqual(result.findings, [])
  assert.equal(result.history?.length, 1)
})

test("a later sidecar notice cannot turn its own edits into a response to the review", async t => {
  const app = await host(t)
  await deliverFinding(app)
  const inboxID = "msg_notice"
  await app.prompt(inboxID, "tasklist-sidecar")
  await app.emit("session.inbox.enqueued", { inboxID })
  await app.emit("session.inbox.delivered", { inboxID })
  await app.run("experimental.step", { first: true })
  await app.write("differentTask()")
  await finish(app)
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "findings")
  assert.equal(app.notes.length, 1)
})

test("a recheck cannot treat filtered source as an unchanged file or a successful fix", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write("const password = 'example';")
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 1)
  assert.deepEqual(result.findings, [])
})

test("a lost correction baseline leaves the original finding unverified", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const get = app.ctx.session.get
  app.ctx.session.get = async () => { throw new Error("session unavailable") }
  await app.write("newCode()")
  app.ctx.session.get = get
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "baseline")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(result.history?.[0].recheck?.unverified, 1)
  assert.equal(app.calls.length, 1)
})

test("an oversized correction cannot exceed the review evidence limit or produce a verdict", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write(`show("${"x".repeat(100_000)}")`)
  app.reply(async () => resolved)
  await finish(app)
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "unverified")
})

test("a shell correction checks only the flagged file and never queues a still-open finding again", async t => {
  const app = await host(t)
  await deliverFinding(app)
  const shell = { tool: "shell", input: { command: "format" }, agent: "build", messageID: "msg_fix", id: "format" }
  await app.run("execute.before", shell)
  writeFileSync(join(app.directory, path), `${code}\nshow(10);`)
  writeFileSync(join(app.directory, "other.js"), "unrelatedExample();")
  await app.run("execute.after", { ...shell, status: "completed" })
  app.reply(async () => ({ results: [{ id: 1, status: "open" }] }))
  await app.idle([{ kind: "shell", sessionID: app.session.id }])
  await app.emit()
  assert.equal(app.calls.length, 1)
  await app.run("experimental.step")
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "open")
  assert.deepEqual(result.recheck, { resolved: 0, open: 1, unverified: 0 })
  assert.equal(result.findings[0].resolution, "open")
  assert.deepEqual(result.files, [path])
  assert.match(app.calls[1].prompt, /Dead code/)
  assert.match(app.calls[1].prompt, /show\(10\)/)
  assert.doesNotMatch(app.calls[1].prompt, /other\.js|unrelatedExample|Original request/)
  await app.write("changedAgain()")
  await finish(app)
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("unchanged and unrelated files keep the sent result without starting a recheck", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  const sent = await app.status()
  await app.write(code, "other.js")
  assert.deepEqual(await app.status(), sent)
  await app.write(code)
  await finish(app)
  assert.deepEqual(await app.status(), sent)
  assert.equal(app.calls.length, 1)
})

test("a permission denial after editing leaves a correction unverified and discloses no evidence", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write("changed()")
  app.ctx.permission.assert = async () => { throw new Error("read denied") }
  await finish(app)
  assert.equal(app.calls.length, 1)
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.findings, [])
})

test("a correction still needs permission for the original path of a moved file", async t => {
  const app = await host(t)
  const draft = "draft.js"
  writeFileSync(join(app.directory, draft), "existing()\n")
  await app.prompt()
  const patchText = `*** Begin Patch\n*** Update File: ${draft}\n*** Move to: ${path}\n*** End Patch`
  await app.run("execute.before", { agent: "build", tool: "patch", input: { patchText } })
  writeFileSync(join(app.directory, path), code)
  rmSync(join(app.directory, draft))
  await finish(app)
  await deliverNote(app)
  app.ctx.agent.get = async () => ({ data: { permissions: [
    { action: "*", resource: "*", effect: "allow" }, { action: "read", resource: draft, effect: "deny" },
  ] } })
  await app.write("changed()")
  await finish(app)
  assert.equal(app.calls.length, 1)
  const result = await app.status()
  assert.equal(result.recheck?.unverified, 1)
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.findings, [])
})

test("a new primary agent cannot see the earlier agent's findings while a correction is armed", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  app.session.agent = "plan"
  app.ctx.permission.assert = async () => { throw new Error("read denied") }
  await app.emit("session.agent.selected", { agent: "plan" })
  const status = await app.status()
  assert.deepEqual(status.findings, [])
  assert.deepEqual(status.files, [])
  assert.equal(status.history?.[0].findingCount, 1)
  await app.write("changed()")
  await finish(app)
  assert.equal(app.calls.length, 1)
  assert.equal((await app.status()).state, "unverified")
})

test("a changed file during a recheck invalidates even a resolved answer", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    writeFileSync(join(app.directory, path), code)
    return resolved
  })
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "cancelled")
  assert.equal(result.cancelReason, "evidence")
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.notes.length, 1)
})

test("a read refusal during verification discards the verdict and the file names", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    app.ctx.permission.assert = async () => { throw new Error("read denied") }
    return resolved
  })
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "cancelled")
  assert.equal(result.cancelReason, "evidence")
  assert.equal(result.recheck?.unverified, 1)
  assert.doesNotMatch(JSON.stringify(result), /time\.js|unused/)
  assert.equal(result.history?.[0].fileCount, 1)
})

test("a missing permission policy during verification cannot leave file names visible", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    app.ctx.agent.get = async () => { throw new Error("agent unavailable") }
    return resolved
  })
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "failed")
  assert.equal(result.recheck?.unverified, 1)
  assert.doesNotMatch(JSON.stringify(result), /time\.js|unused/)
  assert.equal(result.history?.[0].fileCount, 1)
})

test("a new user request cancels a running recheck and owns the next result", async t => {
  const app = await host(t, { history: true })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => {
    await app.prompt("msg_next")
    return resolved
  })
  await finish(app)
  await app.write("nextRequest()")
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "local")
  assert.deepEqual(result.history?.map(row => row.state), ["local", "cancelled", "findings"])
  assert.equal(result.history?.[1].recheck?.unverified, 1)
  assert.equal(app.notes.length, 1)
})

test("an invalid recheck keeps the original issue unverified without trying the backup", async t => {
  const app = await host(t, { backups: [{ model: "other/light" }] })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => ({ findings: [] }))
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "invalid")
  assert.deepEqual(result.findings.map(item => [item.line, item.resolution]), [[1, "unverified"]])
  assert.equal(result.recheck?.unverified, 1)
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("a missing quote is not proof that a renamed local is now used", async t => {
  const app = await host(t)
  await deliverFinding(app)
  await app.write(code.replace("unused", "renamed"))
  app.reply(async () => ({ results: [{ id: 1, status: "open" }] }))
  await finish(app)
  const prompt = app.calls[1].prompt
  assert.match(prompt, /missing quote.*not prove a fix/)
  assert.match(prompt, /const renamed = 1;/)
  assert.equal((await app.status()).state, "open")
  assert.equal(app.notes.length, 1)
})

test("a single recheck maps each result to its original finding, not the reply order", async t => {
  const app = await host(t, { history: true })
  const other = { ...finding, line: 2, quote: "show(0);", rule: "Names" }
  app.reply(async () => ({ findings: [finding, other] }))
  await deliverFinding(app)
  await app.write(code.replace(`${quote}\n`, ""))
  app.reply(async () => ({ results: [{ id: 2, status: "open" }, { id: 1, status: "resolved" }] }))
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "open")
  assert.deepEqual(result.findings.map(item => [item.line, item.resolution]), [[1, "resolved"], [2, "open"]])
  assert.deepEqual(result.recheck, { resolved: 1, open: 1, unverified: 0 })
  assert.deepEqual(result.history?.map(row => row.findingCount), [0, 2])
  assert.equal(app.calls.length, 2)
  assert.equal(app.notes.length, 1)
})

test("a correction to one of two flagged files leaves the other unverified and out of the prompt", async t => {
  const app = await host(t, { history: true })
  const other = { ...finding, path: "other.js", quote: "const untouched = 1;", reason: "No use for untouched." }
  app.reply(async () => ({ findings: [finding, other] }))
  await app.prompt()
  await app.write()
  await app.write(other.quote, other.path)
  await finish(app)
  await deliverNote(app)
  await app.write("show(1)")
  app.reply(async () => resolved)
  await finish(app)
  assert.equal(app.calls.length, 2)
  assert.doesNotMatch(app.calls[1].prompt, /other\.js|untouched/)
  const result = await app.status()
  assert.equal(result.state, "unverified")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 1 })
  assert.deepEqual(result.history?.map(row => row.findingCount), [0, 2])
  assert.equal(app.notes.length, 1)
})

test("a duplicate verdict cannot resolve a missing finding", async t => {
  const app = await host(t)
  app.reply(async () => ({ findings: [finding, { ...finding, line: 2, quote: "show(0);" }] }))
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => ({ results: [resolved.results[0], resolved.results[0]] }))
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "invalid")
  assert.equal(result.recheck?.unverified, 2)
  assert.equal(app.notes.length, 1)
})

test("resolving a measured comment cannot turn a failed original review green", async t => {
  const app = await host(t, { history: true })
  app.reply(async () => { throw new Error("model unavailable") })
  await deliverFinding(app, `${code}\n${"// Too long.\n".repeat(5)}`)
  await app.write(code)
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "partial")
  assert.deepEqual(result.recheck, { resolved: 1, open: 0, unverified: 0 })
  assert.deepEqual(result.history?.map(row => [row.state, row.modelCalls]), [["partial", 0], ["failed", 1]])
  assert.equal(app.calls.length, 1)
  assert.equal(app.notes.length, 1)
})

test("only a recheck timeout retries the same prompt on the configured backup", async t => {
  const app = await host(t, {
    history: true, model: "provider/model#low", timeoutMs: 200, backups: [{ model: "other/light#low" }],
  })
  await deliverFinding(app)
  await app.write("changed()")
  app.reply(async () => app.calls.length === 2 ? new Promise<never>(() => {}) : resolved)
  await finish(app)
  assert.deepEqual(app.calls.map(input => input.model.id), ["model", "model", "light"])
  assert.equal(app.calls[1].prompt, app.calls[2].prompt)
  assert.equal(app.notes.length, 1)
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.attempts?.map(item => item.outcome), ["timeout", "answered"])
  assert.equal(result.history?.[0].tier, 1)
})

for (const [lines, state] of [[4, "resolved"], [5, "open"]] as const) {
  test(`a local comment recheck stays local with ${lines} lines left`, async t => {
    const app = await host(t, { history: true })
    const comment = "// Explanation.\n"
    await deliverFinding(app, comment.repeat(6))
    assert.equal((await app.status()).state, "local")
    await app.write(comment.repeat(lines))
    await finish(app)
    assert.equal(app.calls.length, 0)
    assert.equal(app.notes.length, 1)
    const result = await app.status()
    assert.equal(result.state, state)
    assert.equal(result.findings[0].resolution, state)
    assert.equal(result.history?.[0].modelCalls, 0)
  })
}

test("the original location keeps its worktree when a correction touches only one tree", async t => {
  const app = await host(t)
  await app.prompt()
  for (const name of ["first", "second"]) {
    const cwd = join(app.directory, name)
    mkdirSync(cwd)
    execFileSync("git", ["init", "-q"], { cwd })
    await app.write(code, join(name, path))
  }
  app.reply(async () => ({ findings: [{ ...finding, path: "tree2/time.js" }] }))
  await finish(app)
  await deliverNote(app)
  const flagged = join("second", path)
  await app.write("show(1)", flagged)
  app.reply(async () => resolved)
  await finish(app)
  const result = await app.status()
  assert.equal(result.state, "resolved")
  assert.deepEqual(result.files, [flagged])
  assert.equal(result.findings[0].path, flagged)
  assert.doesNotMatch(app.calls[1].prompt, /first\/|second\//)
})
