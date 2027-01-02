// A scripted OpenCode host controls tool hooks, input, model replies and idle events in a disposable worktree.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { followTurns } from "../turns.ts"
import type { Generate } from "../reviewer.ts"
import type { Status } from "../rpc.ts"

type Hook = (event: object) => unknown
export const model = { providerID: "local", id: "session", variant: "high" }
export const path = "time.js"
export const quote = "const unused = 1;"
export const code = [quote, ...Array.from({ length: 9 }, (_, n) => `show(${n});`)].join("\n")
export const finding = { path, line: 1, quote, rule: "Dead code", reason: "No caller.", fix: "Remove the unused local." }

export async function host(t: TestContext, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "review-host-"))
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    rmSync(directory, { recursive: true })
  })
  execFileSync("git", ["init", "-q"], { cwd: directory })
  const hooks = new Map<string, Hook>()
  const hook = async (name: string, fn: Hook) => void hooks.set(name, fn)
  const sessionID = "ses_root"
  const session = {
    id: sessionID, agent: "build", location: { directory }, outcome: "succeeded", model,
    time: { busy: 1, idle: 2 }, parentID: undefined as string | undefined,
  }
  const messages: object[] = []
  const calls: Parameters<Generate>[0][] = []
  const notes: { text: string, id: string, delivery: string, metadata: object }[] = []
  const updates: object[] = []
  const saved = new Map<string, unknown>()
  const storageCalls: string[] = []
  let status: (input: { sessionID?: string, includeHistory?: boolean }) => Promise<Status>
  let answer: () => Promise<unknown> = async () => ({ findings: [finding] })
  const ctx = {
    options, location: { directory }, tool: { hook },
    model: {
      list: async () => ({
        data: [model, { providerID: "provider", id: "model" }, { providerID: "other", id: "light" },
          { providerID: "local", id: "selected" }].map(item => ({
          ...item, enabled: true, variants: [{ id: "low" }, { id: "high" }], capabilities: { input: ["text"], output: ["text"] },
        })),
      }),
    },
    storage: {
      async get(key: string) {
        storageCalls.push("get")
        return saved.get(key)
      },
      async set(key: string, value: unknown) {
        storageCalls.push("set")
        saved.set(key, structuredClone(value))
      },
      async remove(key: string) {
        storageCalls.push("remove")
        saved.delete(key)
      },
    },
    rpc: {
      async register(contract: { id: string }, methods: { status: typeof status }) {
        assert.equal(contract.id, "clean-code-review")
        status = methods.status
        return { events: { emit: async (name: string, data: object) => void updates.push({ name, data }) } }
      },
    },
    agent: { get: async () => ({ data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }) },
    permission: { hook, assert: async (_request: { agent: string }) => {} },
    session: {
      hook, context: async () => messages, get: async () => session, list: async () => ({ data: [] }),
      synthetic: async (note: typeof notes[number]) => void notes.push(note),
    },
    experimental: { generate: { text: async (input: typeof calls[number]) => {
      calls.push(input)
      return { text: JSON.stringify(await answer()) }
    } } },
  }
  const dispatch = await followTurns(ctx as unknown as Context, controller.signal)
  const run = async (name: string, event: object = {}) => hooks.get(name)!(Object.assign(event, { sessionID }))
  return {
    ctx, session, calls, notes, directory, controller, run, updates, saved, storageCalls,
    status: (id = sessionID) => status({ sessionID: id, includeHistory: true }),
    footer: () => status({ sessionID }),
    reply: (fn: typeof answer) => { answer = fn },
    async prompt(messageID = "msg_request", source?: string) {
      const metadata = { source }
      await run("prompt", { messageID, metadata, prompt: { text: "Original request" } })
      messages.push({ id: messageID, type: "user", text: "Original request", metadata })
    },
    async write(content = code, name = path) {
      const event = { agent: session.agent, tool: "write", input: { path: name }, messageID: "msg_build", id: "write" }
      await run("execute.before", event)
      writeFileSync(join(directory, name), content)
      await run("execute.after", { ...event, status: "completed" })
    },
    idle: (background: object[] = []) => run("experimental.idle", { background }),
    emit(type = "session.execution.succeeded", data = {}, created = Date.now()) {
      if (type === "session.execution.succeeded") session.time.idle = created
      return dispatch({ type, created, data: { sessionID, ...data } } as Parameters<typeof dispatch>[0])
    },
  }
}
