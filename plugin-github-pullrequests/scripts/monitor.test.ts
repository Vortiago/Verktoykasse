import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { createMonitor, NOTHING_FOLLOWED, type Followed } from "./monitor.ts"
import { fakeGh, type FakePullRequest } from "./fake-gh.ts"
import type { GitHubCommand } from "./github.ts"

const link = (number: number) => `https://github.com/octo/repo/pull/${number}`
const url = link(12)
const NOW = 1_000_000_000
const MINUTE = 60_000

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW })
  const saved = new Map<string, Followed>()
  const notices: { sessionID: string; text: string }[] = []
  const updates: { changed: boolean; problem?: string }[] = []
  const reads: string[] = []
  const files: Record<string, string> = {}
  const github = { createdAt: NOW, isOffline: false, isWithoutChecks: false } as
    FakePullRequest & { isOffline: boolean; isWithoutChecks: boolean }
  const inbox = { isClosed: false }
  const load = (sessionID: string) => structuredClone(saved.get(sessionID) ?? NOTHING_FOLLOWED)
  const gh = fakeGh((url, fields) => {
    reads.push(url)
    if (github.isOffline) throw new Error("GitHub offline")
    if (github.isWithoutChecks && fields.includes("statusCheckRollup")) throw new Error("No access to checks")
    return github
  })
  const host = {
    load, gh,
    async change(sessionID: string, change: (followed: Followed) => Followed) { saved.set(sessionID, change(load(sessionID))) },
    update: (_sessionID: string, changed: boolean, problem?: string) => { updates.push({ changed, problem }) },
    async saveFile(name: string, text: string) {
      files[name] = text
      return `/tmp/${name}`
    },
    async notify(sessionID: string, text: string) {
      if (inbox.isClosed) throw new Error("Session inbox unavailable")
      notices.push({ sessionID, text })
      return true
    },
  }
  return {
    host, notices, updates, reads, files, github, inbox, load,
    urls: () => Object.keys(load("session").requests),
    start: (changes: Partial<typeof host> = {}) => createMonitor({ ...host, ...changes }, new AbortController().signal),
    later: (ms: number) => t.mock.timers.setTime(Date.now() + ms),
  }
}

const waitFor = (gate: Promise<void>, gh: GitHubCommand): GitHubCommand => async (...input) => { await gate; return gh(...input) }
const call = (startedAt = NOW, returnedAt = startedAt) => ({ startedAt, returnedAt })

test("a pull request counts as created if GitHub dates it after the start of the call", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call(NOW + 10 * MINUTE))
  assert.deepEqual(f.load("session"), NOTHING_FOLLOWED)
  await monitor.found("session", [url], call(NOW - 10 * MINUTE, NOW))
  assert.equal(f.load("session").requests[url].pullRequest.title, "PR title")
  assert.deepEqual(f.updates.at(-1), { changed: true, problem: undefined })
})

test("one read confirms and shows a new pull request, and a known link is not asked about again", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.comments = [1]
  await monitor.found("session", [url], call())
  assert.deepEqual(f.reads, [url])
  assert.equal(f.notices.length, 1)
  await monitor.found("session", [url], call())
  assert.deepEqual(f.reads, [url])
})

test("GitHub dates a link once, for every later call that names it", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call(NOW + 10 * MINUTE))
  await monitor.found("session", [url], call(NOW + 20 * MINUTE))
  assert.deepEqual(f.reads, [url])
  // The call that created it can take longer than the first one that names it.
  await monitor.found("session", [url], call(NOW - 10 * MINUTE, NOW + 30 * MINUTE))
  assert.deepEqual(f.urls(), [url])
})

test("a link waits while GitHub is away, also over a restart, but not forever", async t => {
  const f = fixture(t)
  f.github.isOffline = true
  await f.start().found("session", [url, link(13)], call())
  assert.deepEqual(f.urls(), [])
  assert.equal(f.updates.at(-1)?.problem, undefined)
  f.github.isOffline = false
  await f.start().poll("session")
  assert.deepEqual(f.urls(), [url, link(13)])

  f.github.isOffline = true
  await f.start().found("other", [url], call())
  f.later(11 * MINUTE)
  await f.start().poll("other")
  assert.deepEqual(f.load("other"), NOTHING_FOLLOWED)
})

test("a waiting link keeps the time of the first call that held it", async t => {
  const f = fixture(t)
  f.github.isOffline = true
  const monitor = f.start()
  await monitor.found("session", [url], call())
  f.later(5 * MINUTE)
  await monitor.found("session", [url], call(Date.now()))
  f.github.isOffline = false
  await monitor.poll("session")
  assert.deepEqual(f.urls(), [url])
})

test("a link that arrives during a poll is read right after it", async t => {
  const f = fixture(t)
  const gate = Promise.withResolvers<void>()
  const monitor = f.start({ gh: waitFor(gate.promise, f.host.gh) })
  const first = monitor.found("session", [url], call())
  const second = monitor.found("session", [link(13)], call())
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(f.urls(), [url, link(13)])
})

