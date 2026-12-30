// Read trusted worker bindings and store report state on the host.
import { lstat, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const state = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "ocbox")
export const reportSource = "ocfleet.thread-report"
export const workerID = /^ocbox-[A-Za-z0-9]{8}$/
export const sessionID = /^ses_[A-Za-z0-9]+$/
export const activation = join(state, "reports-since")

export type Binding = { worker: string, session: string, owner: string, container: string }

export async function optional<T>(read: Promise<T>) {
  try {
    return await read
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export async function binding(worker: string): Promise<Binding | undefined> {
  if (!workerID.test(worker)) return
  const record = join(state, worker)
  if (!(await optional(lstat(record)))?.isDirectory()) return
  const files = await Promise.all(["metadata.json", "coordinator", "container"].map(async name => {
    const file = join(record, name)
    if ((await optional(lstat(file)))?.isFile()) return optional(readFile(file, "utf8"))
  }))
  const [metadata, owner, container] = files
  if (!metadata || !owner || !container) return
  const { worker: savedWorker, session } = JSON.parse(metadata)
  if (savedWorker !== worker || typeof session !== "string" || !sessionID.test(session) ||
      !sessionID.test(owner.trim()) || !/^[a-f0-9]{64}$/.test(container.trim())) return
  return { worker, session, owner: owner.trim(), container: container.trim() }
}

export function sameBinding(current: Binding | undefined, expected: Binding) {
  return current?.worker === expected.worker && current.owner === expected.owner &&
    current.session === expected.session && current.container === expected.container
}

export async function save(path: string, value: object) {
  await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 })
  await rename(`${path}.tmp`, path)
}
