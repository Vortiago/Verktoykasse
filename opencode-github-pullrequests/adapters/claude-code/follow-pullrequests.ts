// Finds the pull requests that one Claude Code session creates, and keeps them up to date.
import type { EngineInterface, ToolCallResult } from "claude-code"
import { pullRequestURLs } from "../../jobs/pullrequests.ts"
import { readPullRequest, type ReadPullRequest } from "../../scripts/github.ts"
import { createMonitor, withPullRequests, type TrackedPullRequests } from "../../scripts/monitor.ts"
import { ghCommand } from "./gh.ts"

/** What the plugin keeps in `$.state` and draws from. */
export interface PullRequestsView {
  requests: TrackedPullRequests
  /** Links from tool results that GitHub has not confirmed as new, with the time of the call. */
  candidates: Record<string, { startedAt: number, returnedAt: number }>
  problem?: string
}

export interface Saved {
  load(): Promise<PullRequestsView | null>
  update(change: (view: PullRequestsView | null) => PullRequestsView): Promise<unknown>
}

export interface PullRequestFollower {
  toolReturned(answer: ToolCallResult, startedAt: number): void
  /** The process goes on with another conversation, or with an earlier point of this one. */
  rewound(): void
  /** Undefined until a session is attached, and in a run without a person. */
  live?: Live
}

interface Live {
  add(urls: string[], startedAt: number): void
  forget(): void
  stop(): void
}

const SESSION = "session"
const POLL_MS = 60_000
/** How far the clock of this machine and the one of GitHub can differ. */
const CLOCK_SLACK_MS = 60_000
const CANDIDATE_MS = 10 * 60_000
/** A longer list is a search result. */
const MAX_LINKS = 10

export function createPullRequestFollower(): PullRequestFollower {
  const follower: PullRequestFollower = {
    toolReturned({ text, isReadOnly }, startedAt) {
      if (!text || isReadOnly) return
      const urls = pullRequestURLs(text)
      if (urls.length && urls.length <= MAX_LINKS) follower.live?.add(urls, startedAt)
    },
    rewound: () => follower.live?.forget(),
  }
  return follower
}

/** Call it in `session.start`, which also runs again after a reload. */
export function attachPullRequests($: EngineInterface, follower: PullRequestFollower, start: { isInteractive: boolean }, saved: Saved) {
  follower.live?.stop()
  if (!start.isInteractive) return
  const lifetime = new AbortController()
  const read: ReadPullRequest = (url, signal) => readPullRequest(url, signal, ghCommand($))
  const load = async () => await saved.load() ?? emptyView()
  const change = (edit: (view: PullRequestsView) => PullRequestsView) => saved.update(view => edit(view ?? emptyView()))

  const monitor = createMonitor({
    load: async () => (await load()).requests,
    change: (_session, edit) => change(view => ({ ...view, requests: edit(view.requests) })),
    read,
    // It enters a running turn at the next step, and starts a turn in an idle session.
    notify: async (_session, text) => (await $.prompt.submit({ text, wait: false })).drop === undefined,
    update: (_session, _changed, problem) => void change(view => ({ ...view, problem })),
  }, lifetime.signal)

  /** A tool call created the pull request if GitHub dates it after the start of the call. */
  async function confirmCandidates() {
    for (const [url, { startedAt, returnedAt }] of Object.entries((await load()).candidates)) {
      const createdAt = await read(url, lifetime.signal).then(found => found.createdAt, () => undefined)
      if (lifetime.signal.aborted) return
      if (createdAt === undefined && Date.now() - returnedAt < CANDIDATE_MS) continue
      const isCreated = createdAt !== undefined && createdAt >= startedAt - CLOCK_SLACK_MS
      await change(view => {
        // A rewind can have taken the candidate away.
        if (!view.candidates[url]) return view
        const { [url]: _, ...candidates } = view.candidates
        return { ...view, candidates, requests: isCreated ? withPullRequests(view.requests, [url]) : view.requests }
      })
    }
  }

  const check = () => void confirmCandidates().then(() => monitor.poll(SESSION)).catch(() => {})

  async function add(urls: string[], startedAt: number) {
    let isNew = false
    await change(view => {
      // A link that already waits keeps the time of its first call.
      const added = urls.filter(url => !view.requests[url] && !view.candidates[url])
      isNew = added.length > 0
      if (!isNew) return view
      const times = { startedAt, returnedAt: Date.now() }
      return { ...view, candidates: { ...view.candidates, ...Object.fromEntries(added.map(url => [url, times])) } }
    })
    if (isNew) check()
  }

  const timer = $.clock.every(POLL_MS, check)
  follower.live = {
    add: (urls, startedAt) => void add(urls, startedAt).catch(() => {}),
    forget: () => monitor.forget(SESSION),
    stop() {
      lifetime.abort()
      timer.cancel()
      follower.live = undefined
    },
  }
  check()
}

const emptyView = (): PullRequestsView => ({ requests: {}, candidates: {} })
