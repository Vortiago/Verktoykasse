// Resolve references from the user's own text. Only GitHub supplies issue content.
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Related } from "../jobs/scope/requirements.ts"
import { excerpt } from "./evidence.ts"

const local = "{owner}/{repo}"
const references = /(?<![\w./#-])(?:https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/|(?:([\w-]+\/[\w.-]+))?#)([1-9]\d*)\b/gi
// A ticket can refer to an entire backlog. Keep related work to one level and a small prompt.
const RELATED_LIMIT = 8
const run = promisify(execFile)

type Issue = { number: number; repository?: string }
export type GitHub = (path: string, pages?: true) => Promise<unknown>

export function github(directory: string, signal: AbortSignal): GitHub {
  return async (path, pages) => {
    const args = ["api", "--hostname", "github.com", "--method", "GET", path + (pages ? "?per_page=100" : "")]
    if (pages) args.push("--paginate", "--slurp")
    const { stdout } = await run("gh", args, {
      cwd: directory, signal, timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    })
    return JSON.parse(stdout)
  }
}

export function issueReferences(text: string) {
  const found = new Map<string, Issue>()
  const prose = text.replace(/```[\s\S]*?```|`[^`\n]+`|\b(?:PR|pull request)\s+#\d+\b/gi, " ")
  for (const [, url, name, digits] of prose.matchAll(references)) {
    const repository = (url ?? name)?.toLowerCase()
    const number = Number(digits)
    if (!Number.isSafeInteger(number) || repository?.match(/\/\.+$/)) continue
    found.set(`${repository ?? ""}#${number}`, { number, repository })
  }
  return [...found.values()]
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function parseIssue(value: unknown) {
  if (!record(value) || typeof value.html_url !== "string" || typeof value.title !== "string") {
    throw new Error("Expected a GitHub issue with a URL and title")
  }
  if (value.pull_request) return
  const [issue] = issueReferences(value.html_url)
  if (!issue?.repository || issue.number !== value.number) throw new Error("Expected a matching GitHub issue URL")
  return {
    ref: `${issue.repository}#${issue.number}`, repository: issue.repository, number: issue.number,
    title: excerpt(value.title, 200), body: typeof value.body === "string" ? excerpt(value.body, Infinity) : "",
  }
}

type Ticket = NonNullable<ReturnType<typeof parseIssue>>

type Discussion = Ticket & { comments: string[] }

// Some projects represent the parent and its children with a task list instead of native sub-issues.
function textLinks(issue: Discussion, parent?: Ticket) {
  const links = new Map<number, string>()
  function add(text: string, relation: string) {
    for (const ref of issueReferences(text)) {
      if (ref.repository && ref.repository !== issue.repository) continue
      if (ref.number !== issue.number && !links.has(ref.number)) links.set(ref.number, relation)
    }
  }
  for (const line of issue.body.match(/^Blocked by:.*$/gim) ?? []) add(line, "Blocked by")
  for (const line of parent?.body.match(/^[ \t]*[-*]\s+\[[ xX]\].*$/gm) ?? []) add(line, "Sibling")
  add(issue.body, "Reference")
  for (const comment of issue.comments) add(comment, "Reference")
  return links
}

async function neighbours(issue: Discussion, value: Record<string, unknown>, get: GitHub, signal: AbortSignal) {
  const root = `repos/${issue.repository}/issues`
  const path = `${root}/${issue.number}`
  const related = new Map<string, Related>()
  let incomplete = false

  function add(ticket: Ticket | undefined, relation: string) {
    if (!ticket || ticket.repository !== issue.repository || ticket.ref === issue.ref || related.has(ticket.ref)) return
    if (related.size === RELATED_LIMIT) {
      incomplete = true
      return
    }
    related.set(ticket.ref, {
      ref: ticket.ref, title: ticket.title, description: excerpt(ticket.body, 300), relation,
    })
  }

  async function list(path: string, relation: string) {
    try {
      for (const value of await pages(get, path)) add(parseIssue(value), relation)
    } catch {
      signal.throwIfAborted()
      incomplete = true
    }
  }

  async function named(number: number, relation: string) {
    if (number === issue.number || related.has(`${issue.repository}#${number}`)) return
    try {
      const ticket = parseIssue(await get(`${root}/${number}`))
      add(ticket, relation)
      if (ticket?.repository === issue.repository) return ticket
    } catch {
      signal.throwIfAborted()
      incomplete = true
    }
  }

  const prefix = `https://api.github.com/${root}/`
  const parentURL = String(value.parent_issue_url ?? "").toLowerCase()
  const parent = Number(parentURL.startsWith(prefix) ? parentURL.slice(prefix.length) : /^Part of #(\d+)\b/im.exec(issue.body)?.[1])
  const dependencies = record(value.issue_dependencies_summary) ? value.issue_dependencies_summary : {}
  const children = record(value.sub_issues_summary) ? value.sub_issues_summary : {}
  const lookups: Promise<void>[] = []
  const hasParent = Number.isSafeInteger(parent) && parent > 0
  const parentIssue = hasParent ? named(parent, "Parent") : undefined
  if (hasParent) lookups.push(list(`${root}/${parent}/sub_issues`, "Sibling"))
  if (children.total) lookups.push(list(`${path}/sub_issues`, "Child"))
  if (dependencies.total_blocked_by || dependencies.blocked_by) lookups.push(list(`${path}/dependencies/blocked_by`, "Blocked by"))
  if (dependencies.total_blocking || dependencies.blocking) lookups.push(list(`${path}/dependencies/blocking`, "Blocks"))
  const [map] = await Promise.all([parentIssue, ...lookups])
  const links = [...textLinks(issue, map)].filter(([number]) => !related.has(`${issue.repository}#${number}`))
  const available = RELATED_LIMIT - related.size
  await Promise.all(links.slice(0, available).map(([number, relation]) => named(number, relation)))
  return { related: [...related.values()], incomplete: incomplete || links.length > available }
}

async function pages(get: GitHub, path: string) {
  const result = await get(path, true)
  if (!Array.isArray(result) || !result.every(Array.isArray)) throw new Error("Expected pages of GitHub records")
  return result.flat() as unknown[]
}

export async function readIssue(ref: Issue, get: GitHub, signal: AbortSignal) {
  signal.throwIfAborted()
  const value = await get(`repos/${ref.repository ?? local}/issues/${ref.number}`)
  const issue = parseIssue(value)
  if (!issue || !record(value)) return
  if (issue.number !== ref.number || (ref.repository && issue.repository !== ref.repository)) {
    throw new Error("GitHub returned a different issue")
  }
  const path = `repos/${issue.repository}/issues/${issue.number}`
  const comments: string[] = []
  if (value.comments !== 0) {
    for (const comment of await pages(get, `${path}/comments`)) {
      if (!record(comment) || typeof comment.body !== "string") throw new Error("Expected a GitHub comment body")
      comments.push(excerpt(comment.body, Infinity))
    }
    if (typeof value.comments === "number" && comments.length < value.comments) throw new Error("Incomplete GitHub discussion")
  }
  const links = await neighbours({ ...issue, comments }, value, get, signal)
  return { ...issue, comments, ...links }
}
