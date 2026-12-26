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
async function loadPlugin(sessionID: string) {
  const task = { id: "1", subject: "Fix the login bug", status: "pending", source: "user" }
  store.save(sessionID, { seen: [], data: { list: { tasks: [task], nextID: 2, clearsOnAdd: false }, isWaitingOnUser: false } })

  const hooks = new Map<string, Hook>()
  const stream = new TransformStream<object, object>()
  const writer = stream.writable.getWriter()
  let methods: Record<string, (input: object) => Promise<object>> = {}
  const context = {
    options: {},
    location: { directory: "/work" },
    rpc: {
      register: async (_contract: unknown, handlers: typeof methods) => {
        methods = handlers
        return { events: { emit: async () => {} } }
      },
    },
    session: {
      hook: async (name: string, hook: Hook) => void hooks.set(name, hook),
      get: async () => ({ location: { directory: "/work" } }),
      context: async () => [],
    },
    event: { subscribe: () => stream.readable },
  }
  await plugin.setup(context as unknown as Context)

  return {
    list: () => methods.list({ sessionID }),
    runHook: async (name: string) => hooks.get(name)?.({ sessionID, system: [], messages: [] }),
    async emit(type: string) {
      await writer.write({ type, data: { sessionID } })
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
  assert.deepEqual(Object.keys(await opencode.list()), ["tasks"])
})
