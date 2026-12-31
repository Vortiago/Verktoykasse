import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import plugin from "./index.ts"
import type { Status } from "./rpc.ts"
import type { Decision, ScopeView } from "./scope.ts"

const sessionID = "s"
const location = { directory: "/workspace" }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const verdict = '{"verdict":"expansion","request":"Update a heading","work":"Create a database"}'
const proposal = JSON.stringify({
  ...JSON.parse(verdict), verdict: "proposal", change: "Store headings.", reason: "Headings need translations.",
})
const user = { id: "u", type: "user", text: "Update a heading." }
const plan = { id: "a", type: "assistant", content: [{ type: "text", text: "Create a database." }] }

async function setup(t: TestContext, options: object = { model: "local/reviewer" }, reply = verdict) {
  const hooks: Record<string, (event: object) => void> = {}
  type Input = { sessionID: string }
  type Methods = {
    status(input: Input): Promise<Status>
    scope(input: Input): Promise<ScopeView>
    decide(input: Input & Decision): Promise<{ applied: boolean }>
  }
  let api: Methods
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  const calls: object[] = []
  const messages: object[] = [user]
  const session = { time: {}, agent: "build", location }
  const saved = new Map<string, unknown>()
  const storage = {
    get: async (key: string) => saved.get(key),
    set: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)) },
    remove: async (key: string) => { saved.delete(key) },
  }
  let reads = 0
  const hook = async (type: string, fn: (event: object) => void) => { hooks[type] = fn }
  const ctx = {
    location, options,
    storage,
    session: {
      hook,
      get: async () => session,
      context: async () => { reads++; return messages },
    },
    tool: { hook },
    event: { subscribe: () => stream.readable },
    experimental: { generate: {
      text: async ({ model }: { model: object }) => { calls.push(model); return { text: reply } },
    } },
    rpc: {
      register: async (_contract: unknown, methods: Methods) => {
        api = methods
        return { events: { emit: async () => {} } }
      },
    },
  }
  const stop = await plugin.setup(ctx as unknown as Context)
  t.after(async () => { await stop?.(); await writer.close() })
  const next = async () => {
    const outgoing: object[] = []
    await hooks.context?.({ sessionID, agent: session.agent, messages: outgoing })
    return outgoing
  }
  async function review() {
    await next()
    await settle()
    messages.push(plan)
    for (let index = 0; index < 6; index++) await next()
    await settle()
  }
  async function event(type: string) {
    await writer.write({ location, type, data: { sessionID } })
    await settle()
  }
  return {
    hooks, calls, messages, session, review, event, next, storage, reads: () => reads,
    status: () => api.status({ sessionID }), scope: () => api.scope({ sessionID }),
    decide: (input: Decision) => api.decide({ ...input, sessionID }),
  }
}

test("a slow acknowledgement cannot swallow a decision when the model request reaches its deadline", async t => {
  const f = await setup(t, { model: "local/reviewer" }, proposal)
  await f.review()
  const { version, pending } = await f.scope()
  await f.decide({ id: pending[0].id, version, decision: "approve" })
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  const write = f.storage.set
  const resume = Promise.withResolvers<void>()
  f.storage.set = async (key, value) => {
    deadline.abort()
    await resume.promise
    await write(key, value)
  }
  const outgoing = await f.next()
  await settle()
  assert.ok(deadline.signal.aborted)
  resume.resolve()
  await settle()
  timeout.mock.restore()
  assert.match(JSON.stringify(outgoing), /Store headings/)
  f.hooks["experimental.idle"]({ sessionID })
  assert.deepEqual(await f.next(), [])
})

test("cancelling before the notice reaches the outgoing context leaves it for the next turn", async t => {
  const f = await setup(t, { model: "local/reviewer" }, proposal)
  await f.review()
  const { version, pending } = await f.scope()
  await f.decide({ id: pending[0].id, version, decision: "reject" })
  const read = f.storage.get
  const start = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  f.storage.get = async key => {
    start.resolve()
    await resume.promise
    return read(key)
  }
  const cancelled = f.next()
  await start.promise
  f.hooks["experimental.idle"]({ sessionID })
  resume.resolve()
  assert.deepEqual(await cancelled, [])
  assert.match(JSON.stringify(await f.next()), /rejected/)
  f.hooks["experimental.idle"]({ sessionID })
  assert.deepEqual(await f.next(), [])
})

test("the footer reports a count and only the session dialog can read and decide on a proposed change", async t => {
  const f = await setup(t, { model: "local/reviewer" }, proposal)
  await f.review()
  const status = await f.status()
  assert.equal(status.pending, 1)
  assert.doesNotMatch(JSON.stringify(status), /heading/i)
  const { version, pending } = await f.scope()
  assert.equal(pending[0].change, "Store headings.")
  assert.equal(f.calls.length, 1)
  const decision: Decision = { id: pending[0].id, version, decision: "approve" }
  f.session.location = { directory: "/another" }
  assert.equal((await f.scope()).version, 0)
  assert.equal((await f.decide(decision)).applied, false)
  f.session.location = location
  assert.equal((await f.decide(decision)).applied, true)
  assert.equal((await f.scope()).version, 2)
  assert.match(JSON.stringify(await f.next()), /approved/)
  assert.deepEqual(f.messages, [user, plan])
})

test("a location change cannot leak an unread decision or consume it for the original session", async t => {
  const f = await setup(t, { model: "local/reviewer" }, proposal)
  await f.review()
  const { version, pending } = await f.scope()
  await f.decide({ id: pending[0].id, version, decision: "reject" })
  f.session.location = { directory: "/different" }
  assert.deepEqual(await f.next(), [])
  f.hooks["experimental.idle"]({ sessionID })
  f.session.location = location
  assert.match(JSON.stringify(await f.next()), /rejected/)
})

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
  assert.match(JSON.stringify(await f.next()), /Scope Monitor:/)
  assert.deepEqual(await f.next(), [])
  assert.deepEqual(await f.status(), { state: "on", model: "local/reviewer", effort: "low", checks: 1, nudges: 1 })
})

test("the dialog separates the latest assessment from the saved scope and keeps excerpts off the footer", async t => {
  const f = await setup(t)
  await f.review()
  const view = await f.scope()
  assert.equal(view.latest?.verdict, "expansion")
  assert.equal(view.latest?.work, "Create a database")
  assert.equal(view.latest?.version, 1)
  assert.equal(view.version, 1)
  assert.equal(view.history.length, 1)
  assert.deepEqual(view.pending, [])
  assert.doesNotMatch(JSON.stringify(await f.status()), /database/)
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
    assert.deepEqual(await f.next(), [])
  })
}

for (const event of ["session.deleted", "session.archived", "session.moved", "session.revert.committed"]) {
  test(`${event} forgets the session and all pending advice`, async t => {
    const f = await setup(t)
    await f.review()
    await f.event(event)
    assert.equal((await f.status()).checks, 0)
    assert.deepEqual(await f.next(), [])
  })
}

test("plugin takeover prevents old hooks from injecting advice", async t => {
  const old = await setup(t)
  await old.review()
  const current = await setup(t)
  await current.review()
  assert.deepEqual(await old.next(), [])
  assert.equal((await current.next()).length, 1)
})
