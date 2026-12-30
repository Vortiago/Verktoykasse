import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { createMonitor, NOTHING_FOLLOWED, type Followed } from "./monitor.ts"
import type { GitHubEvent, PullRequestState, ReadPullRequest } from "./github.ts"

const link = (number: number) => `https://github.com/octo/repo/pull/${number}`
const url = link(12)
const NOW = 1_000_000_000
const MINUTE = 60_000
const review: GitHubEvent = { id: "comment:1", kind: "review" }
const failed: GitHubEvent = { id: "check:1", kind: "ci", name: "gate/lint", jobID: "34" }

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW })
  const saved = new Map<string, Followed>()
  const notices: { sessionID: string; text: string }[] = []
  const updates: { changed: boolean; problem?: string }[] = []
  const reads: string[] = []
  const logs: string[] = []
  const github = {
    state: "open" as PullRequestState, events: [] as GitHubEvent[],
    createdAt: NOW, incomplete: false, isOffline: false,
  }
  const inbox = { isClosed: false }
  const load = (sessionID: string) => structuredClone(saved.get(sessionID) ?? NOTHING_FOLLOWED)
  const read: ReadPullRequest = async url => {
    reads.push(url)
    if (github.isOffline) throw new Error("GitHub offline")
    const { state, events, createdAt, incomplete } = github
    return { pullRequest: { url, state, title: "PR title" }, events: [...events], createdAt, incomplete }
  }
  const host = {
    load, read,
    async change(sessionID: string, change: (followed: Followed) => Followed) { saved.set(sessionID, change(load(sessionID))) },
    update: (_sessionID: string, changed: boolean, problem?: string) => { updates.push({ changed, problem }) },
    async saveLog(_url: string, jobID: string) {
      logs.push(jobID)
      return `/tmp/${jobID}.log`
    },
    async notify(sessionID: string, text: string) {
      if (inbox.isClosed) throw new Error("Session inbox unavailable")
      notices.push({ sessionID, text })
      return true
    },
  }
  return {
    host, notices, updates, reads, logs, github, inbox, load,
    urls: () => Object.keys(load("session").requests),
    start: (changes: Partial<typeof host> = {}) => createMonitor({ ...host, ...changes }, new AbortController().signal),
    later: (ms: number) => t.mock.timers.setTime(Date.now() + ms),
  }
}

const call = (startedAt = NOW, returnedAt = startedAt) => ({ startedAt, returnedAt })

test("a pull request counts as created if GitHub dates it after the start of the call", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call(NOW + 10 * MINUTE))
  assert.deepEqual(f.load("session"), NOTHING_FOLLOWED)
  await monitor.found("session", [url], call(NOW - 10 * MINUTE, NOW))
  assert.equal(f.load("session").requests[url].pullRequest?.title, "PR title")
  assert.deepEqual(f.updates.at(-1), { changed: true, problem: undefined })
})

test("one read confirms and shows a new pull request, and a known link is not asked about again", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.events = [review]
  await monitor.found("session", [url], call())
  assert.deepEqual(f.reads, [url])
  assert.equal(f.notices.length, 1)
  await monitor.found("session", [url], call())
  assert.deepEqual(f.reads, [url])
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
  const monitor = f.start({ read: async (...input) => { await gate.promise; return f.host.read(...input) } })
  const first = monitor.found("session", [url], call())
  const second = monitor.found("session", [link(13)], call())
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(f.urls(), [url, link(13)])
})

test("a session that goes back during a read gets nothing new", async t => {
  const f = fixture(t)
  const gate = Promise.withResolvers<void>()
  f.github.events = [review]
  const monitor = f.start({ read: async (...input) => { await gate.promise; return f.host.read(...input) } })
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
  f.github.events = [review, failed]
  await Promise.all([monitor.poll("session"), monitor.poll("session")])
  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0].text, /1 new review.*\n- 1 new failing CI check:\n  - gate\/lint, log: \/tmp\/34\.log$/)

  const reloaded = f.start()
  f.github.state = "merged"
  f.github.events = [review, failed, { id: "comment:2", kind: "review" }]
  await reloaded.poll("session")
  await reloaded.poll("unrelated")
  assert.equal(f.load("session").requests[url].pullRequest?.state, "merged")
  assert.equal(f.notices.length, 2)
  assert.equal(f.notices[1].sessionID, "session")
  assert.match(f.notices[1].text, /1 new review/)
  assert.doesNotMatch(f.notices[1].text, /CI/)
})

test("a notice names the first five failing checks", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.events = Array.from({ length: 7 }, (_, index) => ({ id: `check:${index}`, kind: "ci", name: `test ${index}` }))
  await monitor.found("session", [url], call())
  assert.match(f.notices[0].text, /- 7 new failing CI checks:\n  - test 0\n(  - test \d\n){4}  - and 2 more$/)
  assert.deepEqual(f.logs, [])
})

test("a log that cannot be saved does not hold back the notice", async t => {
  const f = fixture(t)
  f.github.events = [failed]
  await f.start({ saveLog: async () => { throw new Error("No access") } }).found("session", [url], call())
  assert.match(f.notices[0].text, /CI check:\n  - gate\/lint$/)
  assert.equal(f.updates.at(-1)?.problem, undefined)
})

test("retries a saved notice even if the check clears or GitHub is unavailable", async t => {
  const f = fixture(t)
  const monitor = f.start()
  await monitor.found("session", [url], call())
  f.inbox.isClosed = true
  f.github.events = [failed]
  await monitor.poll("session")
  assert.match(f.updates.at(-1)?.problem ?? "", /retried/)
  assert.deepEqual(f.load("session").requests[url].pending, [failed])
  f.inbox.isClosed = false
  f.github.isOffline = true
  await f.start().poll("session")
  assert.match(f.updates.at(-1)?.problem ?? "", /GitHub/)
  assert.equal(f.notices.length, 1)
  assert.equal(f.load("session").requests[url].pullRequest?.state, "open")
  assert.deepEqual(f.load("session").requests[url].pending, [])
})

test("a merged pull request is final, so it is read no more", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.inbox.isClosed = true
  f.github.state = "merged"
  f.github.events = [review]
  await monitor.found("session", [url], call())
  f.inbox.isClosed = false
  await monitor.poll("session")
  assert.equal(f.notices.length, 1)
  const { length } = f.reads
  await monitor.poll("session")
  assert.equal(f.reads.length, length)
})

test("an incomplete read updates the pull request and shows the problem", async t => {
  const f = fixture(t)
  const monitor = f.start()
  f.github.incomplete = true
  f.github.events = [review]
  await monitor.found("session", [url], call())
  assert.equal(f.notices.length, 1)
  assert.match(f.updates.at(-1)?.problem ?? "", /gh access/)
})
