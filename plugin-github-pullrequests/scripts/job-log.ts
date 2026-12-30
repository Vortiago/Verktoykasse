import type { GitHubCommand } from "./github.ts"
import { pullRequestRef } from "./links.ts"

const TIME = /^\uFEFF?\d{4}-\S+Z /gm
const COLOUR = /\u001b\[[\d;]*m/g
const STEP_START = /^(?=##\[group\]Run )/m

/**
 * The output of the steps of a GitHub Actions job that failed.
 * `gh run view --log-failed` gives the same, but only after the last job of the run.
 */
export async function readFailedSteps(url: string, jobID: string, signal: AbortSignal | undefined, command: GitHubCommand) {
  const output = await command(["api", `repos/${pullRequestRef(url)!.repository}/actions/jobs/${jobID}/logs`], signal)
  const log = output.replaceAll("\r\n", "\n").replace(TIME, "").replace(COLOUR, "")
  return log.split(STEP_START).filter(step => step.includes("##[error]")).join("") || log
}

export const logFileName = (jobID: string) => `github-job-${jobID}.log`
