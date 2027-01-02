// The installed OpenCode CLI must finish a Build turn before the reviewer answers.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import type { Lookup } from "../reviewer.ts"
import type { Resolution } from "../rpc.ts"
import { isolated, openCode, type Reply, type Request, WORKTREE } from "./server.ts"
import { hasTerminal, terminal } from "./terminal.ts"

const QUOTE = "const unused = 1;"
const CONTENT = [QUOTE, ...Array.from({ length: 9 }, (_, n) => `show(${n});`)].join("\n")
const FILE = "src/time.js"
const FINDING = { path: FILE, line: 1, quote: QUOTE, rule: "Dead code", reason: "Unused.", fix: "Remove it." }

// OpenCode 2.6.7 starts with the default dark theme in an empty test home.
const DARK_THEME = {
  muted: [128, 128, 128],
  amber: [245, 167, 66],
  white: [255, 255, 255],
  green: [158, 231, 122],
  red: [239, 108, 108],
}

function write(request: Request, file: string) {
  const path = `${WORKTREE}/${file}`
  const patchText = `*** Begin Patch\n*** Add File: ${path}\n+${CONTENT.replaceAll("\n", "\n+")}\n*** End Patch`
  const patch = request.tools?.some(tool => tool.function.name === "patch")
  const args = patch ? { patchText } : { path, content: CONTENT }
  const tool = { name: patch ? "patch" : "write", arguments: JSON.stringify(args) }
  return { tool_calls: [{ type: "function", id: file === FILE ? "first" : "fix", function: tool }] }
}

function shell(command: string, options = {}) {
  const args = { command, workdir: WORKTREE, ...options }
  const tool = { name: "shell", arguments: JSON.stringify(args) }
  return { tool_calls: [{ type: "function", id: "shell", function: tool }] }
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
  return isolated(t, configure, reply, async (home, env) => {
    const host = terminal(t, home, env)
    // OpenCode can submit --prompt before the local provider and reviewer finish loading.
    await host.screen(/Build · build Test[\s\S]*review: on/)
    host.press("Add the time helper.")
    host.press("Enter")
    return host
  })
}

function holdTurn(t: TestContext) {
  const turn = Promise.withResolvers<void>()
  t.after(() => turn.resolve())
  return turn
}

