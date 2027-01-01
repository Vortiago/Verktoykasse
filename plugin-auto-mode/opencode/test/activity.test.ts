import assert from "node:assert/strict"
import { test } from "node:test"
import { reviewActivity } from "../activity.ts"
import type { Evidence } from "../evidence.ts"
import { review } from "../reviewer.ts"
import type { ReviewStatus } from "../rpc.ts"

const evidence: Evidence = {
  directory: "/project", remotes: [], userMessages: [], instructions: [], recentToolCalls: [],
  action: { action: "shell", resources: ["node example.js"] },
}
const settings = { quickModel: "test/main#low", fullModel: "test/main#medium", timeoutMs: 1_000 }
const allow = JSON.stringify({ outcome: "allow", risk: "low", authorization: "high", reason: "Routine." })

test("in-flight reviews remain visible when another call finishes first", async () => {
  const activity = reviewActivity()
  const first = activity.start("s", "shell", Date.now() - 100)
  const second = activity.start("s", "edit", Date.now())
  const result = await review(evidence, { ...settings, trace: second.trace }, async () => ({ text: "no" }))
  second.finish(result, "allow", 23)
  const snapshot = activity.list("s")
  assert.deepEqual(snapshot.map(({ action, effect }) => [action, effect]), [["shell", undefined], ["edit", "allow"]])
  assert.ok(snapshot[0].ms >= 100)
  assert.equal(snapshot[1].ms, 23)
  const passes: string[] = []
  const final = await review(evidence, { ...settings, trace: first.trace }, async () => {
    passes.push(activity.list("s")[0].passes)
    return { text: passes.length === 1 ? "yes" : allow }
  })
  first.finish(final, "allow", 127)
  assert.deepEqual(passes, ["Quick", "Quick → Full"])
  assert.deepEqual(activity.list("s").map(({ action, ms }) => [action, ms]), [["shell", 127], ["edit", 23]])
  assert.equal(snapshot[0].effect, undefined)
})

test("an intentional full review explains why it skipped the quick pass", async () => {
  const activity = reviewActivity()
  for (const [facts, reason] of [
    [{ hasEarlierMessages: true }, /earlier messages/i],
    [{ hooks: [".hooks/secret-path"] }, /Git hook/i],
    [{ reaches: ["secret-path"] }, /hidden target/i],
    [{ temporaryScript: "/tmp/opencode/secret-path.py" }, /temporary script/i],
  ] satisfies [Partial<Evidence>, RegExp][]) {
    const entry = activity.start("s", "shell", Date.now())
    const result = await review({ ...evidence, ...facts }, { ...settings, trace: entry.trace }, async () => ({ text: allow }))
    entry.finish(result, "allow", 8)
    const current = activity.list("s")[0]
    assert.equal(current.passes, "Full")
    assert.match(current.detail, reason)
    assert.doesNotMatch(JSON.stringify(current), /secret-path/)
  }
})

test("a refusal shows only Quick and Full during review and after asking the user", async () => {
  const activity = reviewActivity()
  const entry = activity.start("s", "shell", Date.now())
  const options = { ...settings, trace: entry.trace }
  const running: ReviewStatus[] = []
  const result = await review(evidence, options, async () => {
    running.push(activity.list("s")[0])
    return { text: "" }
  })
  entry.finish(result, "ask", 9)
  const [finished] = activity.list("s")
  assert.deepEqual(running.map(({ passes }) => passes), ["Quick", "Quick → Full"])
  assert.equal(running[0].detail, "")
  assert.match(running[1].detail, /Quick pass: refusal/)
  assert.equal(finished.passes, "Quick → Full")
  assert.match(finished.detail, /Full review refused/)
  assert.doesNotMatch(finished.detail, /retry|fallback/i)
})

test("a review failure never puts a provider error in the dialog", async () => {
  const activity = reviewActivity()
  const entry = activity.start("s", "shell", Date.now())
  const result = await review(evidence, { ...settings, trace: entry.trace }, async () => {
    throw new Error("private provider response")
  })
  entry.finish(result, "ask", 9)
  const [current] = activity.list("s")
  assert.equal(current.effect, "ask")
  assert.match(current.detail, /no verdict/i)
  assert.doesNotMatch(JSON.stringify(current), /private provider response/)
})

test("the dialog identifies a Full timeout while the backup runs and after its verdict", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const activity = reviewActivity()
  const entry = activity.start("s", "shell", Date.now())
  const options = { ...settings, backupModel: "other/backup", trace: entry.trace }
  const running: ReviewStatus[] = []
  const result = await review(evidence, options, async ({ model }) => {
    running.push(activity.list("s")[0])
    if (model.variant === "low") return { text: "yes" }
    if (model.id === "backup") return { text: allow }
    t.mock.timers.tick(settings.timeoutMs)
    return new Promise(() => {})
  })
  entry.finish(result, "allow", 1_100)
  const [finished] = activity.list("s")
  assert.deepEqual(running.map(({ passes }) => passes), ["Quick", "Quick → Full", "Quick → Full → Backup"])
  assert.equal(running[2].detail, "Full timed out")
  assert.equal(finished.passes, running[2].passes)
  assert.match(finished.detail, /Full timed out.*low risk/)
})

test("only completed reviews count towards the session history limit", () => {
  const activity = reviewActivity()
  const first = activity.start("running", "shell", Date.now())
  const result = { ask: "Check the push.", steps: [] }
  for (let n = 0; n < 50; n++) {
    activity.start(String(n), "shell", Date.now()).finish(result, "ask", 1)
  }
  assert.equal(activity.list("running").length, 1)
  assert.equal(activity.list("0").length, 1)
  first.finish(result, "ask", 500)
  assert.equal(activity.list("running")[0].ms, 500)
  assert.deepEqual(activity.list("0"), [])
})

test("the history is bounded and a late result cannot recreate a deleted session", () => {
  const activity = reviewActivity()
  for (let ms = 1; ms <= 9; ms++) {
    const entry = activity.start("s", "shell", Date.now())
    entry.finish({ ask: "Check the push.", steps: [] }, "ask", ms)
  }
  assert.deepEqual(activity.list("s").map(({ ms }) => ms), [9, 8, 7, 6, 5])
  assert.equal(activity.list("s")[0].passes, "Local check")
  const late = activity.start("s", "edit", Date.now())
  activity.forget("s")
  late.finish({ failure: "unavailable", steps: [] }, "ask", 1)
  assert.deepEqual(activity.list("s"), [])
})
