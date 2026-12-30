// The rules for pull requests are tested in scripts/monitor.test.ts. These drive the Claude Code side.
import assert from "node:assert/strict"
import { test } from "node:test"
import { NOTHING_FOLLOWED } from "../scripts/monitor.ts"
import { attachPullRequests, createPullRequestFollower, type PullRequestsView } from "./follow-pullrequests.ts"

const url = "https://github.com/octo/repo/pull/12"

function session({ isInteractive = true } = {}) {
  const notices: { text: string, wait?: boolean }[] = []
  const commands: (readonly string[])[] = []
  const timers: { tick: () => void, isCancelled: boolean }[] = []
  const app = {
    notices, commands, timers, view: null as PullRequestsView | null,
    isDropped: false, isOffline: false, reviews: [] as object[], checks: [] as object[],
    files: {} as Record<string, string>,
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
      async run(argv: readonly string[]) {
        commands.push(argv)
        if (argv[1] === "api") return { exitCode: 0, stderr: "", stdout: "the log" }
        if (app.isOffline) return { exitCode: 1, stdout: "", stderr: "offline" }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({
          title: "Add a thing", state: "OPEN", isDraft: true, createdAt: new Date().toISOString(),
          headRefOid: "a", comments: [], reviews: app.reviews, statusCheckRollup: app.checks,
        }) }
      },
    },
    session: { info: async () => ({ scratchpadDir: "/scratchpad" }) },
    fs: { async write(path: string, text: string) { app.files[path] = text } },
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
    async tool(answer: object) {
      follower.toolReturned(answer as never, Date.now())
      await settle()
    },
    async minute() {
      for (const { tick, isCancelled } of timers) if (!isCancelled) tick()
      await settle()
    },
  })
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

test("a pull request shows as soon as the tool that created it returns", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: `${url}\n` })
  assert.deepEqual(app.view?.requests[url].pullRequest, { url, title: "Add a thing", state: "draft" })
  assert.deepEqual(app.commands[0].slice(0, 4), ["gh", "pr", "view", url])
})

test("GitHub is asked only about a call that can create something, also if it failed afterwards", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: url, isReadOnly: true })
  await app.tool({ deny: url })
  await app.tool({ text: "https://github.com/octo/repo/pull/new/topic" })
  assert.equal(app.commands.length, 0)
  await app.tool({ text: `${url}\ncheck failed`, isError: true })
  assert.deepEqual(Object.keys(app.view!.requests), [url])
})

test("a notice can enter a running turn, and a refused one is sent again", async () => {
  const app = session()
  await app.start()
  await app.tool({ text: url })
  app.reviews.push({ id: "PRR_1", state: "COMMENTED", submittedAt: "now", body: "" })
  app.isDropped = true
  await app.minute()
  app.isDropped = false
  await app.minute()
  assert.deepEqual(app.notices, [{ text: `Automatic GitHub update for ${url}:\n- 1 new review or discussion update.`, wait: false }])
})

test("the log of a failing check is a file in the scratchpad of the session", async () => {
  const app = session()
  app.checks.push({ workflowName: "gate", name: "lint", conclusion: "FAILURE", completedAt: "now",
    detailsUrl: "https://github.com/octo/repo/actions/runs/7/job/34" })
  await app.start()
  await app.tool({ text: url })
  assert.deepEqual(app.files, { "/scratchpad/github-job-34.log": "the log" })
  assert.match(app.notices[0].text, /- gate\/lint, log: \/scratchpad\/github-job-34\.log$/)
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

test("a rewind right after a tool result leaves nothing behind", async () => {
  const app = session()
  await app.start()
  app.follower.toolReturned({ text: url } as never, Date.now())
  app.view = { ...NOTHING_FOLLOWED }
  app.follower.rewound()
  await settle()
  assert.deepEqual(app.view, NOTHING_FOLLOWED)
})

test("a second start keeps one timer, and a run without a person has none", async () => {
  const app = session()
  await app.start()
  await app.start()
  assert.deepEqual(app.timers.map(({ isCancelled }) => isCancelled), [true, false])
  const headless = session({ isInteractive: false })
  await headless.start()
  await headless.tool({ text: url })
  assert.equal(headless.timers.length + headless.commands.length, 0)
})
