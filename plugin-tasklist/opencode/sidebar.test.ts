import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin/tui"
import type { WireTask } from "./rpc.ts"
import { taskListKey, watchTasks, type TaskView } from "./sidebar.ts"

function task(id: string, status: WireTask["status"] = "completed"): WireTask {
  return { id, subject: `Task ${id}`, status, source: "user" }
}

test("dropping the first task keeps the group open, but replacing the whole list resets it", () => {
  const initial = { model: "test", tasks: [task("1"), task("2")] }
  const updated = { model: "test", tasks: [task("2"), task("3")] }
  const replacement = { model: "test", tasks: [task("4"), task("5")] }
  const key = taskListKey(initial)
  assert.ok(key)
  assert.equal(taskListKey(updated, initial, key), key)
  assert.notEqual(taskListKey(replacement, updated, key), key)
})

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const location = { directory: "/work" }

async function connect(status: WireTask["status"] = "pending") {
  const shown: TaskView[] = []
  const feedback: { variant: string, message: string }[] = []
  const requests: object[] = []
  const rpc = {
    list: async () => ({ model: "test", tasks: [task("1", status)] }),
    refresh: async (...args: object[]) => { requests.push(args) },
    sendOpen: async (...args: object[]) => {
      requests.push(args)
      return { count: 1 }
    },
    events: { on: () => () => {} },
  }
  const context = {
    client: { rpc: () => rpc },
    data: { on: () => () => {} },
    ui: { toast: { show: (message: typeof feedback[number]) => feedback.push(message) } },
  } as unknown as Plugin.Context
  const watch = watchTasks(context, "current", location, view => shown.push(view))
  await settle()
  return { watch, shown, feedback, requests, rpc }
}

test("a double click requests one refresh for the visible session and leaves its tasks visible", async () => {
  const app = await connect()
  const wait = Promise.withResolvers<void>()
  const request = app.rpc.refresh
  app.rpc.refresh = async (...args) => {
    await request(...args)
    await wait.promise
  }
  const first = app.watch.refresh()
  await app.watch.refresh()
  assert.equal(app.shown.at(-1)?.refreshing, true)
  assert.deepEqual(app.shown.at(-1)?.tasks, [task("1", "pending")])
  assert.partialDeepStrictEqual(app.requests, [[{ sessionID: "current" }, { location }]])
  app.rpc.list = async () => ({ model: "test", tasks: [task("1")] })
  wait.resolve()
  await first
  assert.ok(!app.shown.at(-1)?.refreshing)
  assert.deepEqual(app.shown.at(-1)?.tasks, [task("1")])
  await app.watch.sendOpen()
  assert.equal(app.requests.length, 1)
  app.watch.dispose()
})

test("waiting work can be sent during Refresh and a double click submits it once", async () => {
  const app = await connect("waiting")
  const wait = Promise.withResolvers<void>()
  const request = app.rpc.sendOpen
  app.rpc.sendOpen = async (...args) => {
    const answer = await request(...args)
    await wait.promise
    return answer
  }
  app.rpc.list = async () => ({ model: "test", tasks: [task("1", "waiting")], refreshing: true })
  await app.watch.refresh()
  const first = app.watch.sendOpen()
  await app.watch.sendOpen()
  assert.ok(app.shown.at(-1)?.refreshing)
  assert.ok(app.shown.at(-1)?.sending)
  assert.equal(app.requests.length, 2)
  assert.partialDeepStrictEqual(app.requests[1], [{ sessionID: "current" }, { location }])
  wait.resolve()
  await first
  assert.equal(app.feedback.at(-1)?.variant, "success")
  assert.ok(!app.shown.at(-1)?.sending)
  app.watch.dispose()
})

test("failed actions release their buttons, report the failure and keep the saved list", async () => {
  const app = await connect()
  app.rpc.sendOpen = async () => { throw new Error("private response") }
  app.rpc.refresh = async () => { throw new Error("private response") }
  await app.watch.refresh()
  await app.watch.sendOpen()
  assert.deepEqual(app.feedback.map(message => message.variant), ["error", "error"])
  assert.doesNotMatch(JSON.stringify(app.feedback), /private response/)
  assert.deepEqual(app.shown.at(-1)?.tasks, [task("1", "pending")])
  assert.ok(!app.shown.at(-1)?.refreshing && !app.shown.at(-1)?.sending)
  app.rpc.sendOpen = async () => ({ count: 1 })
  await app.watch.sendOpen()
  assert.equal(app.feedback.at(-1)?.variant, "success")
  app.watch.dispose()
})

test("a double click still submits once when Send completes before the second click", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  const app = await connect()
  await app.watch.sendOpen()
  t.mock.timers.tick(100)
  await app.watch.sendOpen()
  assert.equal(app.requests.length, 1)
  t.mock.timers.tick(1_000)
  await app.watch.sendOpen()
  assert.equal(app.requests.length, 2)
  app.watch.dispose()
})

test("when the server stops answering, both buttons recover and the list stays visible", async t => {
  const app = await connect()
  const deadline = new AbortController()
  t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 2 })
  app.rpc.refresh = () => new Promise(() => {})
  app.rpc.sendOpen = () => new Promise(() => {})
  const pending = Promise.all([app.watch.refresh(), app.watch.sendOpen()])
  deadline.abort()
  await pending
  const view = app.shown.at(-1)
  assert.ok(!view?.refreshing && !view?.sending)
  assert.deepEqual(view?.tasks, [task("1", "pending")])
  assert.deepEqual(app.feedback.map(message => message.variant), ["error", "error"])
  app.watch.dispose()
})

test("a late action cannot change the next session or show a toast there", async () => {
  const app = await connect()
  const wait = Promise.withResolvers<{ count: number }>()
  app.rpc.sendOpen = () => wait.promise
  const first = app.watch.sendOpen()
  app.watch.dispose()
  const count = app.shown.length
  wait.resolve({ count: 1 })
  await first
  await app.watch.refresh()
  assert.equal(app.shown.length, count)
  assert.deepEqual(app.feedback, [])
  assert.deepEqual(app.requests, [])
})
