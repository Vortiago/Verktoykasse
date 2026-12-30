// Exercise the registered tools with a disposable launcher. No host project or real provider is involved.
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { registerThreads } from "../threads.ts"

const target = { worker: "ocbox-a1234567", session: "ses_worker" }
const task = "--task 'quoted' $(exit 1)\nsecond line"
const launch = { project: "Demo", model: "openai/gpt-6.2-sol#medium", requestID: "watch", task }
const call = { sessionID: "ses_owner", agent: "build", messageID: "msg_test", id: "tool_test" } as ToolContext

async function tools(t: TestContext, handler: string) {
  const folder = await mkdtemp(join(tmpdir(), "test launcher's directory "))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const launcher = join(folder, "launcher.sh")
  await writeFile(launcher, `set -eu\n[[ $OPENCODE_SESSION_ID == ses_owner ]]\n${handler}`)
  const entries = new Map<string, Info>()
  const permissions: Array<{ sessionID: string, action: string, resources: string[] }> = []
  const ctx = {
    tool: { transform: (apply: (editor: Partial<ToolEditor>) => void) =>
      apply({ add: definition => { entries.set(definition.name, definition) } }) },
    permission: { assert: (permission: typeof permissions[number]) => permissions.push(permission) },
  } as unknown as Plugin.Context
  await registerThreads(ctx, launcher)
  const execute = async (name: string, input: object) => {
    const answer = await entries.get(name)!.execute(input, call)
    return JSON.parse(String(answer.content))
  }
  return { execute, permissions }
}

test("spawn_thread defaults to unattended work, checks host permission and passes one literal task", async t => {
  const { execute, permissions } = await tools(t, `
    [[ $# == 10 && $1 == spawn && $2 == --project && $3 == Demo && $4 == --model ]]
    [[ $5 == openai/gpt-6.2-sol#medium && $6 == --allow-work && $7 == --request-id && $8 == watch && $9 == -- ]]
    [[ \${10} == "$(cat <<'TEXT'
${task}
TEXT
)" ]]
    echo '{"worker":"ocbox-a1234567","session":"ses_worker","model":"openai/gpt-6.2-sol#medium","allowWork":true,
      "branch":"ocfleet/a1234567","revision":"abc","endpoint":"private","password":"private"}'
  `)
  assert.deepEqual(await execute("spawn_thread", launch), {
    ...target, branch: "ocfleet/a1234567", revision: "abc", allowWork: true, model: launch.model,
    accepted: true, requestID: "watch", reused: false,
  })
  assert.equal(permissions[0].sessionID, "ses_owner")
  assert.equal(permissions[0].action, "spawn_thread")
  assert.deepEqual(permissions[0].resources, ["Demo:openai/gpt-6.2-sol#medium:work"])
})

test("a failed launch names the blocker without echoing task arguments or host errors", async t => {
  const { execute, permissions } = await tools(t, `
    [[ $6 == --ask-work ]]
    echo 'private diagnostic' >&2
    echo 'ocbox: unknown project: Demo' >&2
    exit 1
  `)
  await assert.rejects(execute("spawn_thread", { ...launch, allowWork: false }), { message: "ocbox: unknown project: Demo" })
  await assert.rejects(execute("spawn_thread", { ...launch, project: "../Demo" }), /valid project/)
  await assert.rejects(execute("spawn_thread", { ...launch, model: "openai/model" }), /model and effort/)
  await assert.rejects(execute("spawn_thread", { ...launch, requestID: "../duplicate" }), /request ID/)
  assert.equal(permissions.length, 1)
  assert.deepEqual(permissions[0].resources, ["Demo:openai/gpt-6.2-sol#medium:ask"])
})

