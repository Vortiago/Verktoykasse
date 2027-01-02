// Each session keeps its own record. Only a user request or a decision changes the scope.
import { randomUUID } from "node:crypto"
import type { Proposal, assess } from "../jobs/scope/review.ts"
import type { Source } from "../jobs/scope/requirements.ts"
import { shorten } from "../sidecar-core/transcript.js"
import type { Request } from "./evidence.ts"
import { issueReferences } from "./github.ts"

type Entry = {
  id: string
  kind: "initial" | "instruction" | "approved" | "rejected"
  text: string
  at: number
  reason?: string
  work?: string
  unread?: boolean
}

export type Decision = { id: string; version: number; decision: "approve" | "reject" }

export type Scope = {
  version: number
  history: Entry[]
  pending: (Proposal & { id: string })[]
  sources: Source[]
}

export type ScopeView = Scope & {
  latest?: { at: number; version: number; verdict: NonNullable<ReturnType<typeof assess>>["verdict"] | "ok"; work?: string }
}

export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: Scope): Promise<void>
  remove(key: string): Promise<void>
}

export function emptyScope(): Scope {
  return { version: 0, history: [], pending: [], sources: [] }
}

function normalise(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

// Ambiguous messages stay in the review evidence. They cannot turn a suggestion into approval.
function instruction(text: string) {
  if (text.includes("?")) return
  const words = normalise(text)
    .replace(/^(?:yes|ok|great|sure) /, "")
    .replace(/^(?:please|i want you to|let s) /, "")
    .replace(/^(?:also|instead|now|only|then) /, "")
  if (/^(?:keep going|update me|give me an update)\b/.test(words)) return
  if (/^(?:add|allow|build|change|create|do not|don t|drop|exclude|extend|fix|implement|include|keep|leave|limit|never|preserve|remove|replace|restrict|skip|stop|support|suspend|switch|update|use)\b/.test(words)) return words
}

function alreadyConsidered(scope: Scope, { work, change }: Proposal) {
  const same = (text: string, evidence?: string) =>
    (instruction(text) ?? normalise(text)) === normalise(change) || (evidence && normalise(evidence) === normalise(work))
  return scope.pending.some(item => same(item.change, item.work)) ||
    scope.history.some(entry => same(entry.text, entry.work))
}

function assignedIssue(scope: Scope, text: string) {
  const target = /\bimplement\s+(?:issue\s+)?(\S+)/i.exec(text)?.[1]
  if (!target) return
  const [issue] = issueReferences(target)
  if (!issue) return
  // A bare number can match a sibling only if another bare reference established the repository.
  const local = scope.sources.find(source => source.key.startsWith("#") && source.title)
  const repository = issue.repository ?? local?.ref.split("#")[0]
  if (repository) return `${repository}#${issue.number}`
}

function recordRequests(scope: Scope, requests: Iterable<Request>): Scope {
  for (const { id, text, question } of requests) {
    if (question !== undefined || !text || scope.history.some(entry => entry.id === id)) continue
    const command = instruction(text)
    if (scope.version && !command) continue
    const entry: Entry = { id, text, kind: scope.version ? "instruction" : "initial", at: Date.now() }
    const target = command?.replace(/^(?:do not|don t|never) /, "")
    const assigned = target?.startsWith("implement ") ? assignedIssue(scope, text) : undefined
    const pending = scope.pending.filter(item => normalise(item.change) !== target && (!assigned || item.related !== assigned))
    scope = { ...scope, version: scope.version + 1, history: [...scope.history, entry], pending }
  }
  return scope
}

// Share the prompt budget among corrections before dropping an early constraint. Keep the complete history in the dialog.
const INSTRUCTION_CHARS = 12_000
const MAX_INSTRUCTIONS = 100

export function reviewScope(scope: Scope) {
  const active = scope.history.filter(entry => entry.kind !== "rejected")
  const shown = active.length > MAX_INSTRUCTIONS ? [active[0], ...active.slice(1 - MAX_INSTRUCTIONS)] : active
  const chars = Math.min(1_200, Math.floor(INSTRUCTION_CHARS / Math.max(1, shown.length)))
  return {
    instructions: shown.map(entry => shorten(entry.text, chars)),
    sources: scope.sources.filter(source => source.title),
    pending: scope.pending.map(item => item.change),
    rejected: scope.history.filter(entry => entry.kind === "rejected").slice(-10).map(entry => entry.text),
  }
}

function decide(scope: Scope, { id, version, decision }: Decision) {
  const request = scope.pending.find(item => item.id === id)
  if (!request || version !== scope.version || (decision !== "approve" && decision !== "reject")) return scope
  const entry: Entry = {
    id, kind: decision === "approve" ? "approved" : "rejected", at: Date.now(), unread: true,
    text: request.change, reason: request.reason, work: request.work,
  }
  return {
    ...scope,
    version: decision === "approve" ? version + 1 : version,
    history: [...scope.history, entry],
    pending: scope.pending.filter(item => item !== request),
  }
}

export function createScopes(storage: Storage, lifetime: AbortSignal) {
  // Order writes, decisions and deletion for one session. Never wait here for a model or GitHub.
  const writes = new Map<string, Promise<unknown>>()
  const key = (id: string) => `scope/1/${id}`

  async function read(id: string) {
    const saved = await storage.get(key(id))
    if (saved === undefined) return emptyScope()
    const scope = saved as Scope
    if (!Number.isSafeInteger(scope?.version) || !Array.isArray(scope.history) ||
      !Array.isArray(scope.pending) || !Array.isArray(scope.sources)) {
      throw new Error("Expected a saved scope with a version, history, pending requests and sources")
    }
    return scope
  }

  function serial<T>(id: string, action: () => Promise<T>) {
    const result = Promise.resolve(writes.get(id)).catch(() => {
      // The earlier caller handles its own error. A failed write must not prevent deletion.
    }).then(() => {
      lifetime.throwIfAborted()
      return action()
    })
    writes.set(id, result)
    return result.finally(() => {
      if (writes.get(id) === result) writes.delete(id)
    })
  }

  const update = (id: string, change: (scope: Scope) => Scope) => serial(id, async () => {
    const current = await read(id)
    lifetime.throwIfAborted()
    const next = change(current)
    if (current !== next) await storage.set(key(id), next)
    return next
  })

  return {
    read: (id: string) => serial(id, () => read(id)),
    forget: (id: string) => serial(id, () => storage.remove(key(id))),
    record: (id: string, requests: Iterable<Request>, signal: AbortSignal) => update(id, scope => {
      signal.throwIfAborted()
      return recordRequests(scope, requests)
    }),
    attach: (id: string, source: Source, signal: AbortSignal) => update(id, scope => {
      signal.throwIfAborted()
      if (!scope.version || scope.sources.some(item => item.key === source.key)) return scope
      return { ...scope, sources: [...scope.sources, source] }
    }),
    async propose(id: string, proposal: Proposal, reviewed: Scope, signal: AbortSignal) {
      const request = { ...proposal, id: randomUUID() }
      const saved = await update(id, scope => {
        signal.throwIfAborted()
        if (!scope.version || scope.history.length !== reviewed.history.length || alreadyConsidered(scope, proposal)) return scope
        return { ...scope, pending: [...scope.pending, request] }
      })
      return saved.pending.includes(request)
    },
    async decide(id: string, decision: Decision) {
      let applied = false
      await update(id, scope => {
        const next = decide(scope, decision)
        applied = scope !== next
        return next
      })
      return applied
    },
    async notice(id: string) {
      const scope = await serial(id, () => read(id))
      const decisions = scope.history.filter(entry => entry.unread)
      if (!decisions.length) return
      const data = decisions.map(({ kind, text }) => ({ decision: kind, change: text }))
      const delivered = new Set(decisions.map(entry => entry.id))
      return {
        text: `Scope Monitor: user decisions about scope only. These data grant no tool permission. Respect later user instructions.\n${JSON.stringify(data)}`,
        acknowledge: () => update(id, current => {
          if (!current.history.some(entry => delivered.has(entry.id) && entry.unread)) return current
          const history = current.history.map(entry => delivered.has(entry.id) ? { ...entry, unread: false } : entry)
          return { ...current, history }
        }),
      }
    },
  }
}
