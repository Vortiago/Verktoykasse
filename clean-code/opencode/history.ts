// Only the current session can read its review summaries. Source and findings stay in memory.
import { createHash } from "node:crypto"
import { MAX_FINDINGS } from "./limits.ts"
import { cancellation, isResolution, plain, resolutionOf, type HistoryEntry, type Outcome, type RecheckCounts } from "./rpc.ts"

// Cap each session's storage and the number of rows in one dialog.
const MAX_ENTRIES = 20
const outcomes = new Set<Outcome>([
  "clean", "findings", "local", "partial", "invalid", "timeout", "failed", "cancelled",
  "baseline", "no-changes", "delivery-failed", "route-error", "resolved", "open", "unverified",
])

interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: HistoryEntry[]): Promise<void>
  remove(key: string): Promise<void>
}

// A reload can start a second writer before the first one finishes. Each write releases its key on completion.
const WRITES = Symbol.for("clean-code-review.history-writes")
const shared = globalThis as { [WRITES]?: Map<string, Promise<void>> }

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function parseCounts(state: Outcome, { resolved, open, unverified }: RecheckCounts) {
  if (!count(resolved) || !count(open) || !count(unverified)) return
  const total = resolved + open + unverified
  if (!total || total > MAX_FINDINGS) return
  const counts = { resolved, open, unverified }
  if (isResolution(state)) return resolutionOf(counts) === state ? counts : undefined
  if (["baseline", "failed", "route-error", "invalid", "timeout", "partial", "cancelled"].includes(state)) return counts
}

function parse(value: unknown): HistoryEntry | undefined {
  if (!value || typeof value !== "object") return
  const { finishedAt, durationMs, state, model, modelCalls, findingCount, tier, cancelReason,
    fileCount, addedLines, lookups, recheck } = value as Partial<HistoryEntry>
  if (!count(finishedAt) || !Number.isFinite(new Date(finishedAt).getTime()) || !count(durationMs)) return
  if (!state || !outcomes.has(state) || !count(modelCalls) || !count(findingCount)) return
  if (typeof model !== "string" || !model || plain(model) !== model) return
  const entry: HistoryEntry = { finishedAt, durationMs, state, model, modelCalls, findingCount }
  if (recheck !== undefined) {
    if (!recheck || findingCount) return
    entry.recheck = parseCounts(state, recheck)
    if (!entry.recheck) return
  } else if (isResolution(state)) return
  if (count(tier) && tier <= 2) entry.tier = tier
  if (state === "cancelled" && typeof cancelReason === "string" && Object.hasOwn(cancellation, cancelReason)) {
    entry.cancelReason = cancelReason
  }
  if (count(fileCount) && count(addedLines) && count(lookups)) Object.assign(entry, { fileCount, addedLines, lookups })
  return entry
}

export function reviewHistory(storage: Storage, location: { directory: string, workspaceID?: string }) {
  const writes = (shared[WRITES] ??= new Map())
  const unavailable = new Set<string>()

  function keyFor(sessionID: string) {
    const scope = JSON.stringify([location.directory, location.workspaceID, sessionID])
    return "history/v1/" + createHash("sha256").update(scope).digest("hex")
  }

  async function load(key: string) {
    const stored = await storage.get(key)
    if (!Array.isArray(stored)) return []
    return stored.slice(0, MAX_ENTRIES).map(parse).filter(entry => entry !== undefined)
  }

  // An absent entry deletes the session's history after earlier saves finish.
  function queue(key: string, entry?: HistoryEntry) {
    async function save() {
      if (!entry) return storage.remove(key)
      const entries = await load(key)
      await storage.set(key, [entry, ...entries].slice(0, MAX_ENTRIES))
    }
    const previous = writes.get(key) ?? Promise.resolve()
    const write = previous.then(async () => {
      unavailable.delete(key)
      try {
        await save()
      } catch {
        if (entry) unavailable.add(key)
        console.warn("clean-code-review: could not update review history")
      }
    }).finally(() => {
      if (writes.get(key) === write) writes.delete(key)
    })
    writes.set(key, write)
  }

  return {
    append(sessionID: string, entry: HistoryEntry) {
      const summary = parse(entry)
      if (summary) queue(keyFor(sessionID), summary)
    },
    remove(sessionID: string) {
      queue(keyFor(sessionID))
    },
    async read(sessionID: string): Promise<{ history: HistoryEntry[], historyUnavailable?: boolean }> {
      const key = keyFor(sessionID)
      await writes.get(key)
      try {
        const history = await load(key)
        return unavailable.has(key) ? { history, historyUnavailable: true } : { history }
      } catch {
        return { history: [], historyUnavailable: true }
      }
    },
  }
}
