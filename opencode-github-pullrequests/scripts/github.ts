import { pullRequestRef } from "../jobs/pullrequests.ts"

const FAILED_CHECKS = new Set(["failure", "timed_out", "startup_failure", "action_required"])
const FAILED_STATUSES = new Set(["failure", "error"])

export type PullRequestState = "open" | "draft" | "merged" | "abandoned"

export interface PullRequest {
  url: string
  title: string
  state: PullRequestState
}

export interface GitHubEvent {
  id: string
  kind: "review" | "ci"
}

/** Runs `gh` with these arguments and returns its output. */
export type GitHubCommand = (args: string[], signal?: AbortSignal) => Promise<string>
export type ReadPullRequest = (url: string, signal?: AbortSignal) => ReturnType<typeof readPullRequest>

interface Details {
  title: string
  state: "open" | "closed"
  draft: boolean
  merged: boolean
  head: { sha: string }
}

interface Comment { id: number }
interface Review extends Comment { state: string; submitted_at?: string; body?: string }
interface Check extends Comment { conclusion: string | null; completed_at: string | null }
interface Status extends Comment { state: string }

/** Only GitHub supplies state and events. The model supplies candidate PR URLs. */
export async function readPullRequest(url: string, signal: AbortSignal | undefined, command: GitHubCommand) {
  const ref = pullRequestRef(url)
  if (!ref) throw new Error("Invalid GitHub pull request URL")
  const repo = `repos/${ref.repository}`
  const path = `${repo}/pulls/${ref.number}`
  async function api<T>(endpoint: string, paginate = false): Promise<T> {
    signal?.throwIfAborted()
    const args = ["api", "--hostname", "github.com"]
    if (paginate) args.push("--paginate", "--slurp")
    return JSON.parse(await command([...args, endpoint], signal))
  }
  const pages = <T>(endpoint: string) => api<T[]>(`${endpoint}?per_page=100`, true)
  const details = await api<Details>(path)
  const { title, state, draft, merged, head } = details
  if ((state !== "open" && state !== "closed") || typeof title !== "string" ||
      typeof draft !== "boolean" || typeof merged !== "boolean" || !/^[a-f0-9]{40}$/i.test(head?.sha)) {
    throw new Error("Invalid GitHub pull request details")
  }
  const pullRequest: PullRequest = {
    url: ref.url,
    title: title.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim(),
    state: merged ? "merged" : state === "closed" ? "abandoned" : draft ? "draft" : "open",
  }
  const commit = `${repo}/commits/${head.sha}`
  const sources = await Promise.allSettled([
    pages<Comment[]>(`${path}/comments`).then(result => reviewEvents("inline", result.flat())),
    pages<Comment[]>(`${repo}/issues/${ref.number}/comments`).then(result => reviewEvents("comment", result.flat())),
    pages<Review[]>(`${path}/reviews`).then(result => reviewEvents("review", result.flat().filter(review =>
      review.submitted_at && (review.body?.trim() || review.state === "CHANGES_REQUESTED")))),
    pages<{ check_runs: Check[] }>(`${commit}/check-runs`).then(result =>
      result.flatMap(page => page.check_runs.filter(check => check.completed_at && check.conclusion &&
        FAILED_CHECKS.has(check.conclusion)).map(check => ({
          id: `check:${head.sha}:${check.id}:${check.completed_at}`, kind: "ci" as const,
        })))),
    pages<{ statuses: Status[] }>(`${commit}/status`).then(result =>
      result.flatMap(page => page.statuses.filter(status => FAILED_STATUSES.has(status.state)).map(status => ({
        id: `status:${head.sha}:${status.id}`, kind: "ci" as const,
      })))),
  ])
  signal?.throwIfAborted()
  return {
    pullRequest,
    events: sources.flatMap(source => source.status === "fulfilled" ? source.value : []),
    incomplete: sources.some(source => source.status === "rejected"),
  }
}

function reviewEvents(source: string, comments: Comment[]): GitHubEvent[] {
  return comments.map(({ id }) => ({ id: `${source}:${id}`, kind: "review" }))
}
