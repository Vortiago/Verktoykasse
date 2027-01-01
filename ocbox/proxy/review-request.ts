// Host-only, one label on the worker's own open draft. Worker input can name only a commit.
import { execFile } from "node:child_process"
import type { IncomingMessage, ServerResponse } from "node:http"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { hostAPI } from "../background/host.ts"
import { locked, recordFile, sameBinding, save, threadRecord, workerID, type Binding } from "../background/records.ts"
import { connectWorker } from "../background/worker.ts"

const run = promisify(execFile)
export const headPattern = /^[a-f0-9]{40}$/
export const repositoryPattern = /^[\w-]+\/[\w-][\w.-]*$/
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,49}$/
export const policyFile = "pr-review-authority.json"
export const reviewDeliveryFile = "pr-review-delivery.json"
const attemptsFile = "pr-review-requests.json"

export type GitHubActor = { login: string, type: "User" | "Bot" }
export type GitHubIdentity = GitHubActor & { id: number }
export function sameActor(a: GitHubActor | undefined, b: GitHubActor | undefined) {
  const login = (actor: GitHubActor) => (actor.type === "Bot" ? actor.login.replace(/\[bot\]$/i, "") : actor.login).toLowerCase()
  return !!a?.login && !!b?.login && a.type === b.type && login(a) === login(b)
}

type Authority = { binding: Binding, repository: string, label: string, check: string }
export type PullRequest = {
  number: number, url: string, state: string, isDraft: boolean, isCrossRepository: boolean, headRefName: string, headRefOid: string
  author?: { login: string, is_bot?: boolean }
  labels: { name: string }[]
  reviewRequests: unknown[]
  reviews: { state: string, commit?: { oid: string }, body?: string, author?: { login: string } }[]
  statusCheckRollup: { name?: string, context?: string, status?: string, conclusion?: string }[] | null
}
const identityFields = "number,url,state,isDraft,isCrossRepository,headRefName,headRefOid,author"
const fields = `${identityFields},labels,reviewRequests,reviews,statusCheckRollup`

export async function gh(args: string[], signal: AbortSignal) {
  const { stdout } = await run("gh", args, {
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    signal, timeout: 8_000, maxBuffer: 1024 * 1024,
  })
  return stdout
}

export function reviewGitHub(execute = gh) {
  return {
    async list(repository: string, branch: string, signal: AbortSignal, details = true): Promise<PullRequest[]> {
      return JSON.parse(await execute(["pr", "list", "--repo", `github.com/${repository}`, "--head", branch,
        "--state", "all", "--limit", "2", "--json", details ? fields : identityFields], signal))
    },
    async view(repository: string, number: number, signal: AbortSignal, details = true): Promise<PullRequest> {
      return JSON.parse(await execute(["pr", "view", String(number), "--repo", `github.com/${repository}`,
        "--json", details ? fields : identityFields], signal))
    },
    async branchHead(repository: string, branch: string, signal: AbortSignal) {
      const ref = `refs/heads/${branch}`
      const result = JSON.parse(await execute(["api", "--hostname", "github.com", "--method", "GET",
        `repos/${repository}/git/ref/heads/${branch}`], signal))
      if (result.ref === ref && result.object?.type === "commit") return result.object.sha
    },
    async author(repository: string, pr: PullRequest, signal: AbortSignal): Promise<GitHubIdentity | undefined> {
      const get = async (path: string) => JSON.parse(await execute(["api", "--hostname", "github.com", "--method", "GET", path], signal))
      const pull = await get(`repos/${repository}/pulls/${pr.number}`)
      const base = pull.base?.repo, head = pull.head?.repo
      const owner = base?.owner, author = pull.user as GitHubIdentity | undefined
      const validID = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0
      const account = (a: GitHubIdentity | undefined, b: GitHubIdentity | undefined) =>
        validID(a?.id) && a?.id === b?.id && sameActor(a, b)
      if (pull.number !== pr.number || pull.state !== "open" || pull.merged !== false || pull.draft !== pr.isDraft ||
          base?.full_name?.toLowerCase() !== repository.toLowerCase() || head?.full_name?.toLowerCase() !== repository.toLowerCase() ||
          !validID(base.id) || head.id !== base.id || !validID(owner?.id) || head.owner?.id !== owner.id ||
          head.owner?.type !== owner.type ||
          owner.login?.toLowerCase() !== repository.split("/")[0].toLowerCase() ||
          head.owner?.login?.toLowerCase() !== owner.login.toLowerCase() ||
          pull.head.ref !== pr.headRefName || pull.head.sha !== pr.headRefOid ||
          !author || !["User", "Bot"].includes(author.type) || !pr.author ||
          !sameActor(author, { login: pr.author.login, type: pr.author.is_bot === undefined ? author.type : pr.author.is_bot ? "Bot" : "User" })) return
      if (!account(author, owner) && !account(author, await get("user"))) return
      return { id: author.id, login: author.login, type: author.type }
    },
    async label(repository: string, number: number, label: string, signal: AbortSignal) {
      await execute(["api", "--hostname", "github.com", "--method", "POST", `repos/${repository}/issues/${number}/labels`,
        "--raw-field", `labels[]=${label}`], signal)
    },
  }
}

