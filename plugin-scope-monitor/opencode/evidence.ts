// Keep the user's words and observed decisions independent of summaries, plans and tool output.
import type { SessionMessageInfo } from "@opencode/client"
import type { Evidence } from "../jobs/scope/review.ts"
import { isSidecarPrompt } from "../sidecar-core/reminder.ts"
import { shorten } from "../sidecar-core/transcript.js"

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type Call = Extract<Assistant["content"][number], { type: "tool" }>
export type Request = { id: string; text: string; question?: string }

// Reserve the original request and leave room for corrections and a recent batch of edits.
const REQUESTS = 10
const REQUEST_CHARS = 1_200
const SAVED_REQUEST_CHARS = 12_000
const WORK_ITEMS = 8
const WORK_CHARS = 900
const DECISIONS = 6
const ISSUES = 2
const ISSUE_CHARS = 1_600
const FILE_STEPS = 3
const FILES_PER_STEP = 8
const PRIVATE_FILE = /(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials(?:\.\w+)?|id_(?:rsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i
const PRIVATE_TEXT = /-----BEGIN [\w ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|authorization|secret)["']?\s*[:=]/i

export function excerpt(text: string, limit: number) {
  const filtered = text.replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, "[redacted]")
  const lines = filtered.split(/\r?\n/).map(line => PRIVATE_TEXT.test(line) ? "[redacted]" : line.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "))
  return shorten(lines.join("\n").trim(), limit)
}

export function newHistory(issueSource: "transcript" | "github" = "transcript") {
  return {
    issueSource, requests: new Map<string, Request>(), decisions: new Map<string, string>(), issues: new Map<string, string>(),
  }
}
type History = ReturnType<typeof newHistory>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Replaying an overlapping window must put retained entries back in transcript order.
function append<T>(entries: Map<string, T>, id: string, value: T) {
  entries.delete(id)
  entries.set(id, value)
}

function answers(part: Call, requests: Map<string, Request>) {
  if (part.state.status !== "completed") return
  const questions = part.state.input.questions
  const selected = part.state.metadata?.answers
  if (!Array.isArray(questions) || !Array.isArray(selected)) return
  for (const [index, question] of questions.entries()) {
    const choices: unknown = selected[index]
    if (!record(question) || typeof question.question !== "string" || !Array.isArray(choices)) continue
    for (const [position, text] of choices.entries()) {
      if (typeof text !== "string" || !text.trim()) continue
      const id = `${part.id}:${index}:${position}`
      append(requests, id, { id, text: excerpt(text, REQUEST_CHARS), question: excerpt(question.question, WORK_CHARS) })
    }
  }
}

// Only a structured issue the user named can supply background for a short request such as "Implement #42".
function issue(part: Call, history: History) {
  if (part.state.status !== "completed" || part.state.metadata?.exit) return
  const command = part.state.input.command
  if (typeof command !== "string" || !/^gh\s+issue\s+view\s/.test(command)) return
  const output = part.state.content.flatMap(item => item.type === "text" ? [item.text] : []).join("")
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return // The interactive view is free text and cannot identify the fields.
  }
  if (!record(value) || typeof value.number !== "number" || !Number.isSafeInteger(value.number) ||
    typeof value.title !== "string" || typeof value.body !== "string") return
  const reference = new RegExp(`(?:#|/issues/)${value.number}\\b`)
  if (![...history.requests.values()].some(request => reference.test(request.text))) return
  append(history.issues, part.id, excerpt(`Issue #${value.number}: ${value.title}\n${value.body}`, ISSUE_CHARS))
}

function edit(part: Call) {
  if (part.state.status !== "completed") return
  const { path, patchText, newString, content } = part.state.input
  if (part.name === "patch" && typeof patchText === "string") {
    const lines = patchText.split(/\r?\n/)
    for (const line of lines) {
      const file = /^\*\*\* (?:(?:Update|Add|Delete) File|Move to): (.+)$/.exec(line)
      if (file && PRIVATE_FILE.test(file[1].trim())) return
    }
    return lines.filter(line => /^(?:\*\*\* (?:Update|Add|Delete) File:|\+|-)/.test(line)).join("\n")
  }
  if (typeof path !== "string" || PRIVATE_FILE.test(path)) return
  if (part.name === "edit" && typeof newString === "string") return `Edit ${path}: ${newString}`
  if (part.name === "write" && typeof content === "string") return `Write ${path}: ${content}`
}

function keepNewest<T>(entries: Map<string, T>, count: number) {
  while (entries.size > count) entries.delete(entries.keys().next().value!)
}

function userRequest(message: Extract<SessionMessageInfo, { type: "user" }>) {
  if (isSidecarPrompt(message) || message.metadata?.sessionOrigin) return false
  return message.text.trim() && !/^(?:<conversation-checkpoint>|<background-result\b|Automatic check from the task list,|Automatic GitHub update for |You have \d+ tasks left\. Here is the current state:)/.test(message.text.trimStart())
}

export function collect(history: History, messages: readonly SessionMessageInfo[]): Evidence {
  const work = new Map<string, string>()
  const files: string[] = []
  for (const message of messages) {
    if (message.type === "user" && userRequest(message)) {
      append(history.requests, message.id, { id: message.id, text: excerpt(message.text, SAVED_REQUEST_CHARS) })
      work.clear()
      files.length = 0
    }
    if (message.type !== "assistant") continue
    for (const [index, part] of message.content.entries()) {
      const id = `${message.id}:${index}`
      if (part.type === "text" && part.text.trim()) {
        const text = excerpt(part.text.trim(), WORK_CHARS)
        work.set(id, text)
        if (/\b(reject\w*|fail\w*|revert\w*|abandon\w*|ruled out|side effects?|instead)\b/i.test(text)) {
          append(history.decisions, id, text)
        }
      }
      if (part.type !== "tool") continue
      if (part.name === "question" && part.state.status === "completed") {
        answers(part, history.requests)
        work.clear()
        files.length = 0
      }
      if (part.name === "shell" && history.issueSource === "transcript") issue(part, history)
      const change = edit(part)
      if (change && !PRIVATE_TEXT.test(change)) work.set(id, shorten(change, WORK_CHARS))
    }
    // Concurrent writes can appear in a snapshot. A path alone cannot justify a warning.
    const paths = message.snapshot?.files?.filter(path => !PRIVATE_FILE.test(path)).slice(0, FILES_PER_STEP)
    if (paths?.length) files.push(shorten(`Files observed during a step: ${paths.join(", ")}`, WORK_CHARS))
  }
  const requests = [...history.requests.values()]
  if (requests.length > REQUESTS) {
    for (const old of requests.splice(1, requests.length - REQUESTS)) history.requests.delete(old.id)
  }
  keepNewest(history.issues, ISSUES)
  keepNewest(history.decisions, DECISIONS)
  keepNewest(work, WORK_ITEMS)
  return {
    requests: requests.map(({ text, question }) => question ? { text, question } : { text: shorten(text, REQUEST_CHARS) }),
    context: [
      ...history.issues.values(),
      ...[...history.decisions].filter(([id]) => !work.has(id)).map(([, text]) => text),
      ...files.slice(-FILE_STEPS),
    ],
    work: [...work.values()],
  }
}