test("spawn_thread keeps a short title separate from the private task and request ID", async t => {
  const { execute, permissions } = await tools(t, `
    [[ $6 == --allow-work && $7 == --title && $8 == "Review PRs" && $9 == --request-id && \${10} == watch ]]
    echo '{"worker":"ocbox-a1234567","session":"ses_worker","model":"openai/gpt-6.2-sol#medium","allowWork":true,
      "branch":"ocfleet/a1234567","revision":"abc"}'
  `)
  const start = (title: string) => execute("spawn_thread", { ...launch, allowWork: true, title })
  for (const invalid of ["", "   ", "a\nb", "\u001b[2J", "x".repeat(73)]) {
    await assert.rejects(start(invalid), /single-line thread title/)
  }
  assert.equal((await start("Review PRs")).worker, target.worker)
  assert.equal(permissions.length, 1)
})

test("spawn_thread passes the complete custom ref to the launcher and host permission check", async t => {
  const model = "fixture-provider/team/echo#high"
  const { execute, permissions } = await tools(t, `
    [[ $5 == fixture-provider/team/echo#high && $6 == --allow-work ]]
    echo '{"worker":"ocbox-a1234567","session":"ses_worker","model":"fixture-provider/team/echo#high","allowWork":true,
      "branch":"ocfleet/a1234567","revision":"abc"}'
  `)
  assert.equal((await execute("spawn_thread", { ...launch, model })).model, model)
  assert.deepEqual(permissions[0].resources, [`Demo:${model}:work`])
  for (const ref of ["fixture-provider/team//echo#high", "fixture-provider/echo", "https://example.invalid/echo#high"]) {
    await assert.rejects(execute("spawn_thread", { ...launch, model: ref }), /model and effort/)
  }
})

test("follow-ups and results require both IDs and return pending requests", async t => {
  const { execute } = await tools(t, `
    [[ $OCBOX_SESSION == ses_worker && $2 == ocbox-a1234567 ]]
    case $1 in
      result) [[ $3 == --thread ]] && echo '{"activity":"permission","resolvedAt":null,
        "reply":null,"requests":[{"id":"per_one","action":"edit"}],"endpoint":"private"}' ;;
      send) [[ $3 == "Please continue" ]] && echo '{"id":"msg_prompt"}' ;;
    esac
  `)
  assert.deepEqual(await execute("send_thread", { ...target, text: "Please continue" }), { ...target, promptID: "msg_prompt" })
  assert.deepEqual(await execute("thread_result", target), {
    ...target, activity: "permission", resolvedAt: null, reply: null, requests: [{ id: "per_one", action: "edit" }],
  })
  await assert.rejects(execute("thread_result", { ...target, session: "ses_wrong" }), /could not confirm result/)
})

test("the coordinator can explicitly resolve and reopen its own assignment", async t => {
  const { execute, permissions } = await tools(t, `
    [[ $# == 2 && $OCBOX_SESSION == ses_worker && $2 == ocbox-a1234567 ]]
    if [[ $1 == resolve ]]; then resolvedAt=123; elif [[ $1 == reopen ]]; then resolvedAt=null; else exit 1; fi
    echo '{"worker":"ocbox-a1234567","session":"ses_worker","endpoint":"private","resolvedAt":'"$resolvedAt"'}'
  `)
  const change = (action: string) => execute("set_thread_resolution", { ...target, action })
  assert.deepEqual(await change("resolve"), { ...target, resolvedAt: 123 })
  assert.deepEqual(await change("reopen"), { ...target, resolvedAt: null })
  assert.equal(permissions.length, 2)
  assert.ok(permissions.every(request => request.action === "set_thread_resolution" && request.resources[0] === target.worker))
  await assert.rejects(change("destroy"), /resolve or reopen/)
})

test("a resolution response must match the selected thread and action", async t => {
  const { execute } = await tools(t, `
    echo '{"worker":"ocbox-a1234567","session":"ses_other","resolvedAt":123}'
  `)
  await assert.rejects(execute("set_thread_resolution", { ...target, action: "resolve" }), /Could not confirm resolve/)
  await assert.rejects(execute("set_thread_resolution", { ...target, session: "ses_other", action: "reopen" }), /Could not confirm reopen/)
  await assert.rejects(execute("set_thread_resolution", { ...target, session: "", action: "reopen" }), /valid worker session/)
})
