// Exercise the agent and its model-facing tools without a host service or a live provider.
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { Info, ToolContext, ToolEditor, ToolHooks } from "@opencode/plugin/promise/tool"
import { registerCoordinator } from "../coordinator/agent.ts"
import { registerThreads } from "../threads.ts"

const target = { worker: "ocbox-a1234567", session: "ses_worker" }
const call = { sessionID: "ses_owner", agent: "coordinator", messageID: "msg_one", id: "tool_one" } as ToolContext

async function setup(t: TestContext, storage = new Map<string, unknown>(), existing?: ReturnType<AgentEditor["get"]>) {
  const folder = await mkdtemp(join(tmpdir(), "ocfleet-coordinator-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const launcher = join(folder, "launcher.sh")
  await writeFile(launcher, `set -eu
[[ $OPENCODE_SESSION_ID == ses_owner ]]
case $1 in
  overview)
    [[ $# == 1 && -z $OCBOX_SESSION ]]
    echo '{"projects":[{"project":"Demo","model":"openai/example#low"}],"threads":[{"worker":"ocbox-a1234567","session":"ses_worker"}]}' ;;
  conversation)
    [[ $# == 3 && $2 == ocbox-a1234567 && $3 == 'next/token=' && $OCBOX_SESSION == ses_worker ]]
    echo '{"data":[{"type":"user","text":"Example"}],"cursor":{"next":null}}' ;;
  review)
    [[ $2 == ocbox-a1234567 && $3 == diff && $4 == 20 && $OCBOX_SESSION == ses_worker ]]
    echo '{"text":"change","next":null}' ;;
  *) exit 1 ;;
esac`)
  const agent = { permissions: [] as { action: string, resource: string, effect: string }[], mode: "", system: "", name: "" }
  const tools = new Map<string, Info>()
  const permissions: string[] = []
  const messages: { type: string, metadata?: object }[] = []
  let before!: (event: ToolHooks["execute.before"]) => Promise<void> | void
  let onContext!: (event: SessionHooks["context"]) => Promise<void> | void
  const ctx = {
    agent: {
      transform: (apply: (editor: Partial<AgentEditor>) => void) => apply({
        get: () => existing,
        update(id, edit) {
          assert.equal(id, "coordinator")
          edit(agent as Parameters<typeof edit>[0])
        },
      }),
    },
    permission: { assert: ({ action }: { action: string }) => permissions.push(action) },
    tool: {
      transform: (apply: (editor: Partial<ToolEditor>) => void) => apply({ add: info => tools.set(info.name, info) }),
      hook(name: string, callback: typeof before) {
        assert.equal(name, "execute.before")
        before = callback
      },
    },
    session: {
      context: async () => messages,
      hook(name: string, callback: typeof onContext) {
        if (name === "compaction") return
        assert.equal(name, "context")
        onContext = callback
      },
    },
    storage: { get: (key: string) => storage.get(key), set: (key: string, value: unknown) => storage.set(key, value) },
  } as unknown as Plugin.Context
  await registerThreads(ctx, launcher)
  await registerCoordinator(ctx, launcher)
  const modelTools = async (agent: string, sessionID = call.sessionID) => {
    const names = [...tools.keys(), "question", "shell", "read", "patch", "subagent", "execute", "unexpected_plugin"]
    const context = { agent, sessionID, tools: Object.fromEntries(names.map(name => [name, {}])), system: [], messages: [] } as unknown as SessionHooks["context"]
    await onContext(context)
    return Object.keys(context.tools).sort()
  }
  const guard = async (tool: string, agent = "coordinator") => before({ ...call, tool, agent } as unknown as ToolHooks["execute.before"])
  const run = async (tool: string, input: object, caller = call) => {
    const result = await tools.get(tool)!.execute(input, caller)
    return JSON.parse(String(result.content))
  }
  return { agent, permissions, modelTools, guard, run, messages, storage }
}

test("Coordinator is a primary agent with a closed set of tools and no host implementation permissions", async t => {
  const app = await setup(t)
  assert.equal(app.agent.mode, "primary")
  assert.equal(app.agent.name, "Coordinator")
  assert.match(app.agent.system, /delegate/i)
  assert.match(app.agent.system, /same thread/i)
  assert.deepEqual(app.agent.permissions[0], { action: "*", resource: "*", effect: "deny" })
  app.messages.push({ type: "user" })
  assert.deepEqual(await app.modelTools("coordinator"), [
    "answer_question", "coordinator_plan", "list_threads", "question", "send_thread", "set_thread_resolution",
    "spawn_thread", "thread_messages", "thread_result", "thread_review",
  ])
  for (const name of ["shell", "read", "edit", "subagent", "execute", "unexpected_plugin"]) {
    await assert.rejects(app.guard(name), /Coordinator/)
  }
  await app.guard("question")
  app.messages.push({ type: "idle" })
  await assert.rejects(app.guard("send_thread"), /automatic/)
  app.messages.push({ type: "user" })
  await app.guard("send_thread")
})

test("Build keeps its tools and cannot invoke Coordinator-only tools", async t => {
  const app = await setup(t)
  app.messages.push({ type: "user" })
  const tools = await app.modelTools("build")
  assert.ok(tools.includes("shell") && tools.includes("spawn_thread"))
  assert.ok(!tools.includes("coordinator_plan") && !tools.includes("thread_review"))
  await app.guard("shell", "build")
  await assert.rejects(app.guard("thread_review", "build"), /Coordinator/)
})

test("launch requires current human input even for automatic updates outside the reporting path", async t => {
  for (const agent of ["coordinator", "build"]) {
    const app = await setup(t)
    app.messages.push({ type: "user" }, { type: "idle" }, { type: "synthetic" })
    assert.ok(!(await app.modelTools(agent)).includes("spawn_thread"))
    await assert.rejects(app.guard("spawn_thread", agent), /current turn|automatic/i)

    app.messages.push({ type: "user" }, { type: "synthetic" })
    assert.ok((await app.modelTools(agent)).includes("spawn_thread"))
    await app.guard("spawn_thread", agent)

    app.messages.push({ type: "agent-switched" }, { type: "user", metadata: { source: "sidecar" } })
    assert.ok(!(await app.modelTools(agent)).includes("spawn_thread"))
    await assert.rejects(app.guard("spawn_thread", agent), /current turn|automatic/i)
  }
})

test("an existing coordinator agent keeps its instructions and tools", async t => {
  const existing = { name: "Personal" } as ReturnType<AgentEditor["get"]>
  const app = await setup(t, new Map(), existing)
  assert.equal(app.agent.system, "")
  const tools = await app.modelTools("coordinator")
  assert.ok(tools.includes("shell") && !tools.includes("list_threads"))
  await app.guard("shell")
  await assert.rejects(app.guard("coordinator_plan"), /requires Coordinator/)
  await assert.rejects(app.run("list_threads", {}), /requires Coordinator/)
})

test("automatic input after an agent switch cannot run host tools, including after plugin reload", async t => {
  const original = await setup(t)
  await original.modelTools("coordinator")
  const app = await setup(t, original.storage)
  app.messages.push({ type: "user" }, { type: "idle" }, { type: "synthetic" })
  assert.deepEqual(await app.modelTools("build"), [])
  await assert.rejects(app.guard("shell", "build"), /automatic/i)
  assert.ok((await app.modelTools("build", "ses_other" as ToolContext["sessionID"])).includes("shell"))
  app.messages.push({ type: "user" })
  assert.ok((await app.modelTools("build")).includes("shell"))
  await app.guard("shell", "build")
})

test("a prompt sent to the previous agent cannot grant Build tools to an automatic update", async t => {
  const app = await setup(t)
  await app.modelTools("coordinator")
  app.messages.push({ type: "user" }, { type: "agent-switched" }, { type: "user", metadata: { source: "sidecar" } })
  assert.deepEqual(await app.modelTools("build"), [])
  await assert.rejects(app.guard("shell", "build"), /automatic/i)
  assert.ok((await app.modelTools("coordinator")).includes("thread_review"))
  await app.guard("thread_review")
})

test("a storage failure still requires a user prompt before granting Build tools", async t => {
  const storage = new Map<string, unknown>()
  storage.get = () => { throw new Error("storage unavailable") }
  const app = await setup(t, storage)
  app.messages.push({ type: "synthetic" })
  assert.deepEqual(await app.modelTools("build"), [])
  await assert.rejects(app.guard("shell", "build"), /automatic/i)
  app.messages.push({ type: "user" })
  assert.ok((await app.modelTools("build")).includes("shell"))
})

test("review tools use the caller and the selected thread, validate input and check permissions", async t => {
  const app = await setup(t)
  assert.deepEqual((await app.run("list_threads", {})).threads, [target])
  assert.equal((await app.run("thread_messages", { ...target, cursor: "next/token=" })).data[0].text, "Example")
  assert.equal((await app.run("thread_review", { ...target, view: "diff", offset: 20 })).text, "change")
  await assert.rejects(app.run("thread_review", { ...target, view: "shell" }), /view/)
  await assert.rejects(app.run("thread_review", { ...target, view: "diff", offset: -1 }), /offset/)
  await assert.rejects(app.run("thread_messages", { ...target, cursor: "bad\0cursor" }), /cursor/)
  await assert.rejects(app.run("thread_messages", { ...target, session: "../other" }), /session/)
  assert.deepEqual(app.permissions, ["list_threads", "thread_messages", "thread_review"])
})

test("plans persist per coordinator session without a caller-supplied file name", async t => {
  const app = await setup(t)
  const text = "Review the branch before release."
  assert.equal((await app.run("coordinator_plan", {})).text, "")
  await app.run("coordinator_plan", { text })
  const next = await setup(t, app.storage)
  assert.equal((await next.run("coordinator_plan", {})).text, text)
  const other = { ...call, sessionID: "ses_other" } as ToolContext
  assert.equal((await next.run("coordinator_plan", {}, other)).text, "")
  await assert.rejects(next.run("coordinator_plan", { text: "x".repeat(32_001) }), /plan/)
})
