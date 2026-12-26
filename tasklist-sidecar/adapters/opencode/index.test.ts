import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../../core/file-store.js"

// The plugin finds its state under the home directory when it loads, so the home moves first.
const home = mkdtempSync(join(tmpdir(), "tasklist-sidecar-"))
process.env.HOME = home
process.env.USERPROFILE = home
const { default: plugin } = await import("./index.ts")
const store = createFileStore(join(home, ".opencode", "tasklist-sidecar"))
after(() => rmSync(home, { recursive: true }))

type Hook = (event: object) => unknown

/** Loads the plugin into a fake OpenCode that knows one session with one open task. */
async function loadPlugin(sessionID: string, options: object = {}) {
  const task = { id: "1", subject: "Fix the login bug", status: "pending", source: "user" }
  store.save(sessionID, { seen: [], data: { list: { tasks: [task], nextID: 2, clearsOnAdd: false }, isWaitingOnUser: false } })

  const hooks = new Map<string, Hook>()
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  let methods: Record<string, (input: object) => Promise<object>> = {}
  const looks: string[] = []
  const context = {
    options,
    experimental: {
      generate: {
        text: async ({ prompt }: { prompt: string }) => {
          looks.push(prompt)
          return { text: '{"changes":[],"waiting":"nobody"}' }
        },
      },
    },
    location: { directory: "/work" },
    rpc: {
      register: async (_contract: unknown, handlers: typeof methods) => {
        methods = handlers
        return { events: { emit: async () => {} } }
      },
    },
    session: {
      hook: async (name: string, hook: Hook) => void hooks.set(name, hook),
      get: async () => ({ title: "Login work", location: { directory: "/work" } }),
      context: async () => [{ id: "m1", type: "user", text: "Fix the login bug", time: { created: 1 } }],
    },
    event: { subscribe: () => stream.readable },
  }
  await plugin.setup(context as unknown as Context)

  return {
    looks,
    list: () => methods.list({ sessionID }),
    runHook: async (name: string) => hooks.get(name)?.({ sessionID, system: [], messages: [] }),
    async emit(type: string, data: object = {}) {
      await writer.write({ type, data: { sessionID, ...data } })
      await new Promise(setImmediate)
      await new Promise(setImmediate)
    },
    async callModel() {
      const request = { sessionID, system: [] as object[], messages: [{ role: "assistant", content: [] }] as object[] }
      await hooks.get("context")?.(request)
      return request
    },
  }
}

test("the compaction hook alone injects nothing", async () => {
  const opencode = await loadPlugin("hook-only")
  await opencode.runHook("compaction")
  const { system, messages } = await opencode.callModel()
  assert.equal(system.length, 0)
  assert.equal(messages.length, 1)
})

test("a finished compaction injects the list exactly once, as the last user message", async () => {
  const opencode = await loadPlugin("compacted")
  await opencode.emit("session.compaction.ended")
  const first = await opencode.callModel()
  assert.equal(first.system.length, 0)
  assert.equal(first.messages.length, 2)
  assert.match(JSON.stringify(first.messages[1]), /"role":"user".*#1 \[pending\] Fix the login bug/)
  assert.equal((await opencode.callModel()).messages.length, 1)
})

test("a list without a problem has no problem field, because the contract allows only text there", async () => {
  const opencode = await loadPlugin("no-problem")
  assert.ok(!("problem" in (await opencode.list())))
})

test("the sidebar gets the model and the effort", async () => {
  const chosen = await loadPlugin("chosen", { model: "koishi/qwen4", effort: "high" })
  assert.deepEqual({ ...(await chosen.list()), tasks: [] }, { tasks: [], model: "koishi/qwen4", effort: "high" })
  const unset = await loadPlugin("unset", { model: "koishi/qwen4" })
  assert.ok(!("effort" in (await unset.list())))
})

test("a second copy for the same directory takes over from one that never got its cleanup", async () => {
  const dropped = await loadPlugin("reloaded")
  const current = await loadPlugin("reloaded")
  await dropped.emit("session.inbox.delivered").catch(() => {})
  await current.emit("session.inbox.delivered")
  assert.equal(dropped.looks.length, 0)
  assert.equal(current.looks.length, 1)
})

test("the last step of a turn leaves its look to the end of the turn", async () => {
  const opencode = await loadPlugin("steps")
  await opencode.emit("session.step.ended", { finish: "stop" })
  assert.equal(opencode.looks.length, 0)
  await opencode.emit("session.execution.succeeded")
  assert.equal(opencode.looks.length, 1)
  assert.match(opencode.looks[0], /The assistant has stopped/)
})

test("the saved state names the session, for a reader that has no access to OpenCode", async () => {
  const opencode = await loadPlugin("named")
  await opencode.emit("session.inbox.delivered")
  assert.deepEqual(store.load("named")?.session, { title: "Login work", directory: "/work" })
})
