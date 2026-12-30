// The two sidebar actions share the session's saved list. Sending never waits for a model review.
import type { Context } from "@opencode/plugin/promise/plugin"
import { statusRequest } from "../jobs/tasklist/prompt.js"
import type { Task } from "../jobs/tasklist/tasks.js"
import { runRequest } from "../sidecar-core/request.ts"
import { isOwnRootSession } from "../sidecar-core/session.ts"
import { REMINDER_METADATA } from "./messages.ts"

interface Actions {
  signal: AbortSignal
  tasksOf(sessionID: string): readonly Task[]
  refresh(sessionID: string): Promise<void>
  invalidate(sessionID: string, created: number): void
  updated(sessionID: string): void
}

interface Pending {
  controller: AbortController
  starting?: Promise<void>
  refreshing?: Promise<void>
  sending?: Promise<{ count: number }>
}

export function taskActions(ctx: Context, actions: Actions) {
  const pending = new Map<string, Pending>()

  function session(sessionID: string) {
    let entry = pending.get(sessionID)
    if (!entry) {
      entry = { controller: new AbortController() }
      pending.set(sessionID, entry)
    }
    return entry
  }

  function release(sessionID: string, entry: Pending) {
    if (entry.starting || entry.refreshing || entry.sending) return
    if (pending.get(sessionID) === entry) pending.delete(sessionID)
  }

  async function follows(sessionID: string, signal: AbortSignal) {
    const info = await runRequest(signal, () => ctx.session.get({ sessionID }, { signal })).catch(error => {
      if (!signal.aborted) throw error
    })
    if (!info || signal.aborted) return false
    // The in-process location also identifies workspaces that share a directory.
    const location: { directory: string, workspaceID?: string } = info.location
    return location.workspaceID === ctx.location.workspaceID && isOwnRootSession(info, ctx.location.directory)
  }

  // The RPC ends when the review starts. The sidebar follows its progress through updated events.
  async function startReview(sessionID: string, entry: Pending, signal: AbortSignal) {
    if (!(await follows(sessionID, signal)) || signal.aborted) return
    entry.refreshing = actions.refresh(sessionID)
    actions.updated(sessionID)
    void entry.refreshing.finally(() => {
      entry.refreshing = undefined
      release(sessionID, entry)
      if (!entry.controller.signal.aborted) actions.updated(sessionID)
    }).catch(() => console.error("tasklist-sidecar: could not finish the review"))
  }

  async function send(sessionID: string, signal: AbortSignal) {
    if (!(await follows(sessionID, signal)) || signal.aborted) return { count: 0 }
    const request = statusRequest(actions.tasksOf(sessionID))
    if (!request) return { count: 0 }
    actions.invalidate(sessionID, Date.now())
    await runRequest(signal, () => ctx.session.prompt({
      sessionID, text: request.text, metadata: REMINDER_METADATA, delivery: "queue",
    }, { signal }))
    return { count: request.count }
  }

  return {
    refreshing: (sessionID: string) => Boolean(pending.get(sessionID)?.refreshing),
    async refresh(input: unknown, caller: { signal: AbortSignal }) {
      const { sessionID } = input as { sessionID: string }
      const entry = session(sessionID)
      if (entry.refreshing) return {}
      const signal = AbortSignal.any([actions.signal, entry.controller.signal, caller.signal])
      entry.starting ??= startReview(sessionID, entry, signal).finally(() => {
        entry.starting = undefined
        release(sessionID, entry)
      })
      await entry.starting
      return {}
    },
    async sendOpen(input: unknown, caller: { signal: AbortSignal }) {
      const { sessionID } = input as { sessionID: string }
      const entry = session(sessionID)
      const signal = AbortSignal.any([actions.signal, entry.controller.signal, caller.signal])
      entry.sending ??= send(sessionID, signal).finally(() => {
        entry.sending = undefined
        release(sessionID, entry)
      })
      return entry.sending
    },
    forget(sessionID: string) {
      const entry = pending.get(sessionID)
      pending.delete(sessionID)
      entry?.controller.abort()
      if (entry?.refreshing) actions.updated(sessionID)
    },
  }
}
