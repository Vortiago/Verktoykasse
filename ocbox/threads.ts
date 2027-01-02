// Coordinator tools bind the launcher to the calling session. Only the host selects project paths.
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { modelPattern } from "./model-ref.ts"

const run = promisify(execFile)
export const launcherPath = fileURLToPath(new URL("./ocbox.sh", import.meta.url))
const projectPattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$"
const workerPattern = "^ocbox-[A-Za-z0-9]{8}$"
const sessionPattern = "^ses_[A-Za-z0-9]+$"
const message = { type: "string", minLength: 1, maxLength: 24000 }
export const thread = {
  worker: { type: "string", pattern: workerPattern },
  session: { type: "string", pattern: sessionPattern },
}

export type Target = { worker: string, session: string }
export type ReportAnswer = { id: string, event: string, at: number }
type Caller = { sessionID: string, signal?: AbortSignal }
export type ResolutionAction = "resolve" | "reopen"
type Launch = { project: string, model: string, task: string, requestID: string, allowWork?: boolean, title?: string }

function check(value: string, pattern: string, name: string) {
  if (typeof value !== "string" || !new RegExp(pattern).test(value)) throw new Error(`Expected a valid ${name}`)
}

function checkMessage(text: string) {
  if (typeof text !== "string" || !text.trim() || text.includes("\0") || text.length > message.maxLength) {
    throw new Error(`Expected a message of 1 to ${message.maxLength} characters`)
  }
}

export function checkTarget({ worker, session }: Target) {
  check(worker, workerPattern, "worker")
  check(session, sessionPattern, "worker session")
}

export async function assertPermission(ctx: Plugin.Context, call: ToolContext, action: string, resource: string, metadata: object) {
  check(call.sessionID, sessionPattern, "coordinator session")
  await ctx.permission.assert({
    action, resources: [resource], sessionID: call.sessionID, agent: call.agent, metadata: { ...metadata },
    source: { type: "tool", messageID: call.messageID, id: call.id },
  })
}

