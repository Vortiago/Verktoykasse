import { readPullRequest, type FailedCheck, type GitHubCommand, type GitHubEvent, type PullRequest } from "./github.ts"
import { readFailedSteps } from "./job-log.ts"

interface Entry {
  pullRequest: PullRequest
  notified: string[]
  pending: GitHubEvent[]
}

/** When a tool call ran. */
export interface CallTime {
  startedAt: number
  returnedAt: number
}

/** What is saved for one session. Every key is the URL of a pull request. */
export interface Followed {
  requests: Record<string, Entry>
  /** Links from tool results that GitHub has not dated yet. */
  candidates: Record<string, CallTime>
}

interface MonitorHost {
  load(sessionID: string): Followed | Promise<Followed>
  /** Applies the change to the newest saved value, because links can arrive during a poll. */
  change(sessionID: string, change: (followed: Followed) => Followed): Promise<unknown>
  /** Returns the path of a file that the main model can read. */
  saveFile(name: string, text: string): Promise<string>
  notify(sessionID: string, text: string, signal: AbortSignal): Promise<boolean>
  update(sessionID: string, changed: boolean, problem?: string): void | Promise<void>
  gh: GitHubCommand
}

export const POLL_MS = 60_000
export const NOTHING_FOLLOWED: Followed = { requests: {}, candidates: {} }
/** How far the clock of this machine and the one of GitHub can differ. */
const CLOCK_SLACK_MS = 60_000
const CANDIDATE_MS = 10 * 60_000
/** How many failing checks a notice names. */
const MAX_NAMED = 5
const READ_PROBLEM = "Some GitHub data could not be read. Check gh access."
const NOTIFY_PROBLEM = "Could not notify this session. The update will be retried."

export function createMonitor({ load, change, saveFile, notify, update, gh }: MonitorHost, signal: AbortSignal) {
  /** When GitHub says that a pull request was created. It never changes, so one answer serves every later call. */
  const created = new Map<string, number>()
  const active = new Map<string, { controller: AbortController; work: Promise<void> }>()

  const isCreatedBy = (url: string, { startedAt }: CallTime) => (created.get(url) ?? Infinity) >= startedAt - CLOCK_SLACK_MS

  async function read(url: string, stop: AbortSignal) {
    const observed = await readPullRequest(url, stop, gh).catch(() => undefined)
    if (observed) created.set(url, observed.createdAt)
    return observed
  }

  /** Follows the links that their tool call created. */
  async function found(sessionID: string, urls: string[], time: CallTime) {
    let isNew = false
    await change(sessionID, followed => {
      // A link that already waits keeps the time of its first call.
      const added = urls.filter(url => !followed.requests[url] && !followed.candidates[url] && isCreatedBy(url, time))
      isNew = added.length > 0
      if (!isNew) return followed
      return { ...followed, candidates: { ...followed.candidates, ...Object.fromEntries(added.map(url => [url, time])) } }
    })
    if (!isNew) return
    // A poll that runs can be past the candidates.
    await active.get(sessionID)?.work
    await poll(sessionID)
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
    const { requests, candidates } = await load(sessionID)
    if (stop.aborted || !Object.keys({ ...requests, ...candidates }).length) return
    let problem: string | undefined
    let changed = false

    for (const [url, time] of Object.entries(candidates)) {
      const observed = await read(url, stop)
      if (stop.aborted) return
      if (!observed && Date.now() - time.returnedAt < CANDIDATE_MS) continue
      const entry = observed && isCreatedBy(url, time) && collect({ pullRequest: observed.pullRequest, notified: [], pending: [] }, observed)
      await change(sessionID, followed => {
        const { [url]: _, ...others } = followed.candidates
        return { requests: entry ? { ...followed.requests, [url]: entry } : followed.requests, candidates: others }
      })
      if (!entry) continue
      changed = true
      if (observed.incomplete) problem ??= READ_PROBLEM
      if (stop.aborted) return
      problem = await sendPending(sessionID, url, entry, stop) ?? problem
    }

    for (const [url, before] of Object.entries(requests)) {
      if (stop.aborted) return
      // A merged pull request is final. Only its last notice can still be waiting.
      if (before.pullRequest.state === "merged" && !before.pending.length) continue
      const observed = await read(url, stop)
      if (stop.aborted) return
      if (!observed || observed.incomplete) problem ??= READ_PROBLEM
      const entry = observed ? collect(before, observed) : before
      // A check can recover or disappear before the next read. Save its pending notice first.
      if (!isSame(entry, before)) await save(sessionID, url, entry)
      changed ||= !isSame(entry.pullRequest, before.pullRequest)
      if (stop.aborted) return
      problem = await sendPending(sessionID, url, entry, stop) ?? problem
    }
    if (!stop.aborted) await update(sessionID, changed, problem)
  }

  const save = (sessionID: string, url: string, entry: Entry) =>
    change(sessionID, followed => ({ ...followed, requests: { ...followed.requests, [url]: entry } }))

  /** Returns the problem, if there is one. */
  async function sendPending(sessionID: string, url: string, entry: Entry, stop: AbortSignal) {
    if (!entry.pending.length) return
    const text = await notice(url, entry.pending, stop)
    if (stop.aborted) return
    try {
      if (!await notify(sessionID, text, stop) || stop.aborted) return
    } catch {
      return NOTIFY_PROBLEM
    }
    await save(sessionID, url, { ...entry, pending: [], notified: [...entry.notified, ...entry.pending.map(({ id }) => id)] })
  }

  async function notice(url: string, events: GitHubEvent[], stop: AbortSignal) {
    const failures = events.filter(event => event.kind === "ci")
    const reviews = events.filter(event => event.kind === "review").length
    const lines = [`Automatic GitHub update for ${url}:`]
    if (events.some(event => event.kind === "merged")) lines.push("- It was merged.")
    if (events.some(event => event.kind === "abandoned")) lines.push("- It was closed without a merge.")
    if (reviews) lines.push(`- ${reviews} new review or discussion ${reviews === 1 ? "update" : "updates"}.`)
    if (failures.length) {
      lines.push(`- ${failures.length} new failing CI ${failures.length === 1 ? "check" : "checks"}:`)
      lines.push(...await Promise.all(failures.slice(0, MAX_NAMED).map(check => describe(url, check, stop))))
      if (failures.length > MAX_NAMED) lines.push(`  - and ${failures.length - MAX_NAMED} more`)
    }
    return lines.join("\n")
  }

  async function describe(url: string, { name, jobID }: FailedCheck, stop: AbortSignal) {
    const path = jobID && await readFailedSteps(url, jobID, stop, gh)
      .then(text => saveFile(`github-job-${jobID}.log`, text))
      .catch(() => undefined)
    return `  - ${name}${path ? `, log: ${path}` : ""}`
  }

  return {
    found,
    poll,
    forget(sessionID: string) {
      active.get(sessionID)?.controller.abort()
      active.delete(sessionID)
    },
  }
}

const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other)

function collect(before: Entry, observed: Awaited<ReturnType<typeof readPullRequest>>): Entry {
  const notified = new Set(before.notified)
  const pending = new Map(before.pending.map(event => [event.id, event]))
  for (const event of observed.events) {
    if (!notified.has(event.id)) pending.set(event.id, event)
  }
  const { state } = observed.pullRequest
  // Only a change is news. With one ID, a later state replaces one that still waits.
  if (state !== before.pullRequest.state && (state === "merged" || state === "abandoned")) pending.set("state", { id: "state", kind: state })
  return { pullRequest: observed.pullRequest, notified: before.notified, pending: [...pending.values()] }
}
