import { pullRequestRef } from "../jobs/pullrequests.ts"
import type { GitHubEvent, PullRequest, ReadPullRequest } from "./github.ts"

interface Entry {
  pullRequest?: PullRequest
  notified: string[]
  pending: GitHubEvent[]
}

export type TrackedPullRequests = Record<string, Entry>

interface MonitorHost {
  load(sessionID: string): TrackedPullRequests | Promise<TrackedPullRequests>
  /** Applies the change to the newest saved value, because links can arrive during a poll. */
  change(sessionID: string, change: (requests: TrackedPullRequests) => TrackedPullRequests): Promise<unknown>
  notify(sessionID: string, text: string, signal: AbortSignal): Promise<boolean>
  update(sessionID: string, changed: boolean, problem?: string): void
  read: ReadPullRequest
}

const READ_PROBLEM = "Some GitHub data could not be read. Check gh access."
const NOTIFY_PROBLEM = "Could not notify this session. The update will be retried."

/** The same object if every link is already tracked. */
export function withPullRequests(requests: TrackedPullRequests, urls: string[]) {
  const added = urls.filter(url => pullRequestRef(url)?.url === url && !requests[url])
  if (!added.length) return requests
  return { ...requests, ...Object.fromEntries(added.map((url): [string, Entry] => [url, { notified: [], pending: [] }])) }
}

export function createMonitor({ load, change, notify, update, read }: MonitorHost, signal: AbortSignal) {
  const active = new Map<string, { controller: AbortController; work: Promise<void> }>()

  function poll(sessionID: string) {
    const current = active.get(sessionID)
    if (current) return current.work
    const controller = new AbortController()
    const stop = AbortSignal.any([signal, controller.signal])
    const work = pollSession(sessionID, stop).finally(() => {
      if (active.get(sessionID)?.controller === controller) active.delete(sessionID)
    })
    active.set(sessionID, { controller, work })
    return work
  }

  async function pollSession(sessionID: string, stop: AbortSignal) {
    const requests = Object.entries(await load(sessionID))
    if (!requests.length) return
    let problem: string | undefined
    let changed = false
    for (const [url, before] of requests) {
      if (stop.aborted) return
      // A merged pull request is final. Only its last notice can still be waiting.
      if (before.pullRequest?.state === "merged" && !before.pending.length) continue
      let observed
      try {
        observed = await read(url, stop)
        if (observed.incomplete) problem ??= READ_PROBLEM
      } catch {
        problem ??= READ_PROBLEM
      }
      if (stop.aborted) return
      const entry = collect(before, observed)
      // A check can recover or disappear before the next read. Save its pending notice first.
      if (!isSame(entry, before)) await change(sessionID, saved => ({ ...saved, [url]: entry }))
      changed ||= !isSame(entry.pullRequest, before.pullRequest)
      if (!entry.pending.length) continue
      if (stop.aborted) return
      try {
        if (!await notify(sessionID, notice(url, entry.pending), stop) || stop.aborted) continue
      } catch {
        problem ??= NOTIFY_PROBLEM
        continue
      }
      const notified = [...entry.notified, ...entry.pending.map(event => event.id)]
      await change(sessionID, saved => ({ ...saved, [url]: { ...entry, pending: [], notified } }))
    }
    if (!stop.aborted) update(sessionID, changed, problem)
  }

  return {
    poll,
    forget(sessionID: string) {
      active.get(sessionID)?.controller.abort()
      active.delete(sessionID)
    },
  }
}

const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other)

function collect(before: Entry, observed?: Awaited<ReturnType<ReadPullRequest>>): Entry {
  if (!observed) return before
  const notified = new Set(before.notified)
  const pending = new Map(before.pending.map(event => [event.id, event]))
  for (const event of observed.events) {
    if (!notified.has(event.id)) pending.set(event.id, event)
  }
  return { pullRequest: observed.pullRequest, notified: before.notified, pending: [...pending.values()] }
}

function notice(url: string, events: GitHubEvent[]) {
  const reviews = events.filter(event => event.kind === "review").length
  const failures = events.length - reviews
  const lines = [`Automatic GitHub update for ${url}:`]
  if (reviews) lines.push(`- ${reviews} new review or discussion ${reviews === 1 ? "update" : "updates"}.`)
  if (failures) lines.push(`- ${failures} new failing CI ${failures === 1 ? "check" : "checks"}.`)
  return lines.join("\n")
}
