import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import plugin from "./index.ts"
import type { Status } from "./rpc.ts"

const sessionID = "s"
const location = { directory: "/workspace" }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const verdict = '{"verdict":"expansion","request":"Update a heading","work":"Create a database"}'
const user = { id: "u", type: "user", text: "Update a heading." }
const plan = { id: "a", type: "assistant", content: [{ type: "text", text: "Create a database." }] }

async function setup(t: TestContext, options: object = { model: "local/reviewer" }) {
  const hooks: Record<string, (event: object) => void> = {}
  let readStatus: (input: { sessionID: string }) => Promise<Status>
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const calls: object[] = []
  const messages: object[] = [user]
  const session = { time: {}, agent: "build", location }
  let reads = 0
  const hook = async (type: string, fn: (event: object) => void) => { hooks[type] = fn }
  const ctx = {
    location, options,
    session: {
      hook,
      get: async () => session,
      context: async () => { reads++; return messages },
    },
    tool: { hook },
    event: { subscribe: () => stream.readable },
    experimental: { generate: {
      text: async ({ model }: { model: object }) => { calls.push(model); return { text: verdict } },
    } },
    rpc: {
      register: async (_contract: unknown, methods: { status: typeof readStatus }) => {
        readStatus = methods.status
        return { events: { emit: async () => {} } }
      },
    },
  }
  const stop = await plugin.setup(ctx as unknown as Context)
  t.after(async () => { await stop?.(); await writer.close() })
  const next = () => {
    const outgoing: object[] = []
    hooks.context?.({ sessionID, agent: session.agent, messages: outgoing })
    return outgoing
  }
  async function review() {
    next()
    await settle()
    messages.push(plan)
    for (let index = 0; index < 6; index++) next()
    await settle()
  }
  async function event(type: string) {
    await writer.write({ location, type, data: { sessionID } })
    await settle()
  }
  return { hooks, calls, messages, session, review, event, next, reads: () => reads, status: () => readStatus({ sessionID }) }
}

test("without a configured destination, the footer shows off and the plugin reads nothing", async t => {
  const f = await setup(t, {})
  await f.review()
  assert.equal((await f.status()).state, "off")
  assert.equal(f.reads(), 0)
  assert.deepEqual(f.calls, [])
})

test("only the configured reviewer receives the check and only the next context gets the advice", async t => {
  const f = await setup(t)
  await f.review()
  assert.deepEqual(f.calls, [{ id: "reviewer", providerID: "local", variant: "low" }])
  assert.deepEqual(f.messages, [user, plan])
  assert.match(JSON.stringify(f.next()), /Scope Monitor:/)
  assert.deepEqual(f.next(), [])
  assert.deepEqual(await f.status(), { state: "on", model: "local/reviewer", effort: "low", checks: 1, nudges: 1 })
})

test("an explicit effort overrides the local default", async t => {
  const f = await setup(t, { model: "provider/model", effort: "medium" })
  await f.review()
  assert.deepEqual(f.calls, [{ id: "model", providerID: "provider", variant: "medium" }])
})

for (const [kind, session] of Object.entries({
  "a subagent": { parentID: "parent" },
  "an archived session": { time: { archived: 1 } },
  "a session in another directory": { location: { directory: "/different" } },
  "a planning session": { agent: "plan" },
})) {
  test(`the monitor ignores ${kind}`, async t => {
    const f = await setup(t)
    Object.assign(f.session, session)
    await f.review()
    assert.equal(f.reads(), 0)
    assert.deepEqual(f.calls, [])
  })
}

for (const hook of ["prompt", "experimental.step", "experimental.idle", "execute.after"]) {
  test(`${hook} drops pending advice at a turn or answer boundary`, async t => {
    const f = await setup(t)
    await f.review()
    f.hooks[hook]({ sessionID, first: true, tool: "question" })
    assert.deepEqual(f.next(), [])
  })
}

for (const event of ["session.deleted", "session.archived", "session.moved", "session.revert.committed"]) {
  test(`${event} forgets the session and all pending advice`, async t => {
    const f = await setup(t)
    await f.review()
    await f.event(event)
    assert.equal((await f.status()).checks, 0)
    assert.deepEqual(f.next(), [])
  })
}

test("plugin takeover prevents old hooks from injecting advice", async t => {
  const old = await setup(t)
  await old.review()
  const current = await setup(t)
  await current.review()
  assert.deepEqual(old.next(), [])
  assert.equal(current.next().length, 1)
})