export function matches(pr: PullRequest | undefined, repository: string, branch: string, head: string) {
  return !!pr && Number.isSafeInteger(pr.number) && pr.number > 0 && pr.state === "OPEN" &&
    pr.url?.toLowerCase() === `https://github.com/${repository.toLowerCase()}/pull/${pr.number}` &&
    pr.isCrossRepository === false && pr.headRefName === branch && pr.headRefOid === head
}

// Both paths honor an original PR already recorded by either path. Call under
// the thread lock when first binding a target or before writing or admitting.
export async function originalReviewTarget(record: string, binding: Binding, repository: string, number: number) {
  const [deliveryRaw, attemptsRaw] = await Promise.all([recordFile(record, reviewDeliveryFile), recordFile(record, attemptsFile)])
  if (deliveryRaw) {
    const delivery = JSON.parse(deliveryRaw)
    if (!sameBinding(delivery?.binding, binding) || delivery.repository !== repository || delivery.closed ||
        (delivery.pr !== undefined && delivery.pr !== number)) return false
  }
  if (attemptsRaw) {
    const attempts = JSON.parse(attemptsRaw)
    if (!sameBinding(attempts?.binding, binding) || attempts.repository !== repository ||
        !Array.isArray(attempts.numbers) || attempts.numbers.some((id: unknown) => id !== number)) return false
  }
  return true
}

function hasReview(pr: PullRequest, authority: Authority) {
  return pr.labels.some(label => label.name.toLowerCase() === authority.label.toLowerCase()) ||
    pr.reviewRequests.length > 0 ||
    (pr.statusCheckRollup ?? []).some(check => (check.name ?? check.context) === authority.check && check.conclusion !== "SKIPPED") ||
    pr.reviews.some(review => review.commit?.oid === pr.headRefOid &&
      (!pr.author || review.author?.login.toLowerCase() !== pr.author.login.toLowerCase()) &&
      (["APPROVED", "CHANGES_REQUESTED"].includes(review.state) || (review.state === "COMMENTED" && !!review.body?.trim())))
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
    return locked(join(record, "pr-review-request.lock"), async () => {
      const approved = await authority()
      if (!approved || !await verify(approved.binding, branch, head, signal)) return "ineligible"
      const pulls = await github.list(repository, branch, signal)
      if (pulls.length !== 1 || pulls[0].isDraft !== true || !matches(pulls[0], repository, branch, head)) return "ineligible"
      const number = pulls[0].number
      const raw = await recordFile(record, attemptsFile)
      const attempts = raw ? JSON.parse(raw) : { binding: approved.binding, repository, numbers: [] }
      if (!sameBinding(attempts?.binding, approved.binding) || attempts.repository !== repository ||
          !Array.isArray(attempts.numbers) || attempts.numbers.some((id: unknown) => id !== number)) {
        return "ineligible"
      }
      if (hasReview(pulls[0], approved)) return "already covered"
      if (attempts.numbers.includes(number)) return "attempted"
      const [latest, pushed] = await Promise.all([
        github.view(repository, number, signal),
        github.branchHead(repository, branch, signal),
      ])
      if (latest.number !== number || latest.isDraft !== true || !matches(latest, repository, branch, head) || pushed !== head ||
          latest.author?.login?.toLowerCase() !== pulls[0].author?.login?.toLowerCase()) return "ineligible"
      if (!await github.author(repository, latest, signal)) return "ineligible"
      if (hasReview(latest, approved)) return "already covered"
      return locked(join(record, "thread.lock"), async () => {
        if (!await verify(approved.binding, branch, head, signal) ||
            JSON.stringify(await authority()) !== JSON.stringify(approved) ||
            !await originalReviewTarget(record, approved.binding, repository, number)) return "ineligible"
        signal.throwIfAborted()
        // A failed response may still have applied the label. Never retry a write or reapply it.
        attempts.numbers.push(number)
        await save(join(record, attemptsFile), attempts, { durable: true })
        await github.label(repository, number, approved.label, signal)
        return "requested"
      })
    })
  }
}

export async function verifyCheckout(thread: Binding, branch: string, head: string, signal: AbortSignal) {
  const [{ data: owner }, { stdout }] = await Promise.all([
    hostAPI("get", `/api/session/${thread.owner}`, signal),
    run("podman", ["exec", "--workdir", "/workspace", thread.container, "sh", "-ec",
      "git symbolic-ref --quiet --short HEAD && git rev-parse --verify HEAD"], { signal, timeout: 5_000 }),
  ])
  return owner?.id === thread.owner && !owner.parentID && !owner.time.archived &&
    stdout.trimEnd() === `${branch}\n${head}`
}

async function verifyThread(thread: Binding, branch: string, head: string, signal: AbortSignal) {
  const [{ data: worker }, verified] = await Promise.all([connectWorker(thread, signal), verifyCheckout(thread, branch, head, signal)])
  return verified && !worker.parentID && !worker.time.archived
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
