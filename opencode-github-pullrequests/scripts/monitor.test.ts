import assert from "node:assert/strict"
import { test } from "node:test"
import { createMonitor, withPullRequests, type TrackedPullRequests } from "./monitor.ts"
import type { GitHubEvent, PullRequestState } from "./github.ts"

const url = "https://github.com/octo/repo/pull/12"
const review: GitHubEvent = { id: "inline:1", kind: "review" }
const failed: GitHubEvent = { id: "check:1", kind: "ci" }

function fixture() {
  const saved = new Map<string, TrackedPullRequests>()
  const notices: { sessionID: string; text: string }[] = []
  const problems: (string | undefined)[] = []
  const reads: string[] = []
  let observation: { state: PullRequestState; events: GitHubEvent[] } | undefined
  let refuseNotice = false
  const host = {
    load: (sessionID: string) => structuredClone(saved.get(sessionID) ?? {}),
    async change(sessionID: string, change: (requests: TrackedPullRequests) => TrackedPullRequests) {
      saved.set(sessionID, change(structuredClone(saved.get(sessionID) ?? {})))
    },
    update: (_sessionID: string, _changed: boolean, problem?: string) => { problems.push(problem) },
    async notify(sessionID: string, text: string) {
      if (refuseNotice) throw new Error("Session inbox unavailable")
      notices.push({ sessionID, text })
      return true
    },
    async read(url: string) {
      reads.push(url)
      if (!observation) throw new Error("GitHub offline")
      const { state, events } = observation
      return { pullRequest: { url, state, title: "PR title" }, events, createdAt: 0, incomplete: false }
    },
  }
  return {
    host, notices, problems, reads,
    track: (sessionID: string, urls = [url]) => host.change(sessionID, requests => withPullRequests(requests, urls)),
    start: () => createMonitor(host, new AbortController().signal),
    observe: (state: PullRequestState, events: GitHubEvent[] = []) => { observation = { state, events } },
    offline: () => { observation = undefined },
    refuseNotice: (refuse: boolean) => { refuseNotice = refuse },
  }
}

test("polls captured links independently of the model and deduplicates notices across restarts", async () => {
  const f = fixture()
  const monitor = f.start()
  await f.track("session")
  f.observe("draft")
  await monitor.poll("session")
  assert.equal(f.host.load("session")[url].pullRequest?.state, "draft")
  assert.equal(f.notices.length, 0)
  f.observe("open", [review, failed])
  await Promise.all([monitor.poll("session"), monitor.poll("session")])
  assert.equal(f.notices.length, 1)
  assert.match(f.notices[0].text, /1 new review.*\n- 1 new failing CI check/)

  const reloaded = f.start()
  f.observe("merged", [review, failed, { id: "inline:2", kind: "review" }])
  await reloaded.poll("session")
  await reloaded.poll("unrelated")
  assert.equal(f.host.load("session")[url].pullRequest?.state, "merged")
  assert.equal(f.notices.length, 2)
  assert.equal(f.notices[1].sessionID, "session")
  assert.match(f.notices[1].text, /1 new review/)
  assert.doesNotMatch(f.notices[1].text, /CI/)
})

test("retries a saved notice even if the check clears or GitHub is unavailable", async () => {
  const f = fixture()
  const monitor = f.start()
  await f.track("session")
  f.refuseNotice(true)
  f.observe("open", [failed])
  await monitor.poll("session")
  assert.match(f.problems.at(-1) ?? "", /retried/)
  assert.deepEqual(f.host.load("session")[url].pending, [failed])
  f.refuseNotice(false)
  f.offline()
  await f.start().poll("session")
  assert.match(f.problems.at(-1) ?? "", /GitHub/)
  assert.equal(f.notices.length, 1)
  assert.equal(f.host.load("session")[url].pullRequest?.state, "open")
  assert.deepEqual(f.host.load("session")[url].pending, [])
})

test("dropping a session stops its in-flight poll before it can notify", async () => {
  const f = fixture()
  const result = Promise.withResolvers<Awaited<ReturnType<typeof f.host.read>>>()
  const monitor = createMonitor({ ...f.host, read: () => result.promise }, new AbortController().signal)
  await f.track("session")
  const polling = monitor.poll("session")
  monitor.forget("session")
  result.resolve({ pullRequest: { url, state: "open", title: "PR" }, events: [review], createdAt: 0, incomplete: false })
  await polling
  assert.deepEqual(f.notices, [])
  assert.equal(f.host.load("session")[url].pullRequest, undefined)
})

test("adds only new pull request links, and keeps the same list when there is none", () => {
  const known = withPullRequests({}, [url, "https://github.com/octo/repo/issues/3"])
  assert.deepEqual(known, { [url]: { notified: [], pending: [] } })
  assert.equal(withPullRequests(known, [url]), known)
})

test("a pull request tracked during a poll is kept", async () => {
  const f = fixture()
  const other = "https://github.com/octo/repo/pull/13"
  const result = Promise.withResolvers<Awaited<ReturnType<typeof f.host.read>>>()
  const monitor = createMonitor({ ...f.host, read: () => result.promise }, new AbortController().signal)
  await f.track("session")
  const polling = monitor.poll("session")
  await f.track("session", [other])
  result.resolve({ pullRequest: { url, state: "open", title: "PR" }, events: [review], createdAt: 0, incomplete: false })
  await polling
  assert.deepEqual(Object.keys(f.host.load("session")), [url, other])
  assert.deepEqual(f.host.load("session")[url].notified, ["inline:1"])
})

test("a merged pull request is final, so it is read no more", async () => {
  const f = fixture()
  const monitor = f.start()
  await f.track("session")
  f.refuseNotice(true)
  f.observe("merged", [review])
  await monitor.poll("session")
  f.refuseNotice(false)
  await monitor.poll("session")
  assert.equal(f.notices.length, 1)
  await monitor.poll("session")
  assert.equal(f.reads.length, 2)
})

test("an incomplete read updates the pull request and shows the problem", async () => {
  const f = fixture()
  await f.track("session")
  const read = async () => ({ pullRequest: { url, state: "open" as const, title: "PR" }, events: [review], createdAt: 0, incomplete: true })
  await createMonitor({ ...f.host, read }, new AbortController().signal).poll("session")
  assert.equal(f.notices.length, 1)
  assert.match(f.problems.at(-1) ?? "", /gh access/)
})
