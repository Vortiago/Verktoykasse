// One small file per root session, with its state and its subagents as a tree. A dashboard reads the
// files, so it needs no access to OpenCode itself.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SessionInfo } from "@opencode/client"

interface Source {
  /** Where the files go. */
  directory: string
  /** Only sessions whose root is in this directory get a file. */
  location: string
  now: () => number
  /** Rejects when the session does not exist. */
  get: (sessionID: string) => Promise<SessionInfo>
  children: (sessionID: string) => Promise<readonly SessionInfo[]>
  roots: () => Promise<readonly SessionInfo[]>
}

export function createSessionTree({ directory, location, now, get, children, roots }: Source) {
  mkdirSync(directory, { recursive: true })
  const pathFor = (sessionID: string) => join(directory, `${sessionID.replace(/[^\w.-]/g, "_")}.json`)
  const remove = (sessionID: string) => rmSync(pathFor(sessionID), { force: true })

  async function findRoot(sessionID: string): Promise<SessionInfo> {
    const session = await get(sessionID)
    return session.parentID ? findRoot(session.parentID) : session
  }

  async function write(root: SessionInfo): Promise<void> {
    if (root.location.directory !== location) return
    if (root.time.archived !== undefined) return remove(root.id)
    const node = await describe(root)
    const file = { ...node, directory: root.location.directory, viewedAt: root.time.viewed ?? null, updatedAt: now() }
    // A rename never shows a reader half a file. The random part keeps two writers apart.
    const temporary = `${pathFor(root.id)}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(temporary, `${JSON.stringify(file)}\n`)
    renameSync(temporary, pathFor(root.id))
  }

  async function describe(session: SessionInfo): Promise<object> {
    const found = [...(await children(session.id))].sort((a, b) => a.time.created - b.time.created)
    return { ...stateOf(session), subagents: await Promise.all(found.map(describe)) }
  }

  async function refresh(sessionID: string): Promise<void> {
    let root
    try {
      root = await findRoot(sessionID)
    } catch {
      return remove(sessionID) // The session is gone.
    }
    await write(root)
  }

  function listFiles(): { id: string; directory: string }[] {
    const names = readdirSync(directory).filter((name) => name.endsWith(".json"))
    return names.map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")))
  }

  async function isGone(sessionID: string): Promise<boolean> {
    try {
      return (await get(sessionID)).time.archived !== undefined
    } catch {
      return true
    }
  }

  // One at a time: a slow refresh that ended last would put an old state over a new one.
  let last: Promise<void> = Promise.resolve()
  function inTurn(step: () => Promise<void>): Promise<void> {
    const result = last.then(step)
    last = result.catch(() => {}) // The caller gets the error.
    return result
  }

  return {
    /** Call it for any session, root or subagent, after anything about it changed. */
    refresh: (sessionID: string) => inTurn(() => refresh(sessionID)),
    refreshAll: () =>
      inTurn(async () => {
        for (const root of await roots()) await write(root)
      }),
    /**
     * Another OpenCode server can delete a session, and its events do not arrive here. The other
     * files keep their `updatedAt`, because a run on a server that died must grow old.
     */
    prune: () =>
      inTurn(async () => {
        for (const file of listFiles()) {
          if (file.directory === location && (await isGone(file.id))) remove(file.id)
        }
      }),
  }
}

function stateOf({ id, title, agent, model, outcome, time }: SessionInfo) {
  const isBusy = time.busy !== undefined && time.busy > (time.idle ?? 0)
  return {
    id,
    title: title ?? null,
    agent: agent ?? null,
    model: model ? `${model.providerID}/${model.id}` : null,
    startedAt: time.created,
    busySince: isBusy ? time.busy : null,
    idleSince: isBusy ? null : (time.idle ?? time.updated),
    outcome: isBusy ? null : (outcome ?? null),
  }
}
