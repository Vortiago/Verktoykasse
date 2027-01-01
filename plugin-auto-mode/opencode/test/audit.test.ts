// Exercise the offline report against an isolated home with both old and new log entries.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

const audit = fileURLToPath(new URL("../audit.ts", import.meta.url))
const call = {
  time: "2026-12-29T11:24:34.000Z", action: "shell", resources: ["node private-project.js"],
  sessionID: "ses_private", mode: "enforce", configured: "allow",
}
const approval = {
  ...call, effect: "allow", steps: [{ stage: "quick" }], verdict: { outcome: "allow", reason: "Quick approval." },
}
const denial = {
  ...call, route: "review", effect: "deny", applied: "deny", steps: [{ stage: "quick" }, { stage: "full" }],
  judge: "provider/judge#medium", verdict: { outcome: "deny", risk: "low", authorization: "high", reason: "Blocked." },
}

function report(t: TestContext, entries?: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), "auto-mode-audit-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  if (entries) {
    const folder = join(home, ".opencode", "auto-mode")
    mkdirSync(folder, { recursive: true })
    const lines = entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry))
    writeFileSync(join(folder, "log.jsonl"), lines.join("\n"))
  }
  return (...args: string[]) => spawnSync(process.execPath, [audit, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8",
  })
}

test("counts omit private details and separate replies, log mode, missing verdicts and local rules", (t) => {
  const high = { ...denial, applied: "allow", effect: "allow", verdict: { ...denial.verdict, risk: "high", outcome: "allow" } }
  const { status, stdout, stderr } = report(t, [
    approval, denial, { ...denial, mode: "log", applied: "allow" },
    high, { ...high, mode: "log" },
    { ...call, effect: "allow", route: "read-only" },
    { ...call, effect: "ask", mode: "log", route: "standing-notes", applied: "ask" },
    { ...call, effect: "ask", failure: "private error" },
    { ...call, effect: "deny", steps: [{ stage: "main" }] },
    { ...call, reply: "always" }, { ...call, reply: "reject" },
    "null", '{"reply":"unfinished',
  ])()
  assert.equal(status, 0, stderr)
  assert.match(stdout, /Applied · Quick +1 +0 +0/)
  assert.match(stdout, /Applied · Quick → Full +1 +1 +0/)
  assert.match(stdout, /Log only · Quick → Full +1 +1 +0/)
  assert.match(stdout, /High-risk approvals: 1 · Low-risk denials: 1/)
  assert.match(stdout, /Applied · Read-only +1 +0 +0/)
  assert.match(stdout, /Applied · Standing notes +0 +0 +1/)
  assert.match(stdout, /Applied · No verdict +0 +0 +1/)
  assert.match(stdout, /Applied · Earlier review +0 +1 +0/)
  assert.match(stdout, /0 once, 1 always, 1 rejected or cancelled/)
  assert.match(stderr, /lines skipped: 2/)
  assert.doesNotMatch(stdout + stderr, /private|Blocked|Quick approval|provider|unfinished/)
})

test("filters select the latest matching decisions with line numbers for the owner", (t) => {
  const { status, stdout } = report(t, [
    denial, { ...denial, mode: "log", applied: "allow", resources: ["npm test"], callID: "call_2" },
    { ...denial, sessionID: "another" }, { ...denial, time: "2026-12-28T23:59:59.999Z" },
    { ...denial, action: "edit" }, { ...denial, verdict: { ...denial.verdict, risk: "high" } }, approval,
  ])("deny", "--session", "ses_private", "--action", "shell", "--risk", "low", "--since", "2026-12-29", "--limit", "1")
  assert.equal(status, 0)
  assert.match(stdout, /line 2 · Quick → Full · would deny \(kept allow\) · shell: npm test/)
  assert.match(stdout, /provider\/judge#medium · low risk · high authorisation/)
  assert.match(stdout, /Blocked\.\n  ses_private · call_2/)
  assert.doesNotMatch(stdout, /private-project|line [134567]/)
})

test("a scored approval can differ from the enforced decision", (t) => {
  const verdict = { ...denial.verdict, risk: "critical", outcome: "allow" }
  const { stdout } = report(t, [{ ...denial, verdict }])("deny")
  assert.match(stdout, /Full · deny/)
  assert.match(stdout, /critical risk · high authorisation · model: allow/)
})

test("the report distinguishes both model timeouts and names the backup only in details", (t) => {
  const quick = { stage: "quick" }
  const full = { stage: "full" }
  const backup = { ...full, backup: true, model: "other/backup#low" }
  const run = report(t, [
    { ...denial, steps: [quick, backup, backup], judge: backup.model },
    { ...denial, steps: [quick, full, full, backup], judge: backup.model },
    { ...denial, steps: [full, backup], judge: backup.model },
    { ...call, effect: "ask", steps: [full, backup], failure: "private error", detail: "Timed out" },
  ])
  const { stdout } = run()
  assert.match(stdout, /Quick → Backup +0 +1 +0/)
  assert.match(stdout, /Quick → Full → Backup +0 +1 +0/)
  assert.match(stdout, /Applied · Full → Backup +0 +1 +0/)
  assert.match(stdout, /Backup: no verdict +0 +0 +1/)
  assert.doesNotMatch(stdout, /other\/backup|private/)
  assert.match(run("deny").stdout, /other\/backup#low · low risk/)
})

test("detail previews hide credentials, provider errors and terminal control characters in old logs", (t) => {
  const run = report(t, [
    { ...call, resources: ["node task --token private-value"], effect: "ask", failure: "quoted prompt", detail: "Timed out" },
    { ...call, reply: "once", resources: ["read\nunsafe\x1b[2J\u202e"] },
  ])
  const ask = run("ask")
  assert.match(ask.stdout, /shell: \[redacted\]/)
  assert.match(ask.stdout, /Timed out/)
  assert.doesNotMatch(ask.stdout, /private-value|quoted prompt/)
  const reply = run("reply")
  assert.match(reply.stdout, /OpenCode reply: once · shell: read unsafe/)
  assert.doesNotMatch(reply.stdout, /[\x1b\u202e]/)
})

test("an empty history and an invalid date give distinct results", (t) => {
  const run = report(t)
  const empty = run()
  assert.equal(empty.status, 0)
  assert.match(empty.stdout, /No Auto mode log yet/)
  const invalid = run("--since", "2026-02-30")
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /YYYY-MM-DD/)
})
