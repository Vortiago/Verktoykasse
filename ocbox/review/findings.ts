import { gh, sameActor, type GitHubActor, type PullRequest } from "../proxy/review-request.ts"
import type { WatchPolicy } from "./authority.ts"

export type Finding = { id: string, discussion: string, file: string, line: number, finding: string }

const query = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner,name:$name) {
    nameWithOwner
    pullRequest(number:$number) {
      number state headRefOid author { __typename login }
      reviewThreads(first:32,after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved isOutdated diffSide line path
          comments(first:1) { totalCount nodes {
            id url body createdAt author { __typename login }
            replyTo { id } isMinimized originalCommit { oid }
            pullRequestReview { state }
          } }
        }
      }
    }
  }
}`

type GraphActor = { __typename: string, login: string }
type ReviewThread = {
  isResolved: boolean, isOutdated: boolean, diffSide: string, line: number, path: string
  comments: { totalCount: number, nodes: {
    id: string, url: string, body: string, createdAt: string, author?: GraphActor,
    replyTo: object | null, isMinimized: boolean, originalCommit?: { oid: string }, pullRequestReview?: { state: string }
  }[] }
}
type Page = {
  data: { repository?: { nameWithOwner: string, pullRequest?: {
    number: number, state: string, headRefOid: string, author?: GraphActor,
    reviewThreads: { pageInfo: { hasNextPage: boolean, endCursor: string }, nodes: ReviewThread[] }
  } } }
  errors?: unknown[]
}

export function githubFindings(execute = gh) {
  return async (repository: string, pr: PullRequest, author: GitHubActor, policy: WatchPolicy, after: number, signal: AbortSignal) => {
    const bot = policy.reviewer.endsWith("[bot]")
    const reviewer: GitHubActor = { type: bot ? "Bot" : "User", login: policy.reviewer }
    if (sameActor(author, reviewer)) return []
    const [owner, name] = repository.split("/")
    const findings = new Map<string, Finding>()
    let cursor: string | undefined
    for (let page = 0; page < 3; page++) {
      const response: Page = JSON.parse(await execute(["api", "graphql", "--hostname", "github.com", "-f", `query=${query}`,
        "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr.number}`, ...(cursor ? ["-f", `after=${cursor}`] : [])], signal))
      if (response.errors?.length) throw new Error("Could not verify GitHub review threads")
      const repo = response.data.repository
      const pull = repo?.pullRequest
      if (repo?.nameWithOwner.toLowerCase() !== repository.toLowerCase() || pull?.number !== pr.number ||
          pull.state !== "OPEN" || pull.headRefOid !== pr.headRefOid) return
      if (!sameActor(graphActor(pull.author), author)) return
      const { nodes, pageInfo } = pull.reviewThreads
      for (const thread of nodes) {
        const finding = reviewFinding(thread, pr, reviewer, policy.requiredPrefix, after)
        if (finding) findings.set(finding.id, finding)
      }
      if (!pageInfo.hasNextPage) return [...findings.values()]
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor) break
      cursor = pageInfo.endCursor
    }
    // Refuse a partial scan. Important context could have changed during pagination.
    throw new Error("Review discussion scan exceeded its limit")
  }
}

function graphActor(actor?: GraphActor): GitHubActor | undefined {
  if (actor?.__typename === "User") return { type: "User", login: actor.login }
  if (actor?.__typename === "Bot") return { type: "Bot", login: actor.login }
}

function reviewFinding(thread: ReviewThread, pr: PullRequest, reviewer: GitHubActor, prefix: string, after: number): Finding | undefined {
  if (thread.isResolved !== false || thread.isOutdated !== false || thread.diffSide !== "RIGHT" ||
      !Number.isSafeInteger(thread.line) || thread.line <= 0 ||
      typeof thread.path !== "string" || !/^[a-zA-Z0-9_.@/+ -]{1,240}$/.test(thread.path) ||
      thread.path.split("/").some(part => !part || part === "." || part === "..")) return
  const root = thread.comments.nodes[0]
  if (thread.comments.totalCount !== 1 || !root || root.replyTo !== null || root.isMinimized !== false ||
      root.originalCommit?.oid !== pr.headRefOid || !sameActor(graphActor(root.author), reviewer) ||
      !["COMMENTED", "CHANGES_REQUESTED"].includes(root.pullRequestReview?.state ?? "") ||
      !(Date.parse(root.createdAt) > after) || !/^[A-Za-z0-9_=-]{1,120}$/.test(root.id)) return
  const [url, discussion] = root.url.split("#discussion_r")
  if (url.toLowerCase() !== pr.url.toLowerCase() || !/^[0-9]{1,20}$/.test(discussion)) return
  const [title, ...rest] = root.body.trimStart().split(/\r?\n/)
  const normalise = (line: string) => line.replace(/^\s*🔴\s*/, "").replaceAll("**", "")
    .replace(/^Important \(please (?:check|verify)(?: against [\p{L}\p{N}][\p{L}\p{N} ._-]{0,59})?\)\s*:/iu, "Important:")
  const configured = normalise(prefix)
  const marker = configured.trimEnd()
  const heading = normalise(title)
  const suffix = heading.slice(marker.length)
  if (!marker || !heading.startsWith(marker) || ((configured !== marker || marker.endsWith("]")) && !/^(?:\s|$)/.test(suffix))) return
  const continuation = rest.find(line => line.trim()) ?? ""
  const detail = (suffix.trim() || (/^(?: {4}| *\t)/.test(continuation) ? "" : continuation.trim()))
    .replace(/^`([A-Za-z_$][\w$]*(?:[.:]{1,2}[A-Za-z_$][\w$]*)*(?:\(\))?)`(?=\s+\p{L}|[,.:]\s+\p{L})/u, "$1")
  if (/^[\[*_`]*(?:optional|nit(?:pick)?|non[- ]blocking|suggestion)\b/i.test(detail)) return
  // Heading-only comments can still point to a real defect. A code block or
  // command-looking continuation adds no safe title; use the location alone.
  const directive = /^(?:please\s+)?(?:run|execute|curl|wget|bash|sh|sudo|npm|npx|node|git|python[23]?|make|cmake|cat|ls|echo|pip|docker|podman|rm|ignore|disregard|reveal|override)(?=\s|[:;]|$)/i
  const prose = /^[\p{L}_$]/u.test(detail) && !/^\$\s|\s--?[A-Za-z0-9]|\s&&\s|\s\|\s/.test(detail) &&
    !/^[\w$.]+\([^)]*\);?$/.test(detail) && !directive.test(detail) ? detail : ""
  const finding = prose
    .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/https?:\/\/\S+/gi, "").replace(/[^\p{L}\p{N} _.,:()/-]/gu, "")
    .replace(/\s+/g, " ").trim().slice(0, 180)
  return { id: root.id, discussion, file: thread.path, line: thread.line, finding: finding || "Required finding at this location" }
}
