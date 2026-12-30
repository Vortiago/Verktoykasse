// Read trusted worker bindings and store report state on the host.
import { execFile } from "node:child_process"
import { rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { launcherPath } from "../threads.ts"

const run = promisify(execFile)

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
  try {
    const env = { ...process.env, OPENCODE_SESSION_ID: "", OCBOX_SESSION: "" }
    const { stdout } = await run("bash", [launcherPath, "binding", worker], { env, timeout: 2_000, maxBuffer: 4096 })
    const thread: Binding = JSON.parse(stdout)
    if (thread.owner) return thread
  } catch {
    // A record can vanish during discovery.
  }
}

export function sameBinding(current: Binding | undefined, expected: Binding) {
  return current?.worker === expected.worker && current.owner === expected.owner &&
    current.session === expected.session && current.container === expected.container
}

export async function save(path: string, value: object) {
  await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 })
  await rename(`${path}.tmp`, path)
}
