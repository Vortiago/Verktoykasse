import { isDeepStrictEqual } from "node:util"
import { pullRequestRef } from "../jobs/pullrequests.ts"
import { readPullRequest, type GitHubEvent, type PullRequest } from "./github.ts"

interface Entry {
  pullRequest?: PullRequest
  notified: string[]
  pending: GitHubEvent[]
}

export type TrackedPullRequests = Record<string, Entry>

interface MonitorHost {
  load(sessionID: string): TrackedPullRequests
  save(sessionID: string, requests: TrackedPullRequests): void
  notify(sessionID: string, text: string, signal: AbortSignal): Promise<boolean>
  update(sessionID: string, changed: boolean, problem?: string): void
  read?: typeof readPullRequest
}

const READ_PROBLEM = "Some GitHub data could not be read. Check gh access on the OpenCode server."
const NOTIFY_PROBLEM = "Could not notify this session. The update will be retried."

export function createMonitor({ load, save, notify, update, read = readPullRequest }: MonitorHost, signal: AbortSignal) {
  const active = new Map<string, { controller: AbortController; work: Promise<void> }>()

  function track(sessionID: string, urls: string[]) {
    const requests = load(sessionID)
    const added = urls.filter(url => pullRequestRef(url)?.url === url && !requests[url])
    if (!added.length || signal.aborted) return false
    for (const url of added) requests[url] = { notified: [], pending: [] }
    save(sessionID, requests)
    return true
  }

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
    const requests = Object.entries(load(sessionID))
    if (!requests.length) return
    let problem: string | undefined
    let changed = false
    for (const [url, before] of requests) {
      if (stop.aborted) return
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
      if (!isDeepStrictEqual(entry, before)) save(sessionID, { ...load(sessionID), [url]: entry })
      changed ||= !isDeepStrictEqual(entry.pullRequest, before.pullRequest)
      if (!entry.pending.length) continue
      try {
        if (!await notify(sessionID, notice(url, entry.pending), stop) || stop.aborted) continue
      } catch {
        problem ??= NOTIFY_PROBLEM
        continue
      }
      save(sessionID, {
        ...load(sessionID),
        [url]: { ...entry, pending: [], notified: [...entry.notified, ...entry.pending.map(event => event.id)] },
      })
    }
    if (!stop.aborted) update(sessionID, changed, problem)
  }

  return {
    track,
    poll,
    forget(sessionID: string) {
      active.get(sessionID)?.controller.abort()
      active.delete(sessionID)
    },
  }
}

function collect(before: Entry, observed?: Awaited<ReturnType<typeof readPullRequest>>): Entry {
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
