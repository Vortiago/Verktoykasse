// The local TUI reads only the launcher's view of the current coordinator.
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const launcher = fileURLToPath(new URL("./ocbox.sh", import.meta.url))
// Each refresh starts Podman for every worker. Allow two refresh intervals for a slow read.
const refreshMs = 5_000
const readTimeoutMs = 2 * refreshMs

const activity = {
  busy: "Working", idle: "Idle", succeeded: "Replied", failed: "Failed", interrupted: "Interrupted",
  permission: "Waiting for permission",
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
  activity: keyof typeof activity | "unknown"
  headline: string
  pitch: string
  measurements: string
  tasks: Task[]
}

function line(value: unknown) {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim()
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
      activity: typeof item.activity === "string" && Object.hasOwn(activity, item.activity) ? item.activity : "unknown",
      headline: line(item.headline),
      pitch: typeof item.pitch === "string" ? item.pitch.split("\n").map(line).join("\n") : "",
      measurements: measurements(item.results),
      tasks: tasks(item.tasks),
    })
  }
  return workers
}

export function progress(worker: Worker) {
  if (worker.status !== "running") return `Container ${worker.status}`
  const state = worker.activity === "unknown" ? "Container running" : activity[worker.activity]
  if (!worker.tasks.length) return state
  const done = worker.tasks.filter(task => task.status === "completed").length
  const parts = [state, `${done}/${worker.tasks.length}`]
  if (worker.tasks.some(task => task.status === "blocked")) parts.push("blocked")
  else if (worker.tasks.some(task => task.status === "waiting")) parts.push("waiting")
  return parts.join(" · ")
}

export async function readWorkers(sessionID: string, signal: AbortSignal) {
  const { stdout } = await run("bash", [launcher, "monitor", sessionID], { signal, timeout: readTimeoutMs })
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
