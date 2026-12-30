import { createHash } from "node:crypto"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../../sidecar-core/file-store.js"

const RECENT_MS = 15 * 60_000

export function recognitionRecovery(
  ctx: Context,
  directory: string,
  signal: AbortSignal,
  recover: (sessionID: string, since: number) => Promise<boolean>,
) {
  const store = createFileStore(directory)
  const key = createHash("sha256").update(ctx.location.directory).digest("hex")
  const pending = new Map<string, string[]>()
  const scanned = new Map<string, number>()
  let sweeping = false

  function resume() {
    // Load after taking over, so an older copy cannot still be writing the journal.
    for (const [id, ids] of Object.entries<string[]>(store.load(key)?.data ?? {})) pending.set(id, ids)
  }

  function remember(sessionID: string, ids: string[]) {
    const before = pending.get(sessionID) ?? []
    if (before.length === ids.length && before.every((id, index) => id === ids[index])) return
    if (ids.length) pending.set(sessionID, ids)
    else pending.delete(sessionID)
    try {
      store.save(key, { seen: [], data: Object.fromEntries(pending) })
    } catch (error) {
      if (before.length) pending.set(sessionID, before)
      else pending.delete(sessionID)
      throw error
    }
  }

  async function sweep() {
    if (sweeping || signal.aborted) return
    sweeping = true
    try {
      const since = Date.now() - RECENT_MS
      // These IDs were observed but not saved as seen. They can outlive the discovery window.
      const interrupted = new Set(pending.keys())
      for (const sessionID of interrupted) {
        if (signal.aborted) return
        await recover(sessionID, since)
      }
      for (const [id, updated] of scanned) {
        if (updated < since) scanned.delete(id)
      }

      let cursor: string | undefined
      do {
        // Omit parentID to include children; OpenCode orders the pages by time.updated.
        const page = await ctx.session.list({
          directory: ctx.location.directory, archived: false, order: "desc", cursor,
        }, { signal })
        for (const session of page.data) {
          if (signal.aborted || session.time.updated < since) return
          if (session.location.directory !== ctx.location.directory || session.time.archived !== undefined ||
              interrupted.has(session.id) || scanned.get(session.id) === session.time.updated) continue
          if (await recover(session.id, since)) scanned.set(session.id, session.time.updated)
        }
        cursor = page.cursor?.next ?? undefined
      } while (cursor && !signal.aborted)
    } finally {
      sweeping = false
    }
  }

  return {
    resume, remember, sweep,
    pending: (id: string) => pending.get(id) ?? [],
    retry: (id: string) => scanned.delete(id),
  }
}
