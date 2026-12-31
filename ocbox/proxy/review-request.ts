// Host-only, one label on the worker's own open draft. Worker input can name only a commit.
import { execFile } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { hostAPI } from "../background/host.ts"
import { recordFile, sameBinding, save, threadRecord, workerID, type Binding } from "../background/records.ts"
import { connectWorker } from "../background/worker.ts"
import { locked } from "../questions/state.ts"

const run = promisify(execFile)
const headPattern = /^[a-f0-9]{40}$/
const repositoryPattern = /^[\w-]+\/[\w-][\w.-]*$/
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,49}$/
const policyFile = "pr-review-authority.json"
const attemptsFile = "pr-review-requests.json"

type Authority = { binding: Binding, repository: string, label: string, check: string }
type PullRequest = {
  number: number, url: string, state: string, isDraft: boolean, isCrossRepository: boolean, headRefName: string, headRefOid: string
  labels: { name: string }[]
  reviewRequests: unknown[]
  reviews: { state: string, commit?: { oid: string } }[]
  statusCheckRollup: { name?: string, context?: string }[]
}
const fields = "number,url,state,isDraft,isCrossRepository,headRefName,headRefOid,labels,reviewRequests,reviews,statusCheckRollup"

async function gh(args: string[], signal: AbortSignal) {
  const { stdout } = await run("gh", args, {
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    signal, timeout: 8_000, maxBuffer: 1024 * 1024,
  })
  return stdout
}

export function reviewGitHub(execute = gh) {
  return {
    async list(repository: string, branch: string, signal: AbortSignal): Promise<PullRequest[]> {
      return JSON.parse(await execute(["pr", "list", "--repo", `github.com/${repository}`, "--head", branch,
        "--state", "open", "--limit", "2", "--json", fields], signal))
    },
    async view(repository: string, number: number, signal: AbortSignal): Promise<PullRequest> {
      return JSON.parse(await execute(["pr", "view", String(number), "--repo", `github.com/${repository}`, "--json", fields], signal))
    },
    async branchHead(repository: string, branch: string, signal: AbortSignal) {
      const ref = `refs/heads/${branch}`
      const result = JSON.parse(await execute(["api", "--hostname", "github.com", "--method", "GET",
        `repos/${repository}/git/ref/heads/${branch}`], signal))
      if (result.ref === ref && result.object?.type === "commit") return result.object.sha
    },
    async label(repository: string, number: number, label: string, signal: AbortSignal) {
      await execute(["api", "--hostname", "github.com", "--method", "POST", `repos/${repository}/issues/${number}/labels`,
        "--raw-field", `labels[]=${label}`], signal)
    },
  }
}

function matches(pr: PullRequest | undefined, repository: string, branch: string, head: string) {
  return !!pr && Number.isSafeInteger(pr.number) && pr.number > 0 && pr.state === "OPEN" && pr.isDraft === true &&
    pr.url?.toLowerCase() === `https://github.com/${repository.toLowerCase()}/pull/${pr.number}` &&
    pr.isCrossRepository === false && pr.headRefName === branch && pr.headRefOid === head
}

function hasReview(pr: PullRequest, authority: Authority) {
  return pr.labels.some(label => label.name.toLowerCase() === authority.label.toLowerCase()) ||
    pr.reviewRequests.length > 0 ||
    pr.statusCheckRollup.some(check => (check.name ?? check.context) === authority.check) ||
    pr.reviews.some(review => review.commit?.oid === pr.headRefOid && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(review.state))
}

