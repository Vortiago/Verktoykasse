// Appends one JSON line per review to ~/.opencode/auto-mode/log.jsonl.
import { homedir } from "node:os"
import { join } from "node:path"
import type { EvidenceRequest, Inspect } from "./evidence.ts"
import { FileUnavailable } from "./files.ts"
import type { Trace } from "./reviewer.ts"
import { isProtected } from "./scope.ts"
import { isSecretPath } from "./secrets.ts"
import { appendJsonLine } from "./sidecar-core/json-files.ts"

const LOG_FILE = join(homedir(), ".opencode", "auto-mode", "log.jsonl")

interface FileRequest {
  step: number
  path: string
  status: "pending" | "ok" | "failed"
  reason?: FileUnavailable["reason"]
}

/** A model can put arbitrary text in a path. Only the current script can have an absolute name. */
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

export function appendLog(entry: Record<string, unknown>) {
  appendJsonLine(LOG_FILE, { time: new Date().toISOString(), ...entry })
}
