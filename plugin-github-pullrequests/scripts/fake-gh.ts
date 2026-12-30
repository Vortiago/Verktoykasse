// A stand-in for gh in the tests.
import type { GitHubCommand } from "./github.ts"

export interface FakePullRequest {
  createdAt: number
  title?: string
  state?: "OPEN" | "CLOSED" | "MERGED"
  isDraft?: boolean
  /** The numbers of its comments. */
  comments?: number[]
  /** The names of its failed jobs. */
  failedJobs?: string[]
}

export const JOB_ID = "34"
export const JOB_LOG = "the log"

export function fakeGh(find: (url: string, fields: string) => FakePullRequest): GitHubCommand {
  return async args => {
    if (args[0] === "api") return JOB_LOG
    const [url, fields] = [args[2], args[4]]
    const { createdAt, title = "PR title", state = "OPEN", isDraft = false, comments = [], failedJobs = [] } = find(url, fields)
    return JSON.stringify({
      title, state, isDraft, createdAt: new Date(createdAt).toISOString(), headRefOid: "a", reviews: [],
      comments: comments.map(id => ({ url: `${url}#issuecomment-${id}` })),
      statusCheckRollup: failedJobs.map(name => ({
        workflowName: "gate", name, conclusion: "FAILURE", completedAt: "now",
        detailsUrl: `https://github.com/octo/repo/actions/runs/7/job/${JOB_ID}`,
      })),
    })
  }
}
