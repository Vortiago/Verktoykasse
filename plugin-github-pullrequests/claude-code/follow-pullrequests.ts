// Connects the monitor to one Claude Code session.
import type { EngineInterface, ToolCallResult } from "claude-code"
import { readPullRequest } from "../scripts/github.ts"
import { logFileName, readFailedSteps } from "../scripts/job-log.ts"
import { resultLinks } from "../scripts/links.ts"
import { createMonitor, NOTHING_FOLLOWED, POLL_MS, type Followed } from "../scripts/monitor.ts"
import { ghCommand } from "./gh.ts"

/** What the plugin keeps in `$.state` and draws from. */
export interface PullRequestsView extends Followed {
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
  found(urls: string[], startedAt: number): void
  forget(): void
  stop(): void
}

const SESSION = "session"

export function createPullRequestFollower(): PullRequestFollower {
  const follower: PullRequestFollower = {
    toolReturned({ text, isReadOnly }, startedAt) {
      const urls = text && !isReadOnly ? resultLinks(text) : []
      if (urls.length) follower.live?.found(urls, startedAt)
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
  const change = (edit: (view: PullRequestsView) => PullRequestsView) => saved.update(view => edit(view ?? NOTHING_FOLLOWED))
  const monitor = createMonitor({
    load: async () => await saved.load() ?? NOTHING_FOLLOWED,
    change: (_session, edit) => change(view => ({ ...view, ...edit(view) })),
    read: (url, signal) => readPullRequest(url, signal, ghCommand($)),
    async saveLog(url, jobID, signal) {
      const { scratchpadDir } = await $.session.info()
      if (!scratchpadDir) throw new Error("This session has no scratchpad")
      const path = `${scratchpadDir}/${logFileName(jobID)}`
      await $.fs.write(path, await readFailedSteps(url, jobID, signal, ghCommand($)))
      return path
    },
    // It enters a running turn at the next step, and starts a turn in an idle session.
    notify: async (_session, text) => (await $.prompt.submit({ text, wait: false })).drop === undefined,
    update: (_session, _changed, problem) => void change(view => ({ ...view, problem })),
  }, lifetime.signal)

  const poll = () => void monitor.poll(SESSION).catch(() => {})
  const timer = $.clock.every(POLL_MS, poll)
  follower.live = {
    found: (urls, startedAt) => void monitor.found(SESSION, urls, { startedAt, returnedAt: Date.now() }).catch(() => {}),
    forget: () => monitor.forget(SESSION),
    stop() {
      lifetime.abort()
      timer.cancel()
      follower.live = undefined
    },
  }
  poll()
}