export function requestReview(record: string, repository: string, github = reviewGitHub(), verify = verifyThread, readThread = threadRecord) {
  const worker = basename(record)
  const branch = `ocfleet/${worker.slice(6)}`
  return async (head: string, signal: AbortSignal) => {
    if (!workerID.test(worker) || !headPattern.test(head) || !repositoryPattern.test(repository)) return "ineligible"
    const authority = async (): Promise<Authority | undefined> => {
      const raw = await recordFile(record, policyFile)
      if (!raw) return
      const value: Authority = JSON.parse(raw)
      const current = await readThread(worker, value.binding?.owner)
      if (!current || current.assignment.resolvedAt != null || !sameBinding(value.binding, current.thread) ||
          value.repository !== repository || typeof value.label !== "string" || !labelPattern.test(value.label) ||
          typeof value.check !== "string" || !value.check.trim() || value.check.length > 100 || /[\x00-\x1f\x7f]/.test(value.check)) return
      return value
    }
    // Do not create a lock or touch GitHub for workers without explicit authority.
    if (!await authority()) return "ineligible"
    return locked(join(record, "thread.lock"), async () => {
      const approved = await authority()
      if (!approved || !await verify(approved.binding, branch, head, signal)) return "ineligible"
      const pulls = await github.list(repository, branch, signal)
      if (pulls.length !== 1 || !matches(pulls[0], repository, branch, head)) return "ineligible"
      const number = pulls[0].number
      const raw = await recordFile(record, attemptsFile)
      const attempts = raw ? JSON.parse(raw) : { binding: approved.binding, repository, numbers: [] }
      if (!sameBinding(attempts.binding, approved.binding) || attempts.repository !== repository ||
          !Array.isArray(attempts.numbers) || attempts.numbers.some((id: number) => !Number.isSafeInteger(id) || id <= 0)) {
        return "ineligible"
      }
      if (hasReview(pulls[0], approved)) return "already covered"
      if (attempts.numbers.includes(number)) return "attempted"
      if (attempts.numbers.length >= 32) return "ineligible"
      const [latest, pushed] = await Promise.all([
        github.view(repository, number, signal),
        github.branchHead(repository, branch, signal),
      ])
      if (latest.number !== number || !matches(latest, repository, branch, head) || pushed !== head) return "ineligible"
      if (hasReview(latest, approved)) return "already covered"
      if (!await verify(approved.binding, branch, head, signal) ||
          JSON.stringify(await authority()) !== JSON.stringify(approved)) return "ineligible"
      signal.throwIfAborted()
      // A failed response may still have applied the label. Never retry a write or reapply it.
      attempts.numbers.push(number)
      await save(join(record, attemptsFile), attempts)
      await github.label(repository, number, approved.label, signal)
      return "requested"
    })
  }
}

async function verifyThread(thread: Binding, branch: string, head: string, signal: AbortSignal) {
  const [{ data: worker }, { data: owner }, { stdout }] = await Promise.all([
    connectWorker(thread, signal),
    hostAPI("get", `/api/session/${thread.owner}`, signal),
    run("podman", ["exec", "--workdir", "/workspace", thread.container, "sh", "-ec",
      "git symbolic-ref --quiet --short HEAD && git rev-parse --verify HEAD"], { signal, timeout: 5_000 }),
  ])
  return !worker.parentID && !worker.time.archived && owner?.id === thread.owner && !owner.parentID && !owner.time.archived &&
    stdout.trimEnd() === `${branch}\n${head}`
}

export function reviewRequestEndpoint(record: string, repository: string, request = requestReview(record, repository)) {
  return async (input: IncomingMessage, response: ServerResponse) => {
    if (input.method !== "POST" || input.headers["content-type"] !== "application/json") return response.writeHead(403).end()
    let body = ""
    for await (const chunk of input) {
      body += chunk
      if (body.length > 128) return response.writeHead(413).end()
    }
    let value
    try { value = JSON.parse(body) } catch { return response.writeHead(400).end("Expected JSON") }
    if (!value || Object.keys(value).length !== 1 || typeof value.head !== "string" || !headPattern.test(value.head)) {
      return response.writeHead(400).end("Expected only the exact pushed commit")
    }
    const result = await request(value.head, AbortSignal.timeout(30_000))
    return response.writeHead(result === "ineligible" ? 409 : 200, { "Content-Type": "text/plain" }).end(`${result}\n`)
  }
}
