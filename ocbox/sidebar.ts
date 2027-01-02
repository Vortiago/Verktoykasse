// The local TUI reads only the launcher's view of the current coordinator.
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { launcherPath, type ResolutionAction, type Target } from "./threads.ts"

const run = promisify(execFile)
// Each refresh starts Podman for every worker. Allow two refresh intervals for a slow read.
const refreshMs = 5_000
const readTimeoutMs = 2 * refreshMs

const activity = {
  busy: "Working", idle: "Idle", failed: "Failed", interrupted: "Interrupted",
  permission: "Waiting for permission", queued: "Queued", unknown: "Unknown",
}
const activityPriority: Record<keyof typeof activity, number> = {
  permission: 0, busy: 1, queued: 2, failed: 3, interrupted: 3, unknown: 3, idle: 4,
}
export const taskLabels = {
  pending: "Pending", in_progress: "In progress", waiting: "Waiting", blocked: "Blocked", completed: "Done",
}
type Task = { subject: string, status: keyof typeof taskLabels }
export type Worker = {
  worker: string
  session: string
  project: string
  model: string
  status: string
  activity: keyof typeof activity
  queued: number | null
  needsAnswer?: number
  resolvedAt: number | null
  title: string
  headline: string
  pitch: string
  measurements: string
  tasks: Task[]
}

function line(value: unknown) {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()
}

function parseActivity(value: unknown): Worker["activity"] {
  if (value === "succeeded") return "idle"
  if (typeof value !== "string" || !Object.hasOwn(activity, value)) return "unknown"
  return value as Worker["activity"]
}

function tasks(entries: unknown): Task[] {
  if (!Array.isArray(entries)) return []
  return entries.flatMap(entry => {
    const subject = line(entry?.subject)
    if (!subject || typeof entry.status !== "string" || !Object.hasOwn(taskLabels, entry.status)) return []
    return [{ subject, status: entry.status }]
  })
}

function measurements(results?: { scope?: unknown, columns?: unknown, rows?: unknown }) {
  if (!Array.isArray(results?.columns) || !Array.isArray(results.rows)) return ""
  const labels = results.columns.map(line)
  if (!labels.length || labels.includes("")) return ""
  const lines = [line(results.scope)]
  for (const row of results.rows) {
    if (!Array.isArray(row) || row.length !== labels.length + 1) continue
    const cells = row.map(line)
    if (cells.includes("")) continue
    lines.push([cells[0], ...labels.map((label, i) => `${label}: ${cells[i + 1]}`)].join(" · "))
  }
  return lines.filter(Boolean).join("\n")
}

export function parseWorkers(output: string): Worker[] {
  const workers: Worker[] = []
  for (const row of output.trim().split("\n")) {
    if (!row) continue
    let item
    try {
      item = JSON.parse(row)
    } catch {
      continue // A worker may disappear during a refresh.
    }
    if (typeof item?.worker !== "string" || !/^ocbox-[a-zA-Z0-9]{8}$/.test(item.worker)) continue
    if (typeof item.session !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(item.session)) continue
    workers.push({
      worker: item.worker, session: item.session, project: line(item.project), model: line(item.model),
      status: line(item.status) || "unknown",
      activity: parseActivity(item.activity),
      queued: Number.isSafeInteger(item.queued) && item.queued >= 0 ? item.queued : null,
      needsAnswer: Number.isSafeInteger(item.needsAnswer) && item.needsAnswer > 0 ? item.needsAnswer : undefined,
      resolvedAt: Number.isSafeInteger(item.resolvedAt) && item.resolvedAt >= 0 ? item.resolvedAt : null,
      title: line(item.title),
      headline: line(item.headline),
      pitch: typeof item.pitch === "string" ? item.pitch.split("\n").map(line).join("\n") : "",
      measurements: measurements(item.results),
      tasks: tasks(item.tasks),
    })
  }
  return workers
}

export function threadTitle(worker: Worker) {
  if (worker.title && worker.title !== worker.worker) return worker.title
  if (worker.headline) return worker.headline
  for (const status of ["in_progress", "blocked", "waiting", "pending", "completed"]) {
    const task = worker.tasks.find(item => item.status === status)
    if (task) return task.subject
  }
  const parts = worker.project.split(/[\\/]+/).filter(part => part && part !== "." && part !== "..")
  if (parts.at(-1)?.toLowerCase() === "main") parts.pop()
  return parts.at(-1) || "Thread"
}

function isActive(worker: Worker) {
  return activityPriority[worker.activity] <= activityPriority.queued || (worker.queued ?? 0) > 0
}

export function isResolved(worker: Worker) {
  return worker.resolvedAt !== null && !isActive(worker)
}

export function resolutionAction(worker: Worker): ResolutionAction | undefined {
  if (isActive(worker)) return
  if (worker.resolvedAt !== null) return "reopen"
  if (worker.status === "running" && worker.activity !== "unknown") return "resolve"
}

export function workerKey(target: Target) { return `${target.worker}/${target.session}` }

export function orderedWorkers(workers: readonly Worker[]) {
  const priority = (worker: Worker) => (worker.queued ?? 0) > 0
    ? Math.min(activityPriority[worker.activity], activityPriority.queued) : activityPriority[worker.activity]
  return workers.toSorted((a, b) => Number(isResolved(a)) - Number(isResolved(b)) ||
    priority(a) - priority(b) || workerKey(a).localeCompare(workerKey(b)))
}

export function sidebarWorkers(workers: readonly Worker[]) {
  return orderedWorkers(workers.filter(worker => !isResolved(worker)))
}

export function matchingWorkers(workers: readonly Worker[], filter: string) {
  const term = filter.trim().toLowerCase()
  return workers.filter(worker => [threadTitle(worker), worker.worker, progress(worker),
    worker.needsAnswer ? "Needs your answer" : ""].some(text => text.toLowerCase().includes(term)))
}

export function progress(worker: Worker) {
  if (isResolved(worker)) {
    if (worker.activity === "failed" || worker.activity === "interrupted") return `Resolved · ${activity[worker.activity]}`
    return "Resolved"
  }
  if (worker.status !== "running") return `Container ${worker.status}`
  const parts = [activity[worker.activity]]
  if (worker.queued) parts.push(worker.activity === "queued" ? String(worker.queued) : `${worker.queued} queued`)
  if (!worker.tasks.length) return parts.join(" · ")
  const done = worker.tasks.filter(task => task.status === "completed").length
  parts.push(`${done}/${worker.tasks.length}`)
  if (worker.tasks.some(task => task.status === "blocked")) parts.push("blocked")
  else if (worker.tasks.some(task => task.status === "waiting")) parts.push("waiting")
  return parts.join(" · ")
}

export async function readWorkers(sessionID: string, signal: AbortSignal) {
  const env = { ...process.env, OPENCODE_SESSION_ID: sessionID }
  const { stdout } = await run("bash", [launcherPath, "monitor", sessionID], { env, signal, timeout: readTimeoutMs })
  return parseWorkers(stdout)
}

export function watchWorkers(
  sessionID: string,
  show: (workers: Worker[] | undefined) => void,
  read = readWorkers,
) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  async function refresh() {
    const workers = await read(sessionID, controller.signal).catch(() => undefined)
    if (controller.signal.aborted) return
    show(workers)
    timer = setTimeout(refresh, refreshMs)
  }
  void refresh()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
