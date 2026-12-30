import assert from "node:assert/strict"
import { test } from "node:test"
import { attachPullRequests, createPullRequestFollower, type PullRequestsView } from "./follow-pullrequests.ts"

const link = (number: number) => `https://github.com/octo/repo/pull/${number}`
const url = link(12)
const MINUTE = 60_000

function session({ isInteractive = true, saved = null as PullRequestsView | null } = {}) {
  const notices: { text: string, wait?: boolean }[] = []
  const reads: string[] = []
  const timers: { tick: () => void, isCancelled: boolean }[] = []
  const app = {
    notices, reads, timers, view: saved,
    isDropped: false, isOffline: false,
    createdAt: Date.now(),
    reviews: [] as object[],
  }
  const $ = {
    prompt: {
      async submit(input: { text: string, wait?: boolean }) {
        if (app.isDropped) return { drop: "stopped" }
        notices.push(input)
        return { text: input.text }
      },
    },
    process: {
      async run([, , , url]: readonly string[]) {
        reads.push(url)
        if (app.isOffline) return { exitCode: 1, stdout: "", stderr: "offline" }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({
          title: "Add a thing", state: "OPEN", isDraft: true, createdAt: new Date(app.createdAt).toISOString(),
          headRefOid: "a", comments: [], reviews: app.reviews, statusCheckRollup: [],
        }) }
      },
    },
    clock: {
      every(_ms: number, tick: () => void) {
        const timer = { tick, isCancelled: false }
        timers.push(timer)
        return { cancel: () => { timer.isCancelled = true } }
      },
    },
  }
  const follower = createPullRequestFollower()
  return Object.assign(app, {
    follower,
    async start() {
      attachPullRequests($ as never, follower, { isInteractive }, {
        load: async () => app.view,
        update: async change => { app.view = change(app.view) },
      })
      await settle()
    },
    async tool(answer: object, startedAt = Date.now()) {
      follower.toolReturned(answer as never, startedAt)
      await settle()
    },
    async minute() {
      for (const { tick, isCancelled } of timers) if (!isCancelled) tick()
      await settle()
    },
    tracked: () => Object.keys(app.view?.requests ?? {}),
  })
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

test("a pull request shows as soon as the tool that created it returns", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: `${url}\n` })
  assert.deepEqual(app.view?.requests[url].pullRequest, { url, title: "Add a thing", state: "draft" })
  assert.deepEqual(app.view?.candidates, {})
})

test("a pull request from before the tool call was not created by it", async () => {
  const app = session()
  app.createdAt = Date.now() - 10 * MINUTE
  await app.start()
  await app.tool({ text: url })
  assert.deepEqual(app.view, { requests: {}, candidates: {} })
  await app.tool({ text: url }, Date.now() - 20 * MINUTE)
  assert.deepEqual(app.tracked(), [url])
})

test("a command that creates a pull request and then fails still counts", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: `${url}\ncheck failed`, isError: true })
  assert.deepEqual(app.tracked(), [url])
})

test("GitHub is asked only about a new link from a call that can create something", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: "https://github.com/octo/repo/pull/new/topic" })
  await app.tool({ text: url, isReadOnly: true })
  await app.tool({ deny: url })
  assert.equal(app.reads.length, 0)
  await app.tool({ text: url })
  const { length } = app.reads
  await app.tool({ text: url })
  assert.equal(app.reads.length, length)
})

test("a link waits while GitHub is away, also over a reload, but not forever", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000_000 })
  const before = session()
  before.isOffline = true
  await before.start()
  await before.tool({ text: url })
  await before.tool({ text: link(13) })
  assert.deepEqual(before.tracked(), [])
  const after = session({ saved: before.view })
  await after.start()
  assert.deepEqual(after.tracked(), [url, link(13)])
  t.mock.timers.setTime(1_000_000_000 + 11 * MINUTE)
  await before.minute()
  assert.deepEqual(before.view, { requests: {}, candidates: {} })
})

test("a waiting link keeps the time of the first call that held it", async () => {
  const app = session()
  await app.start()
  app.isOffline = true
  app.createdAt = Date.now() - 5 * MINUTE
  await app.tool({ text: url }, app.createdAt)
  await app.tool({ text: url })
  app.isOffline = false
  await app.minute()
  assert.deepEqual(app.tracked(), [url])
})

test("a rewind right after a tool result leaves nothing behind", async () => {
  const app = session()
  await app.start()
  app.follower.toolReturned({ text: url } as never, Date.now())
  app.view = { requests: {}, candidates: {} }
  app.follower.rewound()
  await settle()
  assert.deepEqual(app.view, { requests: {}, candidates: {} })
})

test("review activity reaches the main model once, also during a turn", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: url })
  app.reviews.push({ id: "PRR_1", state: "COMMENTED", submittedAt: "now", body: "" })
  app.isDropped = true
  await app.minute()
  app.isDropped = false
  await app.minute()
  await app.minute()
  assert.deepEqual(app.notices, [{ text: `Automatic GitHub update for ${url}:\n- 1 new review or discussion update.`, wait: false }])
})

test("a GitHub problem shows until the next good read", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: url })
  app.isOffline = true
  await app.minute()
  assert.match(app.view?.problem ?? "", /gh access/)
  app.isOffline = false
  await app.minute()
  assert.equal(app.view?.problem, undefined)
})

test("a rewind during a read adds nothing to the older view", async () => {
  const app = session()
  await app.start()
  app.follower.toolReturned({ text: url } as never, Date.now())
  await Promise.resolve()
  while (!app.reads.length) await new Promise(setImmediate)
  app.view = { requests: {}, candidates: {} }
  app.follower.rewound()
  await settle()
  assert.deepEqual(app.tracked(), [])
})

test("a second start keeps one timer, and a run without a person has none", async () => {
  const app = session()
  await app.start()
  await app.start()
  assert.deepEqual(app.timers.map(({ isCancelled }) => isCancelled), [true, false])
  const headless = session({ isInteractive: false })
  await headless.start()
  await headless.tool({ text: url })
  assert.equal(headless.timers.length + headless.reads.length, 0)
})
