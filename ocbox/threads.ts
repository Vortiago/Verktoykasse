// Coordinator tools bind the launcher to the calling session. Only the host selects project paths.
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
const projectPattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$"
const modelPattern = "^openai/[A-Za-z0-9._-]+#[A-Za-z0-9_-]+$"
const workerPattern = "^ocbox-[A-Za-z0-9]{8}$"
const sessionPattern = "^ses_[A-Za-z0-9]+$"
const message = { type: "string", minLength: 1, maxLength: 24000 }
const thread = {
  worker: { type: "string", pattern: workerPattern },
  session: { type: "string", pattern: sessionPattern },
}

type Target = { worker: string, session: string }
type Launch = { project: string, model: string, task: string, requestID: string, allowWork?: boolean }

function check(value: string, pattern: string, name: string) {
  if (typeof value !== "string" || !new RegExp(pattern).test(value)) throw new Error(`Expected a valid ${name}`)
}

function checkMessage(text: string) {
  if (typeof text !== "string" || !text.trim() || text.includes("\0") || text.length > message.maxLength) {
    throw new Error(`Expected a message of 1 to ${message.maxLength} characters`)
  }
}

async function assertPermission(ctx: Plugin.Context, call: ToolContext, action: string, resource: string, metadata: object) {
  check(call.sessionID, sessionPattern, "coordinator session")
  await ctx.permission.assert({
    action, resources: [resource], sessionID: call.sessionID, agent: call.agent, metadata: { ...metadata },
    source: { type: "tool", messageID: call.messageID, id: call.id },
  })
}

async function invoke(launcher: string, call: ToolContext, session: string, args: string[]) {
  const env = { ...process.env, OPENCODE_SESSION_ID: call.sessionID, OCBOX_SESSION: session }
  try {
    const { stdout } = await run("bash", [launcher, ...args], { env, signal: call.signal, timeout: 120_000 })
    return JSON.parse(stdout)
  } catch (error) {
    // execFile includes the complete task and command in its error message.
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : ""
    const reason = stderr.split("\n").filter(line => line.startsWith("ocbox: ")).at(-1)
    throw new Error(reason ?? `ocbox: could not confirm ${args[0]}`)
  }
}

export async function registerThreads(ctx: Plugin.Context, launcher: string) {
  await ctx.tool.transform(editor => {
    editor.add({
      name: "spawn_thread",
      description: "Delegate a whole task to one Podman thread in an approved ocfleet project. Reuse the request ID on retry.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["project", "model", "requestID", "task"],
        properties: {
          project: { type: "string", pattern: projectPattern, description: "Trusted project name on the host" },
          model: { type: "string", pattern: modelPattern, description: "Approved openai/model#effort" },
          requestID: { type: "string", pattern: projectPattern, description: "Stable task name within this coordinator" },
          task: message,
          allowWork: { type: "boolean", description: "Run edits, shell, skills and execute unattended in this restricted worker with user approval" },
        },
      },
      async execute(input, call) {
        const { project, model, requestID, task, allowWork = false } = input as Launch
        check(project, projectPattern, "project")
        check(model, modelPattern, "model and effort")
        check(requestID, projectPattern, "request ID")
        checkMessage(task)
        if (typeof allowWork !== "boolean") throw new Error("Expected a boolean for allowWork")
        await assertPermission(ctx, call, "spawn_thread", `${project}:${model}:${allowWork ? "work" : "ask"}`,
          { project, model, requestID, task, allowWork })
        const args = ["spawn", "--project", project, "--model", model]
        if (allowWork) args.push("--allow-work")
        const result = await invoke(launcher, call, "", [...args, "--request-id", requestID, "--", task])
        const { worker, session, branch, revision, reused = false } = result
        check(worker, workerPattern, "worker")
        check(session, sessionPattern, "worker session")
        if (result.model !== model || result.allowWork !== allowWork || branch !== `ocfleet/${worker.slice(6)}`) {
          throw new Error(`Unexpected launch record for ${worker}. Check the original thread.`)
        }
        return { content: JSON.stringify({ accepted: true, worker, session, branch, revision, model, allowWork, requestID, reused }) }
      },
    })
    editor.add({
      name: "send_thread",
      description: "Send a follow-up to an existing Podman thread owned by this coordinator.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "text"],
        properties: { ...thread, text: message },
      },
      async execute(input, call) {
        const { worker, session, text } = input as Target & { text: string }
        check(worker, workerPattern, "worker")
        check(session, sessionPattern, "worker session")
        checkMessage(text)
        await assertPermission(ctx, call, "send_thread", worker, { session, text })
        const reply = await invoke(launcher, call, session, ["send", worker, text])
        return { content: JSON.stringify({ worker, session, promptID: reply.id }) }
      },
    })
    editor.add({
      name: "thread_result",
      description: "Read the latest reply, failure or pending permissions of your Podman thread.",
      options: { codemode: false },
      input: { type: "object", additionalProperties: false, required: ["worker", "session"], properties: thread },
      async execute(input, call) {
        const { worker, session } = input as Target
        check(worker, workerPattern, "worker")
        check(session, sessionPattern, "worker session")
        await assertPermission(ctx, call, "thread_result", worker, { session })
        const [reply, requests] = await Promise.all([
          invoke(launcher, call, session, ["result", worker]),
          invoke(launcher, call, session, ["requests", worker]),
        ])
        return { content: JSON.stringify({ worker, session, reply, requests }) }
      },
    })
  })
}