test("a session that goes back during a read gets nothing new", async t => {
  const f = fixture(t)
  const gate = Promise.withResolvers<void>()
  f.github.comments = [1]
  const monitor = f.start({ gh: waitFor(gate.promise, f.host.gh) })
  const finding = monitor.found("session", [url], call())
  await Promise.resolve()
  await f.host.change("session", () => NOTHING_FOLLOWED)
  monitor.forget("session")
  gate.resolve()
  await finding
  assert.deepEqual(f.load("session"), NOTHING_FOLLOWED)
  assert.deepEqual(f.notices, [])
})

test("deduplicates notices across restarts and polls", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call())
  assert.equal(f.notices.length, 0)
  f.github.comments = [1]
  f.github.failedJobs = ["lint"]
  await Promise.all([monitor.poll("session"), monitor.poll("session")])
  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0].text, /1 new review.*\n- 1 new failing CI check:\n  - gate\/lint, log: \/tmp\/github-job-34\.log$/)
  assert.deepEqual(f.files, { "github-job-34.log": "the log" })

  const reloaded = f.start()
  f.github.state = "MERGED"
  f.github.comments = [1, 2]
  await reloaded.poll("session")
  await reloaded.poll("unrelated")
  assert.equal(f.load("session").requests[url].pullRequest.state, "merged")
  assert.equal(f.notices.length, 2)
  assert.equal(f.notices[1].sessionID, "session")
  assert.match(f.notices[1].text, /1 new review/)
  assert.doesNotMatch(f.notices[1].text, /CI/)
})

test("a notice names the first five failing checks", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.failedJobs = Array.from({ length: 7 }, (_, index) => `test ${index}`)
  await monitor.found("session", [url], call())
  assert.match(f.notices[0].text, /- 7 new failing CI checks:\n(  - gate\/test [0-4], log: .*\n){5}  - and 2 more$/)
})

test("a log that cannot be saved does not hold back the notice", async t => {
  const f = fixture(t)
  f.github.failedJobs = ["lint"]
  await f.start({ saveFile: async () => { throw new Error("No access") } }).found("session", [url], call())
  assert.match(f.notices[0].text, /CI check:\n  - gate\/lint$/)
  assert.equal(f.updates.at(-1)?.problem, undefined)
})

test("retries a saved notice even if the check clears or GitHub is unavailable", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call())
  f.inbox.isClosed = true
  f.github.failedJobs = ["lint"]
  await monitor.poll("session")
  assert.match(f.updates.at(-1)?.problem ?? "", /retried/)
  assert.deepEqual(f.load("session").requests[url].pending.map(({ kind }) => kind), ["ci"])
  f.inbox.isClosed = false
  f.github.isOffline = true
  await f.start().poll("session")
  assert.match(f.updates.at(-1)?.problem ?? "", /GitHub/)
  assert.equal(f.notices.length, 1)
  assert.equal(f.load("session").requests[url].pullRequest.state, "open")
  assert.deepEqual(f.load("session").requests[url].pending, [])
})

test("a merged pull request is final, so it is read no more", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.inbox.isClosed = true
  f.github.state = "MERGED"
  f.github.comments = [1]
  await monitor.found("session", [url], call())
  f.inbox.isClosed = false
  await monitor.poll("session")
  assert.equal(f.notices.length, 1)
  const { length } = f.reads
  await monitor.poll("session")
  assert.equal(f.reads.length, length)
})

test("a merge and a close each give one notice, and a reopened pull request can close again", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call())
  for (const state of ["CLOSED", "CLOSED", "OPEN", "CLOSED", "MERGED", "MERGED"] as const) {
    f.github.state = state
    await monitor.poll("session")
  }
  const lines = f.notices.map(({ text }) => text.split("\n").slice(1).join("\n"))
  assert.deepEqual(lines, ["- It was closed without a merge.", "- It was closed without a merge.", "- It was merged."])
})

test("a pull request that the session merged at once gives no notice of it", async t => {
  const f = fixture(t)
  f.github.state = "MERGED"
  await f.start().found("session", [url], call())
  assert.deepEqual(f.notices, [])
})

test("a merge that could not be told is told later", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call())
  f.inbox.isClosed = true
  f.github.state = "MERGED"
  await monitor.poll("session")
  f.inbox.isClosed = false
  await f.start().poll("session")
  assert.match(f.notices[0].text, /\n- It was merged\.$/)
  await monitor.poll("session")
  assert.equal(f.notices.length, 1)
})

test("an incomplete read updates the pull request and shows the problem", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.isWithoutChecks = true
  f.github.comments = [1]
  await monitor.found("session", [url], call())
  assert.equal(f.notices.length, 1)
  assert.match(f.updates.at(-1)?.problem ?? "", /gh access/)
})
