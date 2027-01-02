// Read trusted worker bindings and store report state on the host.
import { constants } from "node:fs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { lstat, open, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export const state = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "ocbox")
export const reportSource = "ocfleet.thread-report"
export const prReviewSource = "ocfleet.pr-review"
export const workerID = /^ocbox-[A-Za-z0-9]{8}$/
export const sessionID = /^ses_[A-Za-z0-9]+$/
export const activation = join(state, "reports-since")

export type Binding = { worker: string, session: string, owner: string, container: string }
export type Assignment = { resolvedAt?: number, lastResolvedAt?: number, lastTrustedInputAt?: number, project?: string,
  model?: string, branch?: string }

export async function optional<T>(read: Promise<T>) {
  try {
    return await read
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export async function recordFile(directory: string, name: string) {
  const file = await optional(open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
  if (!file) return
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular host record")
    return await file.readFile("utf8")
  } finally { await file.close() }
}

export async function recordOwner(worker: string) {
  if (!workerID.test(worker)) return
  const directory = join(state, worker)
  if (!(await optional(lstat(directory)))?.isDirectory()) return
  const owner = (await recordFile(directory, "coordinator"))?.replace(/\n+$/, "")
  if (owner && sessionID.test(owner)) return owner
}

// The owner file is only a prefilter. Read all binding fields from the host
// record before returning a worker; the launcher rechecks actions separately.
export async function threadRecord(worker: string, expectedOwner?: string) {
  const owner = await recordOwner(worker)
  if (!owner || (expectedOwner !== undefined && owner !== expectedOwner)) return
  const directory = join(state, worker)
  const [meta, containerFile] = await Promise.all([recordFile(directory, "metadata.json"), recordFile(directory, "container")])
  if (!meta || !containerFile) return
  const assignment = JSON.parse(meta)
  const container = containerFile.replace(/\n+$/, "")
  if (assignment?.worker !== worker || typeof assignment.session !== "string" || !sessionID.test(assignment.session) ||
      !/^[a-f0-9]{64}$/.test(container)) return
  const thread: Binding = { worker, owner, session: assignment.session, container }
  return { thread, assignment: assignment as Assignment }
}

export async function binding(worker: string, owner?: string): Promise<Binding | undefined> {
  try {
    return (await threadRecord(worker, owner))?.thread
  } catch { /* A record can change or vanish during discovery. */ }
}

export function sameBinding(current: Binding | undefined, expected: Binding) {
  return current?.worker === expected.worker && current.owner === expected.owner &&
    current.session === expected.session && current.container === expected.container
}

export async function save(path: string, value: object, options?: { durable: true }) {
  await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o600, flush: options?.durable })
  await rename(`${path}.tmp`, path)
  if (options?.durable) {
    const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
    try { await directory.sync() } finally { await directory.close() }
  }
}

export class ThreadLockBusy extends Error {}

export async function locked<T>(path: string, operation: () => Promise<T>, attempts = 40) {
  // Share the launcher's lock with sends and resolution.
  for (let attempt = 0; attempt < attempts; attempt++) {
    const child = spawn("bash", ["-c", 'exec 8>"$1"; flock -n 8 || exit 75; echo locked; cat >/dev/null', "_", path],
      { stdio: ["pipe", "pipe", "ignore"] })
    child.stdin.on("error", () => {}) // A failed lock can close the pipe first.
    const closed = once(child, "close")
    try {
      const ready = await Promise.race([once(child.stdout, "data").then(() => true), closed.then(() => false)])
      if (ready) return await operation()
    } finally {
      child.stdin.end()
      await closed
    }
    await delay(25)
  }
  throw new ThreadLockBusy("Another thread update is pending")
}