test("OpenCode loads each rule once, reviews after idle and queues one follow-up for Build", async t => {
  const mock = model([FINDING])
  const { api, path, request, home, idle, until, status } = await openCode(t, withReviewer, mock.reply)
  assert.deepEqual((await api("provider")).map((provider: { id: string }) => provider.id), ["fixture"])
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

function correction(t: TestContext, status: Resolution = "resolved") {
  let steps = 0
  const reviews: Request[] = []
  const fixed = holdTurn(t)
  const verify = holdTurn(t)
  const reply: Reply = async input => {
    if (input.model === "review") {
      reviews.push(input)
      if (reviews.length > 1) await verify.promise
      const answer = reviews.length === 1 ? { findings: [FINDING] } : { results: [{ id: 1, status }] }
      return { content: JSON.stringify(answer) }
    }
    if (!input.tools?.length) return { content: "Title" }
    if (++steps === 1) return write(input, FILE)
    if (steps === 3) {
      assert.match(JSON.stringify(input.messages), /time\.js:1/)
      const path = `${WORKTREE}/${FILE}`
      const patchText = `*** Begin Patch\n*** Update File: ${path}\n@@\n-${QUOTE}\n show(0);\n*** End Patch`
      const patch = input.tools.some(tool => tool.function.name === "patch")
      const args = patch ? { patchText } : { path, content: CONTENT.slice(QUOTE.length + 1) }
      const tool = { name: patch ? "patch" : "write", arguments: JSON.stringify(args) }
      return { tool_calls: [{ type: "function", id: "remove", function: tool }] }
    }
    if (steps === 4) fixed.resolve()
    return { content: "Done." }
  }
  return { reply, reviews, fixed: fixed.promise, verify: verify.resolve, steps: () => steps }
}

test("the agent removes the flagged line and a silent recheck replaces the finding", async t => {
  const mock = correction(t)
  mock.verify()
  const { api, path, home, until, idle, settledReview } = await openCode(t, withHistory, mock.reply)
  await until(mock.fixed)
  await idle()
  assert.doesNotMatch(readFileSync(join(home, WORKTREE, FILE), "utf8"), /unused/)
  const result = await settledReview()
  assert.equal(result.state, "resolved")
  assert.equal(mock.reviews.length, 2)
  assert.equal(mock.steps(), 4)
  const messages = await api(`${path}/context`)
  assert.equal(messages.filter((message: { type: string }) => message.type === "synthetic").length, 1)
})

test("the open dialog distinguishes the current recheck from the original delivery", { skip: !hasTerminal }, async t => {
  const mock = correction(t)
  const { host, until } = await reviewTerminal(t, mock.reply, withHistory)
  const running = await until(host.screen(/review: recheck \d+s/))
  host.click(running, "review: recheck")
  const activity = await until(host.screen(/Rechecking findings/))
  assert.match(activity, /This call: .* · 4m limit · No further backup/)
  assert.doesNotMatch(activity, /lookups|Model route|What gets checked/)
  mock.verify()
  const result = await until(host.screen(/1 resolved/))
  assert.match(result, /Resolved · src\/time\.js:1 · Dead code/)
  assert.doesNotMatch(result, /Suggested fix|Sent to the agent for verification|Model route|What gets checked/)
  host.press("Right")
  const history = await until(host.screen(/recheck · 1 resolved[\s\S]*1 finding queued/))
  assert.match(history, /1 model review · 1 recheck/)
  assert.equal(mock.reviews.length, 2)
})

for (const [status, label, colour] of [
  ["resolved", "review: resolved", DARK_THEME.green],
  ["open", "review: 1 open", DARK_THEME.amber],
  ["unverified", "review: ⚠ unverified", DARK_THEME.red],
] as const) {
  test(`the footer follows the ${status} verdict, not the removal of the quoted line`, { skip: !hasTerminal }, async t => {
    const mock = correction(t, status)
    const { host, until } = await reviewTerminal(t, mock.reply)
    await until(host.screen(/review: recheck \d+s/))
    assert.deepEqual(host.foreground("review: recheck"), DARK_THEME.white)
    mock.verify()
    await until(host.screen(new RegExp(label)))
    assert.deepEqual(host.foreground(label), colour)
  })
}

test("Plan can read the review status without starting a review for a discussion", async t => {
  let reviews = 0
  const { api, path, status } = await openCode(t, withHistory, async input => {
    if (input.model === "review") reviews++
    return { content: "Proposed plan." }
  }, { agent: "plan" })
  assert.equal((await api(path)).agent, "plan")
  assert.equal((await status()).state, "idle")
  assert.equal(reviews, 0)
})

test("a one-line shell edit runs only the local check", async t => {
  let steps = 0
  let reviews = 0
  const { home, settledReview } = await openCode(t, withHistory, async input => {
    if (input.model === "review") reviews++
    if (input.tools?.length && ++steps === 1) return shell(`echo 'one()' > ${FILE}`)
    return { content: "Done." }
  })
  assert.equal(readFileSync(join(home, WORKTREE, FILE), "utf8"), "one()\n")
  const result = await settledReview()
  assert.equal(result.state, "local")
  assert.equal(result.history[0].modelCalls, 0)
  assert.equal(reviews, 0)
  assert.equal(steps, 2)
})

test("a background shell commits the final addition before the single model review", async t => {
  const reviews: Request[] = []
  let steps = 0
  const { home, status, settledReview } = await openCode(t, withHistory, async input => {
    if (input.model === "review") {
      reviews.push(input)
      return { content: '{"findings":[]}' }
    }
    if (!input.tools?.length) return { content: "Title" }
    steps++
    if (steps === 1) return write(input, FILE)
    if (steps === 2) return shell(`
      until test -e release; do sleep 0.05; done
      printf '\\nlast()\\n' >> ${FILE}
      git add ${FILE}
      git -c user.name=Test -c user.email=test@example.org commit -qm 'test: add helper'
    `, { background: true, timeout: 15_000 })
    return { content: "Done." }
  })
  const cwd = join(home, WORKTREE)
  assert.equal((await status()).state, "pending")
  assert.equal(reviews.length, 0)
  writeFileSync(join(cwd, "release"), "")
  const result = await settledReview()
  assert.match(execFileSync("git", ["show", `HEAD:${FILE}`], { cwd, encoding: "utf8" }), /last\(\)/)
  assert.equal(result.state, "clean")
  assert.equal(reviews.length, 1)
  assert.match(JSON.stringify(reviews[0].messages), /last\(\)/)
  assert.equal(steps, 4)
})

test("a shell left by a child cannot strand the parent review", async t => {
  let childSteps = 0
  let parentSteps = 0
  const reviews: Request[] = []
  const childIdle = Promise.withResolvers<void>()
  const { home, status, settledReview, idle, until } = await openCode(t, withHistory, async input => {
    if (input.model === "review") {
      reviews.push(input)
      return { content: '{"findings":[]}' }
    }
    if (!input.tools?.length) return { content: "Title" }
    const messages = JSON.stringify(input.messages)
    if (messages.includes("You are a subagent spawned by another session.")) {
      if (++childSteps === 1) {
        return shell("until test -e release; do sleep 0.05; done", { background: true, timeout: 15_000 })
      }
      return { content: "Child ready." }
    }
    parentSteps++
    if (parentSteps === 1) return write(input, FILE)
    if (parentSteps === 2) {
      const args = { agent: "general", description: "Start a shell", prompt: "Run the fixture." }
      const tool = { name: "subagent", arguments: JSON.stringify(args) }
      return { tool_calls: [{ type: "function", id: "child", function: tool }] }
    }
    if (messages.includes("Child ready.")) childIdle.resolve()
    return { content: "Done." }
  })
  await until(childIdle.promise)
  await idle()
  assert.equal((await status()).state, "pending")
  assert.equal(reviews.length, 0)
  writeFileSync(join(home, WORKTREE, "release"), "")
  assert.equal((await settledReview()).state, "clean")
  assert.equal(reviews.length, 1)
  assert.ok(childSteps >= 3)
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
  const { idle, until, reload, status } = await openCode(t, withHistory, mock.reply)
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
  await until(host.screen(/\[Activity\]/))
  host.press("Right")
  await until(host.screen(/No reviews recorded yet/))
  mock.release()
  const done = await until(host.screen(/Review history \(UTC\)[\s\S]*clean[\s\S]*0 findings[\s\S]*fixture\/review#low[\s\S]*2 model calls/))
  assert.match(done, /\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d/)
  assert.match(done, /1 model review · 0 local · 0 skipped · 0 cancelled · 0 incomplete/)
  assert.equal(mock.reviews.length, 2)
  assert.equal(mock.main.length, 2)
})

test("the idle dialog explains the threshold and the last local check after a discussion", { skip: !hasTerminal }, async t => {
  let steps = 0
  let reviews = 0
  const { host, until } = await reviewTerminal(t, async input => {
    if (input.model === "review") reviews++
    if (input.tools?.length && ++steps === 1) return shell(`echo 'one()' > ${FILE}`)
    return { content: "Done." }
  }, withHistory)
  const local = await until(host.screen(/review: local/))
  assert.deepEqual(host.foreground("review: local"), DARK_THEME.muted)
  host.click(local, "review: local")
  const checked = await until(host.screen(/Local check only/))
  assert.match(checked, /1 added line is below the 10-line threshold/)
  assert.match(checked, /No model used/)
  host.press("Escape")
  await until(host.screen(/^(?![\s\S]*Clean-code review)[\s\S]*review: local/))
  host.press("Explain the change.")
  host.press("Enter")
  const ready = await until(host.screen(/review: on/))
  assert.deepEqual(host.foreground("review: on"), DARK_THEME.muted)
  host.click(ready, "review: on")
  const idle = await until(host.screen(/Last result: Local check only/))
  assert.doesNotMatch(idle, /Files in review|Model route|What gets checked|Review history \(UTC\)/)
  host.press("Right")
  const history = await until(host.screen(/Review history \(UTC\)/))
  assert.match(history, /0 model reviews · 1 local · 0 skipped · 0 cancelled · 0 incomplete/)
  assert.match(history, /1 file · 1 added line/)
  assert.match(history, /No model used · 0 model calls/)
  host.press("Right")
  const settings = await until(host.screen(/What gets checked/))
  assert.match(settings, /Model review starts at 10 added lines/)
  assert.match(settings, /One silent recheck/)
  assert.doesNotMatch(settings, /Last result|Review history \(UTC\)/)
  assert.equal(reviews, 0)
})

test("the terminal separates the configured route from the model that answered", { skip: !hasTerminal }, async t => {
  const late = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  t.after(() => { late.resolve(); answer.resolve() })
  const requests: string[] = []
  const { host, until } = await reviewTerminal(t, async input => {
    if (!input.tools?.length && JSON.stringify(input.messages).includes("Numbered source:")) {
      requests.push(input.model)
      await (input.model === "review" ? late.promise : answer.promise)
      return { content: '{"findings":[]}' }
    }
    if (input.tools?.length && !JSON.stringify(input.messages).includes("Created file successfully")) {
      return write(input, FILE)
    }
    return { content: "Done." }
  }, plugin => ({
    plugins: [{ package: plugin, options: {
      model: "fixture/review#low", timeoutMs: 1_000, history: true,
      backups: [{ model: "fixture/build", timeoutMs: 300_000 }],
    } }],
  }))
  const running = await until(host.screen(/review: B1/))
  assert.deepEqual(host.foreground("review: B1"), DARK_THEME.white)
  host.click(running, "review:")
  const dialog = await until(host.screen(/Running: Backup 1/))
  assert.match(dialog, /This call: \d+(\.\d+)?(ms|s) · 5m limit across calls and lookups · No further backup/)
  assert.match(dialog, /Primary · fixture\/review#low · timed out/)
  assert.doesNotMatch(dialog, /Model route|What gets checked|Review history \(UTC\)/)
  assert.match(dialog, /\[Activity\]\s+History\s+Settings/)
  host.click(dialog, "Settings")
  const settings = await until(host.screen(/Model route/))
  assert.match(settings, /Primary: fixture\/review#low · 1s/)
  assert.match(settings, /Backup 1: fixture\/build · 5m/)
  assert.match(settings, /Model review starts at 10 added lines/)
  assert.doesNotMatch(settings, /Running: Backup|Attempts|Files in review|Review history \(UTC\)/)
  answer.resolve()
  host.press("Left")
  const history = await until(host.screen(/Review history \(UTC\)[\s\S]*Backup 1 · fixture\/build · 2 model calls/))
  assert.doesNotMatch(history, /Model route|What gets checked|Files in review/)
  host.press("Left")
  const done = await until(host.screen(/Used: Backup 1 · fixture\/build/))
  assert.match(done, /No findings in the reviewed lines/)
  assert.doesNotMatch(done, /This call:|Waiting for a reply|Model route|Review history \(UTC\)/)
  assert.deepEqual(requests, ["review", "build"])
})

test("a short terminal keeps the result above the scrolling activity and opens history separately", { skip: !hasTerminal }, async t => {
  const mock = model([])
  mock.release()
  const { host, until } = await reviewTerminal(t, mock.reply, withHistory)
  const complete = await until(host.screen(/review: ✓/))
  host.click(complete, "review:")
  await until(host.screen(/\[Activity\]/))
  host.resize(72, 19)
  const top = await until(host.screen(/↑↓ Scroll/))
  assert.match(top, /Model review complete/)
  assert.match(top, /Used: Primary · fixture\/review#low/)
  assert.doesNotMatch(top, /Review history \(UTC\)/)
  host.press("End")
  const bottom = await until(host.screen(/Files in review/))
  assert.match(bottom, /Model review complete/)
  host.press("Right")
  const history = await until(host.screen(/Review history \(UTC\)/))
  assert.match(history, /2 model calls · 3 lookups/)
  assert.doesNotMatch(history, /Files in review|Model route/)
  host.press("Left")
  await until(host.screen(/No findings in the reviewed lines/))
  host.press("End")
  await until(host.screen(/Files in review/))
  host.press("Home")
  await until(host.screen(/No findings in the reviewed lines/))
  host.press("Escape")
  await until(host.screen(/^(?![\s\S]*Clean-code review)[\s\S]*review: ✓/))
  assert.equal(mock.reviews.length, 2)
})

test("the arrow keys wrap between tabs and scroll only the selected view", { skip: !hasTerminal }, async t => {
  const mock = model([])
  mock.release()
  const { host, until } = await reviewTerminal(t, mock.reply)
  host.click(await until(host.screen(/review: ✓/)), "review:")
  await until(host.screen(/\[Activity\]/))
  host.resize(72, 17)
  await until(host.screen(/↑↓ Scroll/))
  host.press("Left")
  await until(host.screen(/\[Settings\][\s\S]*Model route/))
  host.press("Right")
  await until(host.screen(/\[Activity\][\s\S]*No findings in the reviewed lines/))
  host.press("Down")
  await until(host.screen(/^(?![\s\S]*No findings in the reviewed lines)[\s\S]*Model review complete/))
  host.press("Up")
  const top = await until(host.screen(/\[Activity\][\s\S]*No findings in the reviewed lines/))
  host.click(top, "Close · esc")
  await until(host.screen(/^(?![\s\S]*Close · esc)[\s\S]*review: ✓/))
})

test("the live clock does not reset the scroll position", { skip: !hasTerminal }, async t => {
  const mock = model([])
  t.after(() => mock.release())
  const { host, until } = await reviewTerminal(t, mock.reply)
  host.click(await until(host.screen(/review: \d+s/)), "review:")
  await until(host.screen(/\[Activity\][\s\S]*Waiting for a reply/))
  host.resize(72, 17)
  await until(host.screen(/↑↓ Scroll/))
  host.press("End")
  await until(host.screen(/Files in review/))
  const later = await until(host.screen(/Elapsed: [2-9]\.\ds/))
  assert.match(later, /Waiting for a reply[\s\S]*Files in review/)
  assert.doesNotMatch(later, /Reviewing the added lines/)
})

test("a long agent name leaves the close button and tabs visible on a narrow terminal", { skip: !hasTerminal }, async t => {
  const agent = "example-project-documentation-and-integration-writer"
  const { host, until } = await isolated(t, plugin => ({
    ...withReviewer(plugin), default_agent: agent, agents: { [agent]: { mode: "primary" } },
  }), async () => ({ content: "Ready." }), async (home, env) => terminal(t, home, env))
  await until(host.screen(/review: on/))
  host.press("Explain the project.")
  host.press("Enter")
  const idle = await until(host.screen(/Ready\.[\s\S]*review: on/))
  host.click(idle, "review: on")
  await until(host.screen(/Clean-code review · example/))
  host.resize(60, 17)
  host.press("Left")
  const narrow = await until(host.screen(/\[Settings\][\s\S]*Model route/))
  assert.match(narrow, /Clean-code review.*Close · esc/)
  assert.match(narrow, /Activity\s+History\s+\[Settings\]/)
})

test("the open dialog follows pending edits through review to a clean result", { skip: !hasTerminal }, async t => {
  const mock = model([])
  const turn = holdTurn(t)
  t.after(() => mock.release())
  const { host, until } = await reviewTerminal(t, async input => {
    if (input.tools?.length && mock.main.length === 1) await turn.promise
    return mock.reply(input)
  })
  const pending = await until(host.screen(/review: pending/))
  host.click(pending, "review: pending")
  const waiting = await until(host.screen(/Waiting for the agent/))
  assert.match(waiting, /No model call yet/)
  assert.doesNotMatch(waiting, /Review history|No reviews recorded|Model route|What gets checked/)
  assert.doesNotMatch(waiting, /Files in review|Sent to the agent for verification/)
  assert.equal(mock.reviews.length, 0)
  turn.resolve()
  await until(host.screen(/Reviewing the added lines/))
  mock.release()
  await until(host.screen(/No findings in the reviewed lines/))
  host.press("Escape")
  await until(host.screen(/^(?![\s\S]*Clean-code review)[\s\S]*review: ✓/))
  assert.equal(mock.reviews.length, 2)
})

test("the footer turns from amber to green and back to amber on the next edit", { skip: !hasTerminal }, async t => {
  const mock = model([])
  mock.release()
  const firstTurn = holdTurn(t)
  const secondTurn = holdTurn(t)
  const { host, until } = await reviewTerminal(t, async input => {
    if (input.tools?.length && mock.main.length === 1) await firstTurn.promise
    if (input.tools?.length && mock.main.length === 3) await secondTurn.promise
    return mock.reply(input)
  })
  await until(host.screen(/review: pending/))
  assert.deepEqual(host.foreground("review: pending"), DARK_THEME.amber)
  firstTurn.resolve()
  await until(host.screen(/review: ✓/))
  assert.deepEqual(host.foreground("review: ✓"), DARK_THEME.green)
  host.press("Add another helper.")
  host.press("Enter")
  await until(host.screen(/review: pending/))
  assert.deepEqual(host.foreground("review: pending"), DARK_THEME.amber)
  assert.equal(mock.reviews.length, 2)
})

test("an unusable verdict has a red warning, not the colour of pending work", { skip: !hasTerminal }, async t => {
  const mock = model([])
  const { host, until } = await reviewTerminal(t, async input =>
    input.model === "review" ? { content: "not a verdict" } : mock.reply(input))
  await until(host.screen(/review: ⚠/))
  assert.deepEqual(host.foreground("review: ⚠"), DARK_THEME.red)
})

test("a custom primary agent shows its running review and delivery in the terminal", { skip: !hasTerminal }, async t => {
  const mock = model([FINDING])
  t.after(() => mock.release())
  const { host, until } = await isolated(t, plugin => ({
    ...withReviewer(plugin), agents: { plan: { disabled: true }, writer: { mode: "primary" } },
  }), mock.reply, async (home, env) => terminal(t, home, env))
  await until(host.screen(/Build · build[\s\S]*review: on/))
  host.press("BTab")
  await until(host.screen(/writer · build/i))
  host.press("Add the time helper.")
  host.press("Enter")
  const running = await until(host.screen(/review: [1-9]\d*s/))
  assert.match(running, /writer/i)
  assert.deepEqual(host.foreground("review:"), DARK_THEME.white)
  host.click(running, "review:")
  const details = await until(host.screen(/Reviewing the added lines/))
  assert.match(details, /Clean-code review · writer/i)
  assert.doesNotMatch(details, /History is off|Model route|What gets checked/)
  assert.match(details, /fixture\/review#low/)
  assert.match(details, /Waiting for a reply/)
  assert.match(details, /1 file · 10 added lines · 1 model call · 0 of 3 lookups/)
  assert.match(details, /\+10\s+src\/time\.js/)
  mock.release()
  await until(mock.done)
  const finished = await until(host.screen(/Suggested fix: Remove it./))
  assert.match(finished, /Sent to the agent for verification/)
  assert.match(finished, /1 file · 10 added lines · 2 model calls · 3 of 3 lookups/)
  assert.match(finished, /1 finding queued/)
  assert.match(finished, /src\/time\.js:1/)
  assert.match(finished, /Dead code/)
  host.press("Right")
  await until(host.screen(/History is off/))
  host.press("Escape")
  const posted = await until(host.screen(/^(?![\s\S]*Close · esc)[\s\S]*review: 1 sent/))
  assert.deepEqual(host.foreground("review: 1 sent"), DARK_THEME.green)
  host.click(posted, "review:")
  await until(host.screen(/\[Activity\][\s\S]*1 finding queued[\s\S]*Suggested fix: Remove it\./))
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
