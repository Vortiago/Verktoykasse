// Checks run beside the coding model. Only a later request in the same turn can consume advice.
import { isDeepStrictEqual } from "node:util"
import type { SessionMessageInfo } from "@opencode/client"
import { assess, prompt } from "../jobs/scope/review.ts"
import { runRequest } from "../sidecar-core/request.ts"
import { collect, newHistory } from "./evidence.ts"
import { createScopes, reviewScope, type Decision, type Scope, type ScopeView, type Storage } from "./scope.ts"
import { missingSources, readSource, type Sources } from "./sources.ts"

// Avoid short tasks and bursts of calls on a shared model. A slow check loses relevance as work advances.
const STEPS_PER_CHECK = 6
const MIN_INTERVAL_MS = 60_000
const TIMEOUT_MS = 3 * MIN_INTERVAL_MS
const MAX_LAG = 2 * STEPS_PER_CHECK
const COOLDOWN_MS = 5 * MIN_INTERVAL_MS
const REPEAT_MS = 30 * MIN_INTERVAL_MS
const MAX_SESSIONS = 128

interface Host extends Sources {
  storage: Storage
  eligible(sessionID: string, signal: AbortSignal): Promise<boolean>
  read(sessionID: string, signal: AbortSignal): Promise<readonly SessionMessageInfo[] | undefined>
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
  latest?: ScopeView["latest"]
  sourcing?: AbortController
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
  const scopes = createScopes(host.storage, host.signal)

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
    sessions.get(id)?.sourcing?.abort()
    sessions.delete(id)
    void scopes.forget(id).then(() => host.updated(id)).catch(() => {
      if (!host.signal.aborted) console.error("scope-monitor: could not remove the saved scope")
    })
  }

  function follow(id: string) {
    const session = sessions.get(id) ?? {
      history: newHistory(host.github ? "github" : "transcript"), checks: 0, nudges: 0, lastSent: -Infinity, sent: new Map<string, number>(),
    }
    sessions.delete(id)
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value!
      end(oldest)
      sessions.get(oldest)?.sourcing?.abort()
      sessions.delete(oldest)
    }
    sessions.set(id, session)
    return session
  }

  // A short turn can end while GitHub is responding. Keep the lookup until the session moves or closes.
  async function prepare(id: string, session: Session, scope: Scope) {
    let input = missingSources(scope, host)[0]
    if (!input || session.sourcing) return
    const controller = session.sourcing = new AbortController()
    const lifetime = AbortSignal.any([host.signal, controller.signal])
    host.updated(id)
    try {
      while (input) {
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT_MS)])
        const source = await readSource(input, host, signal)
        const current = await scopes.attach(id, source, lifetime)
        input = missingSources(current, host)[0]
        if (input) host.updated(id)
      }
    } catch {
      if (!lifetime.aborted) session.problem = true
    } finally {
      delete session.sourcing
      if (!lifetime.aborted) host.updated(id)
    }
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
      const scope = await scopes.record(id, session.history.requests.values(), signal)
      signal.throwIfAborted()
      evidence.scope = reviewScope(visibleScope(scope))
      const initial = evidence.scope.instructions[0]
      if (initial && !session.history.requests.has(scope.history[0].id)) evidence.requests.unshift({ text: initial })
      // The first snapshot preserves the objective even when compaction precedes the first check.
      if (!step) {
        turn.lastWork = evidence.work
        void prepare(id, session, scope)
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
      session.latest = {
        at: Date.now(), version: scope.version, verdict: advice?.verdict ?? "ok", ...(advice && { work: advice.work }),
      }
      delete session.problem
      if (advice?.proposal) {
        if (turn.steps - step >= MAX_LAG || Date.now() - turn.lastCheck >= TIMEOUT_MS) return
        if (!await scopes.propose(id, advice.proposal, scope, signal)) return
        signal.throwIfAborted()
      }
      if (advice && (advice.proposal || Date.now() - (session.sent.get(advice.verdict) ?? -Infinity) >= REPEAT_MS)) {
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
    if (turn.reading || session.sourcing || turn.steps % STEPS_PER_CHECK) return
    if (now - turn.lastCheck < MIN_INTERVAL_MS || now - session.lastSent < COOLDOWN_MS) return
    void inspect(id, session, turn)
  }

  function status(id: string) {
    const session = sessions.get(id)
    const state = session?.busy || session?.sourcing ? "checking" : session?.problem ? "error" : "on"
    return { state, checks: session?.checks ?? 0, nudges: session?.nudges ?? 0 }
  }

  async function decide(id: string, decision: Decision) {
    if (!await scopes.decide(id, decision)) return false
    // A check against an earlier version must never reach the next model call.
    end(id)
    host.updated(id)
    return true
  }

  async function outgoing(id: string, agent: string, append: (text: string) => void) {
    const starting = sessions.get(id)?.turn?.agent !== agent
    const advice = next(id, agent)
    const turn = sessions.get(id)?.turn
    if ((!starting && !advice) || !turn || host.signal.aborted) return
    const signal = AbortSignal.any([host.signal, turn.controller.signal, AbortSignal.timeout(1_000)])
    try {
      if (!await runRequest(signal, () => host.eligible(id, signal))) return
      if (signal.aborted) return
      if (advice) return append(advice)
      const notice = await runRequest(signal, () => scopes.notice(id))
      if (!notice || signal.aborted) return
      // A slow save must never consume a decision before it reaches the outgoing model request.
      append(notice.text)
      void notice.acknowledge().catch(() => {
        if (!host.signal.aborted) console.error("scope-monitor: could not acknowledge decisions")
      })
    } catch {
      // An unavailable store must not prevent a model request.
      if (!signal.aborted) console.error("scope-monitor: could not read decisions")
    }
  }

  function visibleScope(scope: Scope) {
    return host.github ? scope : { ...scope, sources: scope.sources.filter(source => source.key === "request") }
  }

  async function scope(id: string): Promise<ScopeView> {
    const saved = visibleScope(await scopes.read(id))
    const latest = sessions.get(id)?.latest
    return latest ? { ...saved, latest } : saved
  }

  return { next, outgoing, status, end, forget, scope, decide }
}
