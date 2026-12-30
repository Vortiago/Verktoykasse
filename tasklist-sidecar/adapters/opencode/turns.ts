// OpenCode reports activity through synchronous hooks and a separate event stream.
// A reminder needs an idle hook and a successful end to the same turn.
import type { OpenCodeEvent } from "@opencode/client"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { createSidecar, Host } from "../../sidecar-core/sidecar.js"
import { REMINDER_METADATA } from "./messages.ts"

export const TURN_EVENTS = [
  "session.execution.started",
  "session.inbox.enqueued",
  "session.inbox.cancelled",
  "session.inbox.delivered",
  "session.shell.started",
  "session.compaction.started",
  "session.step.started",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
] as const

type TurnEvent = Extract<OpenCodeEvent, { type: (typeof TURN_EVENTS)[number] }>
type Sidecar = ReturnType<typeof createSidecar>
type Idle = { observedAt: number, idleAt?: number }

export async function followTurns(ctx: Context, signal: AbortSignal) {
  const idle = new Map<string, Idle>()
  const inbox = new Map<string, Set<string>>()
  const execution = new Map<string, "model" | "compaction">()
  const pending = new Map<string, Promise<void>>()
  const starts = new Set<Promise<void>>()

  await ctx.session.hook("experimental.idle", ({ sessionID, background }) => {
    if (background.length) idle.delete(sessionID)
    else idle.set(sessionID, { observedAt: Date.now() })
  })
  // The step event can reach the subscriber after the idle hook for that step.
  await ctx.session.hook("experimental.step", ({ sessionID }) => { idle.delete(sessionID) })
  await ctx.session.hook("prompt", ({ sessionID, metadata }) => {
    if (metadata?.source !== REMINDER_METADATA.source) idle.delete(sessionID)
  })

  // Delivery events can lag behind the hook. Keep the observation until the inbox catches up.
  function idleWithoutInput(sessionID: string) {
    return inbox.has(sessionID) ? undefined : idle.get(sessionID)
  }

  function invalidate(sessionID: string, created: number) {
    const observation = idle.get(sessionID)
    if (observation && created >= observation.observedAt) idle.delete(sessionID)
  }

  const host: Pick<Host, "canRemind" | "remind"> = {
    async canRemind(sessionID) {
      const observation = idleWithoutInput(sessionID)
      if (observation?.idleAt === undefined) return false
      // Until a starting session identifies its parent, it could be this session's subagent.
      if (starts.size) {
        await Promise.all(starts)
        if (idleWithoutInput(sessionID) !== observation) return false
      }
      const { agent, outcome, time } = await ctx.session.get({ sessionID })
      return idleWithoutInput(sessionID) === observation && agent !== "plan" && outcome === "succeeded" &&
        time.archived === undefined && time.idle === observation.idleAt && time.idle >= (time.busy ?? 0)
    },
    async remind(sessionID, text) {
      if (starts.size || idleWithoutInput(sessionID)?.idleAt === undefined) return false
      await ctx.session.prompt({ sessionID, text, metadata: REMINDER_METADATA, delivery: "queue" })
      return true
    },
  }

  /** Returns true when the event also changes the session tree. */
  function accept(sidecar: Sidecar, event: TurnEvent): boolean {
    const { sessionID } = event.data
    switch (event.type) {
      // A manual compaction has its own execution. A model step on either side still needs a final look.
      case "session.compaction.started":
        if (event.data.reason === "manual" && !execution.has(sessionID)) execution.set(sessionID, "compaction")
        return false
      case "session.step.started":
        execution.set(sessionID, "model")
        return false
      case "session.step.ended":
        execution.set(sessionID, "model")
        if (event.data.finish !== "tool-calls") return true
        break
      case "session.execution.started":
        execution.delete(sessionID)
        break
      // The idle hook belongs to this same ending, so it stays valid.
      case "session.execution.succeeded":
        if (!endedCompaction(sessionID)) schedule(sidecar, event)
        return true
    }
    invalidate(sessionID, event.created)
    switch (event.type) {
      case "session.execution.interrupted":
      case "session.execution.failed":
        if (endedCompaction(sessionID)) return true
        break
      case "session.inbox.enqueued":
        inbox.set(sessionID, (inbox.get(sessionID) ?? new Set<string>()).add(event.data.inboxID))
        return false
      case "session.inbox.cancelled":
        leaveInbox(sessionID, event.data.inboxID)
        return false
      case "session.inbox.delivered":
        leaveInbox(sessionID, event.data.inboxID)
        break
      case "session.shell.started":
        return false
    }
    schedule(sidecar, event)
    return true
  }

  /** Ends the execution, and tells whether it was only a manual compaction. */
  function endedCompaction(sessionID: string) {
    const kind = execution.get(sessionID)
    execution.delete(sessionID)
    return kind === "compaction"
  }

  function leaveInbox(sessionID: string, inboxID: string) {
    const queued = inbox.get(sessionID)
    if (queued?.delete(inboxID) && !queued.size) inbox.delete(sessionID)
  }

  /** Keeps the order of turns per session without holding up activity in the event stream. */
  function schedule(sidecar: Sidecar, event: TurnEvent) {
    const { sessionID } = event.data
    const observation = event.type === "session.execution.succeeded" ? idle.get(sessionID) : undefined
    const previous = pending.get(sessionID) ?? Promise.resolve()
    const turn = previous.then(() => dispatch(sidecar, event, observation)).finally(() => {
      if (pending.get(sessionID) === turn) pending.delete(sessionID)
      starts.delete(turn)
    })
    pending.set(sessionID, turn)
    if (event.type === "session.execution.started") starts.add(turn)
  }

  async function dispatch(sidecar: Sidecar, { type, created, data }: TurnEvent, observation?: Idle) {
    const { sessionID } = data
    if (signal.aborted || !pending.has(sessionID)) return
    let session
    try {
      session = await ctx.session.get({ sessionID })
    } catch {
      idle.delete(sessionID)
      return // The session was deleted after the event.
    }
    if (signal.aborted || !pending.has(sessionID)) return
    if (session.parentID) {
      idle.delete(sessionID)
      if (type === "session.execution.started") invalidate(session.parentID, created)
      return
    }
    if (session.location.directory !== ctx.location.directory) return
    switch (type) {
      case "session.execution.started":
        return sidecar.turnStarted(sessionID)
      case "session.inbox.delivered":
        return void sidecar.promptDelivered(sessionID, data.inboxID)
      case "session.step.ended":
        return void sidecar.stepEnded(sessionID)
      case "session.execution.succeeded": {
        const { time, agent } = session
        const current = idleWithoutInput(sessionID)
        // A later hook can run while this event waits for its session lookup.
        if (current && (current !== observation || current.observedAt > created)) return
        if (current && agent !== "plan" && time.idle !== undefined && current.observedAt <= time.idle && time.idle <= created) {
          current.idleAt = time.idle
        }
        return void sidecar.turnEnded(sessionID)
      }
      case "session.execution.interrupted":
      case "session.execution.failed":
        return void sidecar.turnStopped(sessionID)
    }
  }

  function forget(sessionID: string) {
    idle.delete(sessionID)
    inbox.delete(sessionID)
    execution.delete(sessionID)
    pending.delete(sessionID)
  }

  return { host, accept, forget, invalidate }
}
