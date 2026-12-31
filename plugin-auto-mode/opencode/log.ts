// Keeps permission decisions and subsequent OpenCode replies in the owner's local log.
import { homedir } from "node:os"
import { join } from "node:path"
import { clip, MAX_ACTION_CHARS, type EvidenceRequest, type Inspect } from "./evidence.ts"
import { FileUnavailable } from "./files.ts"
import type { Host, PermissionEvent, PermissionUpdate } from "./host.ts"
import type { Decision, ReviewResult, Trace } from "./reviewer.ts"
import type { Status } from "./rpc.ts"
import type { Effect } from "./rules.ts"
import { isProtected, type Route } from "./scope.ts"
import { isSecretPath, PRIVATE_TEXT } from "./secrets.ts"
import { appendJsonLine } from "../sidecar-core/json-files.ts"

export const LOG_FILE = join(homedir(), ".opencode", "auto-mode", "log.jsonl")
// An interrupted call can leave a prompt without a reply.
const MAX_PENDING = 200

export type Evaluation = Decision & (
  | { route: Exclude<Route, "review"> | "standing-notes" | "hook-settings" | "prior-deny" | "misconfigured" }
  | (ReviewResult & { route: "review"; model: string; rootID?: string; ms: number; fileRequests?: FileRequest[] })
)

interface Settings {
  mode: Status["mode"]
  attended: boolean
  directory: string
  configured: Effect
}

/** The notes steer every later review, so their protection also applies in log mode. */
export function isRecommendation(mode: Status["mode"] | undefined, route: Evaluation["route"] = "review") {
  return mode === "log" && route !== "standing-notes" && route !== "prior-deny"
}

interface FileRequest {
  step: number
  path: string
  status: "pending" | "ok" | "failed"
  reason?: FileUnavailable["reason"]
}

/** A model can put arbitrary text in a path. Only the current script can keep its absolute name in the log. */
function logPath(path: string, temporaryScript?: string): string {
  if (path === ".") return path
  const name = path === temporaryScript ? path.slice(1) : path
  if (!/^[\w./+-]+$/.test(name) || name.split("/").some((part) => !part || part.startsWith("."))) return "[redacted]"
  return isSecretPath(name) || isProtected(name) ? "[redacted]" : path
}

/** Keep paths separate from the trace shared with the activity dialog. */
export function fileLog(trace: Trace) {
  const requests: FileRequest[] = []
  async function inspect(source: { inspect: Inspect; temporaryScript?: string }, request: EvidenceRequest) {
    if (request.tool === "get_evidence") return source.inspect(request)
    const path = logPath(request.path, source.temporaryScript)
    const entry: FileRequest = { step: trace.steps.length, path, status: "pending" }
    requests.push(entry)
    try {
      const result = await source.inspect(request)
      entry.status = "ok"
      return result
    } catch (error) {
      entry.status = "failed"
      if (error instanceof FileUnavailable) {
        entry.reason = error.reason
        Object.assign(entry, error.details)
      }
      throw error
    }
  }
  // A sibling read can finish after the batch has failed.
  const snapshot = () => requests.length ? requests.map((entry) => ({ ...entry })) : undefined
  return { inspect, snapshot }
}

export function logText(text: string) {
  return PRIVATE_TEXT.test(text) || /--(?:password|token|api[_-]?key)\s+\S/i.test(text) || isSecretPath(text)
    ? "[redacted]" : clip(text, MAX_ACTION_CHARS)
}

function call({ sessionID, source, action, resources }: Pick<PermissionEvent, "sessionID" | "source" | "action" | "resources">) {
  return { sessionID, messageID: source?.messageID, callID: source?.id, action, resources: resources.map(logText) }
}

export function logDecision(event: PermissionEvent, entry: Evaluation & Settings) {
  // A bad option can include its value in the diagnostic.
  const message = entry.route === "misconfigured" ? undefined : entry.message
  appendJsonLine(LOG_FILE, {
    time: new Date().toISOString(), ...call(event), ...entry, applied: event.effect,
    message: message && logText(message),
    ...("failure" in entry && { failure: logText(entry.failure) }),
    ...("verdict" in entry && { verdict: { ...entry.verdict, reason: logText(entry.verdict.reason) } }),
  })
}

/** OpenCode assigns the request ID after evaluation. A reply can also settle other prompts in the same batch. */
export function permissionReplies(location: Host["location"]) {
  const pending = new Map<string, ReturnType<typeof call>>()
  return (event: PermissionUpdate) => {
    if (event.location?.directory !== location.directory || event.location.workspaceID !== location.workspaceID) return
    if (event.type === "permission.asked") {
      pending.set(event.data.id, call(event.data))
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!)
      return
    }
    const { sessionID, requestID, reply } = event.data
    const request = pending.get(requestID)
    if (request?.sessionID !== sessionID) return
    pending.delete(requestID)
    appendJsonLine(LOG_FILE, { time: new Date().toISOString(), directory: location.directory, ...request, requestID, reply })
  }
}