export async function invoke(launcher: string, call: Caller, session: string, args: string[], recordAdmission = false) {
  const env = { ...process.env, OPENCODE_SESSION_ID: call.sessionID, OCBOX_SESSION: session,
    OCBOX_TOOL_ADMISSION: recordAdmission ? "1" : "" }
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

export async function setResolution(call: Caller, { worker, session }: Target, action: ResolutionAction, launcher = launcherPath) {
  check(call.sessionID, sessionPattern, "coordinator session")
  checkTarget({ worker, session })
  if (action !== "resolve" && action !== "reopen") throw new Error("Expected resolve or reopen")
  const result = await invoke(launcher, call, session, [action, worker])
  const { resolvedAt } = result
  const valid = action === "reopen" ? resolvedAt === null : Number.isSafeInteger(resolvedAt) && resolvedAt >= 0
  if (!valid || result.worker !== worker || result.session !== session) throw new Error(`Could not confirm ${action} for ${worker}`)
  return { worker, session, resolvedAt }
}

export async function registerThreads(
  ctx: Plugin.Context,
  launcher = launcherPath,
  answerID?: (call: ToolContext, target: Target) => Promise<ReportAnswer | undefined>,
) {
  await ctx.tool.transform(editor => {
    editor.add({
      name: "spawn_thread",
      description: "Delegate to one restricted thread in an approved project. Routine sandbox work is unattended by default. Reuse the exact ref, request ID and work policy on retry.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["project", "model", "requestID", "task"],
        properties: {
          project: { type: "string", pattern: projectPattern, description: "Trusted project name on the host" },
          model: { type: "string", pattern: modelPattern, description: "Exact provider/model#effort from the live host inventory" },
          requestID: { type: "string", pattern: projectPattern, description: "Stable task name within this coordinator" },
          title: { type: "string", minLength: 1, maxLength: 72, description: "Short assignment title, for example GitHub PR watcher" },
          task: message,
          allowWork: { type: "boolean", description: "Omit for standard unattended sandbox work. Set false to ask for routine work." },
        },
      },
      async execute(input, call) {
        const { project, model, requestID, task, title, allowWork = true } = input as Launch
        check(project, projectPattern, "project")
        check(model, modelPattern, "model and effort")
        check(requestID, projectPattern, "request ID")
        checkMessage(task)
        if (title !== undefined && (typeof title !== "string" || !title.trim() || [...title].length > 72 || /[\p{Cc}\p{Cf}]/u.test(title))) {
          throw new Error("Expected a single-line thread title of 1 to 72 characters")
        }
        if (typeof allowWork !== "boolean") throw new Error("Expected a boolean for allowWork")
        await assertPermission(ctx, call, "spawn_thread", `${project}:${model}:${allowWork ? "work" : "ask"}`,
          { project, model, requestID, task, title, allowWork })
        const args = ["spawn", "--project", project, "--model", model, allowWork ? "--allow-work" : "--ask-work"]
        if (title) args.push("--title", title)
        const result = await invoke(launcher, call, "", [...args, "--request-id", requestID, "--", task], true)
        const { worker, session, branch, revision, reused = false } = result
        checkTarget({ worker, session })
        const launchPolicy = reused ? result.launchAllowWork ?? result.allowWork : result.allowWork
        if (result.model !== model || typeof result.allowWork !== "boolean" ||
            launchPolicy !== allowWork || branch !== `ocfleet/${worker.slice(6)}`) {
          throw new Error(`Unexpected launch record for ${worker}. Check the original thread.`)
        }
        return { content: JSON.stringify({ accepted: true, worker, session, branch, revision, model, allowWork: result.allowWork, requestID, reused }) }
      },
    })
    editor.add({
      name: "send_thread",
      description: "Send a follow-up to your Podman thread. An accepted follow-up reopens a resolved assignment.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "text"],
        properties: { ...thread, text: message },
      },
      async execute(input, call) {
        const { worker, session, text } = input as Target & { text: string }
        checkTarget({ worker, session })
        checkMessage(text)
        await assertPermission(ctx, call, "send_thread", worker, { session, text })
        const answer = await answerID?.(call, { worker, session })
        const args = answer ? ["answer", answer.id, answer.event, String(answer.at)] : []
        const reply = await invoke(launcher, call, session, ["send", worker, text, ...args], true)
        return { content: JSON.stringify({ worker, session, promptID: reply.id }) }
      },
    })
    editor.add({
      name: "thread_result",
      description: "Read your thread's activity, resolution, latest reply and pending permissions. Idle means the turn ended.",
      options: { codemode: false },
      input: { type: "object", additionalProperties: false, required: ["worker", "session"], properties: thread },
      async execute(input, call) {
        const { worker, session } = input as Target
        checkTarget({ worker, session })
        await assertPermission(ctx, call, "thread_result", worker, { session })
        const { reply, replyStale, requests, activity, resolvedAt, queued, lastOutcome } = await invoke(launcher, call, session, ["result", worker, "--thread"])
        return { content: JSON.stringify({ worker, session, activity, queued, lastOutcome, resolvedAt, reply, replyStale, requests }) }
      },
    })
    editor.add({
      name: "set_thread_resolution",
      description: "Resolve or reopen an assignment only when the user explicitly asks. A reply or a finished checklist leaves it open.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "action"],
        properties: { ...thread, action: { type: "string", enum: ["resolve", "reopen"] } },
      },
      async execute(input, call) {
        const { worker, session, action } = input as Target & { action: ResolutionAction }
        checkTarget({ worker, session })
        await assertPermission(ctx, call, "set_thread_resolution", worker, { session, action })
        const result = await setResolution(call, { worker, session }, action, launcher)
        return { content: JSON.stringify(result) }
      },
    })
  })
}
