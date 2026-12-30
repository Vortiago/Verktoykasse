// How the list looks in both apps: open work first, then the newest finished pull requests, with older ones on demand.
import type { PullRequest } from "./github.ts"

/** Each one takes two or more lines. */
const RECENT_FINISHED = 2

export function groupPullRequests<T extends Pick<PullRequest, "state">>(pullRequests: readonly T[]) {
  const isFinished = ({ state }: T) => state === "merged" || state === "abandoned"
  const finished = pullRequests.filter(isFinished).reverse()
  return {
    visible: [...pullRequests.filter(request => !isFinished(request)), ...finished.slice(0, RECENT_FINISHED)],
    older: finished.slice(RECENT_FINISHED),
  }
}

export const olderLabel = (count: number, isExpanded: boolean) =>
  `${isExpanded ? "▾" : "▸"} ${count} older finished ${count === 1 ? "PR" : "PRs"}`
