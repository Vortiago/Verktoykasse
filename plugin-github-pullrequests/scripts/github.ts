import { pullRequestRef } from "./links.ts"

const FIELDS = "title,state,isDraft,createdAt,headRefOid,comments,reviews"
const CHECKS = "statusCheckRollup"
const JOB_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)$/
const MAX_CHECK_NAME = 80
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"])

export type PullRequestState = "open" | "draft" | "merged" | "abandoned"

export interface PullRequest {
  url: string
  title: string
  state: PullRequestState
}

export type GitHubEvent = { id: string; kind: "review" | "merged" | "abandoned" } | FailedCheck

export interface FailedCheck {
  id: string
  kind: "ci"
  name: string
  /** Only a GitHub Actions job has one. */
  jobID?: string
}

/** Runs `gh` with these arguments and returns its output. */
export type GitHubCommand = (args: string[], signal?: AbortSignal) => Promise<string>
/** How each app runs it. */
export const GH_TIMEOUT_MS = 25_000
export const GH_ENVIRONMENT = { GH_PROMPT_DISABLED: "1" }

interface Details {
  title: string
  state: "OPEN" | "CLOSED" | "MERGED"
  isDraft: boolean
  createdAt: string
  headRefOid: string
  comments: { url: string }[]
  reviews: { id: string; submittedAt: string | null }[]
  /** A check run has a name and a conclusion. A commit status has a context and a state. */
  statusCheckRollup?: ({ workflowName?: string; name: string; conclusion: string; completedAt: string; detailsUrl: string } |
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
    title: oneLine(title),
    state: state === "MERGED" ? "merged" : state === "CLOSED" ? "abandoned" : isDraft ? "draft" : "open",
  }
  return { pullRequest, createdAt, events: [...reviewEvents(details), ...failedChecks(details)], incomplete }
}

/** The text of others can enter a prompt. */
const oneLine = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim()

/** Inline comments have no list of their own here. Each one arrives with a review, which can have no body. */
function reviewEvents({ comments, reviews }: Details): GitHubEvent[] {
  return [
    ...comments.map(({ url }) => `comment:${url.split("#issuecomment-")[1]}`),
    ...reviews.filter(({ submittedAt }) => submittedAt).map(({ id }) => `review:${id}`),
  ].map(id => ({ id, kind: "review" as const }))
}

function failedChecks({ headRefOid, statusCheckRollup }: Details): GitHubEvent[] {
  return (statusCheckRollup ?? []).flatMap(check => {
    const [label, result, at] = "context" in check
      ? [check.context, check.state, check.startedAt]
      : [[check.workflowName, check.name].filter(Boolean).join("/"), check.conclusion, check.completedAt]
    if (!FAILED.has(result)) return []
    const [, jobID] = ("detailsUrl" in check && JOB_URL.exec(check.detailsUrl)) || []
    return [{
      id: `check:${headRefOid}:${label}:${at}`, kind: "ci" as const, name: oneLine(label).slice(0, MAX_CHECK_NAME),
      ...(jobID ? { jobID } : {}),
    }]
  })
}
