// Checks run beside the coding model. Only a later request in the same turn can consume advice.
import { isDeepStrictEqual } from "node:util"
import type { SessionMessageInfo } from "@opencode/client"
import { assess, prompt } from "../jobs/scope/review.ts"
import { runRequest } from "../sidecar-core/request.ts"
import { collect, newHistory } from "./evidence.ts"

// Avoid short tasks and bursts of calls on a shared model. A slow check loses relevance as work advances.
const STEPS_PER_CHECK = 6
const MIN_INTERVAL_MS = 60_000
const TIMEOUT_MS = 3 * MIN_INTERVAL_MS
const MAX_LAG = 2 * STEPS_PER_CHECK
const COOLDOWN_MS = 5 * MIN_INTERVAL_MS
const REPEAT_MS = 30 * MIN_INTERVAL_MS
const MAX_SESSIONS = 128

interface Host {
  read(sessionID: string, signal: AbortSignal): Promise<readonly SessionMessageInfo[] | undefined>
  generate(prompt: string, signal: AbortSignal): Promise<string>
  updated(sessionID: string): void
  signal: AbortSignal
}

interface Turn {
  agent: string
  controller: AbortController
  steps: number
  lastCheck: number
  lastWork?: string[]
  reading?: boolean
  pending?: { step: number; advice: NonNullable<ReturnType<typeof assess>> }
}

interface Session {
  history: ReturnType<typeof newHistory>
  turn?: Turn
  checks: number
  nudges: number
  lastSent: number
  sent: Map<string, number>
  problem?: boolean
  busy?: boolean
}

export function createMonitor(host: Host) {
  const sessions = new Map<string, Session>()

  function end(id: string) {
    const session = sessions.get(id)
    if (!session?.turn) return
    session.turn.controller.abort()
    delete session.turn
    delete session.busy
    host.updated(id)
  }

  function forget(id: string) {
    end(id)
    sessions.delete(id)
  }

  function follow(id: string) {
    const session = sessions.get(id) ?? {
      history: newHistory(), checks: 0, nudges: 0, lastSent: -Infinity, sent: new Map<string, number>(),
    }
    sessions.delete(id)
    if (sessions.size >= MAX_SESSIONS) forget(sessions.keys().next().value!)
    sessions.set(id, session)
    return session
  }

  async function inspect(id: string, session: Session, turn: Turn) {
    const lifetime = turn.controller.signal
    const signal = AbortSignal.any([lifetime, host.signal, AbortSignal.timeout(TIMEOUT_MS)])
    const step = turn.steps
    turn.reading = true
    try {
      const messages = await runRequest(signal, () => host.read(id, signal))
      if (!messages || signal.aborted) return
      const evidence = collect(session.history, messages)
      // The first snapshot preserves the objective even when compaction precedes the first check.
      if (!step) {
        turn.lastWork = evidence.work
        return
      }
      if (!evidence.work.length || !evidence.requests.length || isDeepStrictEqual(evidence.work, turn.lastWork)) return
      session.busy = true
      turn.lastCheck = Date.now()
      host.updated(id)
      const reply = await runRequest(signal, () => host.generate(prompt(evidence), signal))
      signal.throwIfAborted()
      const advice = assess(reply, evidence)
      turn.lastWork = evidence.work
      session.checks++
      delete session.problem
      if (advice && Date.now() - (session.sent.get(advice.verdict) ?? -Infinity) >= REPEAT_MS) {
        turn.pending = { step, advice }
      }
    } catch {
      // Provider and parsing errors can contain private input. The footer reports only the failure.
      if (!host.signal.aborted && !lifetime.aborted) session.problem = true
    } finally {
      if (!host.signal.aborted && !lifetime.aborted) {
        delete turn.reading
        delete session.busy
        host.updated(id)
      }
    }
  }

  function next(id: string, agent: string) {
    if (host.signal.aborted) return
    if (agent === "plan") return end(id)
    const session = follow(id)
    if (session.turn?.agent !== agent) {
      end(id)
      session.turn = { agent, controller: new AbortController(), steps: 0, lastCheck: -Infinity }
      void inspect(id, session, session.turn)
      return
    }
    const turn = session.turn
    turn.steps++
    const pending = turn.pending
    delete turn.pending
    const now = Date.now()
    if (pending && turn.steps - pending.step <= MAX_LAG && now - turn.lastCheck < TIMEOUT_MS) {
      session.sent.set(pending.advice.verdict, now)
      session.lastSent = now
      session.nudges++
      host.updated(id)
      return pending.advice.text
    }
    if (turn.reading || turn.steps % STEPS_PER_CHECK) return
    if (now - turn.lastCheck < MIN_INTERVAL_MS || now - session.lastSent < COOLDOWN_MS) return
    void inspect(id, session, turn)
  }

  function status(id: string) {
    const session = sessions.get(id)
    const state = session?.busy ? "checking" : session?.problem ? "error" : "on"
    return { state, checks: session?.checks ?? 0, nudges: session?.nudges ?? 0 }
  }

  return { next, status, end, forget }
}
