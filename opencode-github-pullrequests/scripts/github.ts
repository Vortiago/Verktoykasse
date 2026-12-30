import { pullRequestRef } from "../jobs/pullrequests.ts"

const FIELDS = "title,state,isDraft,createdAt,headRefOid,comments,reviews"
const CHECKS = "statusCheckRollup"
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"])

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
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  createdAt: string
  headRefOid: string
  comments: { url: string }[]
  reviews: { id: string; submittedAt: string | null }[]
  /** A check run has a name and a conclusion. A commit status has a context and a state. */
  statusCheckRollup?: ({ workflowName?: string; name: string; conclusion: string; completedAt: string } |
    { context: string; state: string; startedAt: string })[] | null
}

/** Only GitHub supplies state and events. */
export async function readPullRequest(url: string, signal: AbortSignal | undefined, command: GitHubCommand) {
  const ref = pullRequestRef(url)
  if (!ref) throw new Error("Invalid GitHub pull request URL")
  const view = (fields: string) => command(["pr", "view", ref.url, "--json", fields], signal)
  let incomplete = false
  // A login without access to the checks fails the whole command, but it can still read the rest.
  const details: Details = JSON.parse(await view(`${FIELDS},${CHECKS}`).catch(() => {
    signal?.throwIfAborted()
    incomplete = true
    return view(FIELDS)
  }))
  const { title, state, isDraft } = details
  const createdAt = Date.parse(details.createdAt)
  if (typeof title !== "string" || !["OPEN", "CLOSED", "MERGED"].includes(state) || Number.isNaN(createdAt)) {
    throw new Error("Invalid GitHub pull request details")
  }
  const pullRequest: PullRequest = {
    url: ref.url,
    title: title.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim(),
    state: state === "MERGED" ? "merged" : state === "CLOSED" ? "abandoned" : isDraft ? "draft" : "open",
  }
  return { pullRequest, createdAt, events: [...reviewEvents(details), ...failedChecks(details)], incomplete }
}

/** Inline comments have no list of their own here. Each one arrives with a review, which can have no body. */
function reviewEvents({ comments, reviews }: Details): GitHubEvent[] {
  return [
    ...comments.map(({ url }) => `comment:${url.split("#issuecomment-")[1]}`),
    ...reviews.filter(({ submittedAt }) => submittedAt).map(({ id }) => `review:${id}`),
  ].map(id => ({ id, kind: "review" }))
}

function failedChecks({ headRefOid, statusCheckRollup }: Details): GitHubEvent[] {
  return (statusCheckRollup ?? []).flatMap(check => {
    const [name, result, at] = "context" in check
      ? [check.context, check.state, check.startedAt]
      : [`${check.workflowName}/${check.name}`, check.conclusion, check.completedAt]
    return FAILED.has(result) ? [{ id: `check:${headRefOid}:${name}:${at}`, kind: "ci" as const }] : []
  })
}
