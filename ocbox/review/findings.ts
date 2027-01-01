import { gh, type PullRequest } from "../proxy/review-request.ts"

export type WatchPolicy = { reviewer: string, requiredPrefix: string }
export type Finding = { id: string, discussion: string, file: string, line: number, finding: string }

export function watchPolicy(value: WatchPolicy | undefined) {
  return value && typeof value.reviewer === "string" && /^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/.test(value.reviewer) &&
    typeof value.requiredPrefix === "string" && value.requiredPrefix.trim() &&
    value.requiredPrefix.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(value.requiredPrefix)
}

const query = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner,name:$name) {
    nameWithOwner
    pullRequest(number:$number) {
      number state headRefOid
      reviewThreads(first:32,after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved isOutdated diffSide line path
          comments(first:1) { nodes {
            id url body createdAt author { login }
            replyTo { id } isMinimized originalCommit { oid }
            pullRequestReview { state }
          } }
        }
      }
    }
  }
}`

type ReviewThread = {
  isResolved: boolean, isOutdated: boolean, diffSide: string, line: number, path: string
  comments: { nodes: {
    id: string, url: string, body: string, createdAt: string, author?: { login: string },
    replyTo: object | null, isMinimized: boolean, originalCommit?: { oid: string }, pullRequestReview?: { state: string }
  }[] }
}
type Page = {
  data: { repository?: { nameWithOwner: string, pullRequest?: {
    number: number, state: string, headRefOid: string,
    reviewThreads: { pageInfo: { hasNextPage: boolean, endCursor: string }, nodes: ReviewThread[] }
  } } }
  errors?: unknown[]
}

export function githubFindings(execute = gh) {
  return async (repository: string, pr: PullRequest, policy: WatchPolicy, after: number, signal: AbortSignal) => {
    if (!pr.author?.login || pr.author.login.toLowerCase() === policy.reviewer.toLowerCase()) return []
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
      const { nodes, pageInfo } = pull.reviewThreads
      for (const thread of nodes) {
        const finding = reviewFinding(thread, pr, policy, after)
        if (finding) findings.set(finding.id, finding)
      }
      if (!pageInfo.hasNextPage) return [...findings.values()]
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor) break
      cursor = pageInfo.endCursor
    }
    // Refuse a partial scan. Important context could have changed during pagination.
    return undefined
  }
}

function reviewFinding(thread: ReviewThread, pr: PullRequest, policy: WatchPolicy, after: number): Finding | undefined {
  if (thread.isResolved !== false || thread.isOutdated !== false || thread.diffSide !== "RIGHT" ||
      !Number.isSafeInteger(thread.line) || thread.line <= 0 ||
      typeof thread.path !== "string" || !/^[a-zA-Z0-9_.@/+ -]{1,240}$/.test(thread.path) ||
      thread.path.split("/").some(part => !part || part === "." || part === "..")) return
  const root = thread.comments.nodes[0]
  if (!root || root.replyTo !== null || root.isMinimized !== false || root.originalCommit?.oid !== pr.headRefOid ||
      root.author?.login.toLowerCase() !== policy.reviewer.toLowerCase() ||
      !["COMMENTED", "CHANGES_REQUESTED"].includes(root.pullRequestReview?.state ?? "") ||
      !(Date.parse(root.createdAt) > after) || !/^[A-Za-z0-9_=-]{1,120}$/.test(root.id)) return
  const [url, discussion] = root.url.split("#discussion_r")
  if (url.toLowerCase() !== pr.url.toLowerCase() || !/^[0-9]{1,20}$/.test(discussion)) return
  const title = root.body.trimStart().split(/\r?\n/, 1)[0]
  if (!title.startsWith(policy.requiredPrefix)) return
  const finding = title.slice(policy.requiredPrefix.length)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/https?:\/\/\S+/gi, "").replace(/[^\p{L}\p{N} _.,:()/-]/gu, "")
    .replace(/\s+/g, " ").trim().slice(0, 180)
  if (!finding || /^(?:optional|nit(?:pick)?|non[- ]blocking|suggestion)\s*[:(-]/i.test(finding)) return
  return { id: root.id, discussion, file: thread.path, line: thread.line, finding }
}
