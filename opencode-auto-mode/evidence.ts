// What the reviewer sees at first. Only the main reviewer can request more evidence.
import type { ToolSource } from "./host.ts"
import { isSidecarPrompt } from "./sidecar-core/reminder.ts"

export interface PriorInput {
  tool: string
  input: unknown
  /** OpenCode can mark a shell call as completed even when the command failed. */
  failed?: boolean
}

export interface ToolCall {
  tool: string
  /** JSON, or a marked preview when the input does not fit. */
  input: string
  /** Valid only within this review. */
  inputRef?: number
}

export interface Evidence {
  directory: string
  remotes: string[]
  /** Standing notes from the user's own config folder. */
  userNotes?: string
  instructions: { source: string; text: string }[]
  /** Root instructions and the user's answers, oldest first. */
  userMessages: UserMessage[]
  /** The main reviewer can search beyond the messages in its initial prompt. */
  hasEarlierMessages?: boolean
  /** What a parent agent asked of this subagent. */
  delegatedTask?: string
  recentToolCalls: ToolCall[]
  hooks?: string[]
  /** The only absolute path read_file accepts for this review. */
  temporaryScript?: string
  /** A recent commit followed a git add that named a secret in the same folder. */
  possibleSecretPush?: boolean
  /** The secret files the call reaches, and the real files an edit changes, if the call does not name them. */
  reaches?: string[]
  action: { action: string; resources: readonly string[]; tool?: string; input?: string }
}

export type EvidenceRequest =
  | { tool: "read_file" | "list_files"; path: string }
  | { tool: "get_evidence"; query: string }
  | { tool: "get_evidence"; inputRef: number }

export type Lookup = EvidenceRequest | { tool: "read_file"; paths: string[] }

type EvidenceResult = string | { userMessages: UserMessage[]; results: string[] }

export interface Finding {
  request: EvidenceRequest
  /** Null withholds both the contents and the reason a file was unavailable. */
  result: EvidenceResult | null
}

export type Inspect = (request: EvidenceRequest) => Promise<EvidenceResult>

export const MAX_REQUESTS = 5
// Related files share a round trip. Each still needs its own permission check.
export const MAX_FILES_PER_REQUEST = 5
export const MAX_ARGUMENT_CHARS = 512
export const MAX_ACTION_CHARS = 20_000
export const MAX_USER_MESSAGE_CHARS = 4_000
const MAX_EXCERPT = 1_000
const OMITTED_ANSWER = "[question and answer omitted: too long]"

/** The parts of a session message this module reads. */
export interface Message {
  id: string
  type: string
  time?: { created: number }
  status?: string
  metadata?: Readonly<Record<string, unknown>>
  text?: string
  content?: readonly {
    type: string
    id?: string
    name?: string
    text?: string
    time?: { created: number; completed?: number }
    state?: {
      status: string
      input?: unknown
      metadata?: Readonly<Record<string, unknown>>
      content?: readonly { type: string; text?: string }[]
    }
  }[]
}

interface Question {
  question: string
  options: { label: string; description: string }[]
}

export type UserMessage = string | { agent: Question; user: string[] }

export interface UserEntry {
  message: UserMessage
  time?: number
}

export function messagePreview(message: UserMessage): UserMessage {
  return typeof message === "string" ? clip(message, MAX_USER_MESSAGE_CHARS) : message
}

const MAX_RECENT_CALLS = 15
const MAX_CALL_INPUT = 400
const READ_ONLY_TOOLS = new Set(["read", "glob", "grep", "skill", "question"])

// OpenCode can still have the previous history reader in memory while it loads a local edit.
export function userMessages(messages: readonly Message[]): UserMessage[] {
  return userEntries(messages).map(({ message }) => message)
}

export function questionAnswers(messages: readonly Message[]): UserMessage[] {
  return answerEntries(messages).map(({ message }) => message)
}

export function userEntries(messages: readonly Message[]): UserEntry[] {
  return messages.flatMap((message) => [
    ...typedText(message).map((text) => ({ message: text, time: message.time?.created })),
    ...answerEntries([message]),
  ])
}

/** In a subagent's session a user message holds the parent agent's text, but only the user answers a question. */
export function answerEntries(messages: readonly Message[]): UserEntry[] {
  return messages.flatMap((message) => toolParts(message).flatMap((part) => {
    if (part.name !== "question" || part.state?.status !== "completed") return []
    const time = part.time?.completed ?? part.time?.created ?? message.time?.created
    const { input, metadata, content } = part.state
    if (metadata && "answers" in metadata) return selectedAnswers(input, metadata.answers).map((message) => ({ message, time }))
    const answer = (content ?? []).flatMap((item) => item.text ?? []).join("\n")
    if (!answer) return []
    const rendered = `[answer to a question] ${answer}`
    return [{ message: rendered.length <= MAX_USER_MESSAGE_CHARS ? rendered : OMITTED_ANSWER, time }]
  }))
}

/** OpenCode's text reply leaves out the descriptions the user saw when choosing a label. */
function selectedAnswers(input: unknown, answers: unknown): UserMessage[] {
  const questions = (input as { questions?: Question[] } | undefined)?.questions
  if (!Array.isArray(questions) || !Array.isArray(answers)) return []
  return questions.flatMap<UserMessage>((item, index) => {
    const choices = answers[index]
    if (typeof item?.question !== "string" || !Array.isArray(item.options) || !Array.isArray(choices)) return []
    if (!choices.length || !choices.every((choice) => typeof choice === "string" && choice.trim())) return []
    const options = choices.flatMap((answer) => {
      const matches = item.options.filter((option) => option?.label === answer)
      if (matches.length !== 1 || typeof matches[0].description !== "string") return []
      return [{ label: answer, description: matches[0].description }]
    })
    const exchange = { agent: { question: item.question, options }, user: choices }
    if (item.question.length <= MAX_USER_MESSAGE_CHARS && JSON.stringify(exchange).length <= MAX_USER_MESSAGE_CHARS) return [exchange]
    // Keep a short refusal even when the agent's question is too long. Never clip the user's answer.
    const reply = { agent: { question: "[question omitted: too long]", options: [] }, user: choices }
    return [JSON.stringify(reply).length <= MAX_USER_MESSAGE_CHARS ? reply : OMITTED_ANSWER]
  })
}

export function typedText(message: Message): string[] {
  if (isSidecarPrompt(message)) return []
  return message.type === "user" && message.text?.trim() ? [message.text] : []
}

/** Keeps the first message, which usually states the task, and the newest ones. */
export function firstAndNewest<T>(messages: readonly T[], limit: number): T[] {
  return messages.length <= limit ? [...messages] : [...messages.slice(0, 1), ...messages.slice(1 - limit)]
}

/** Call ids can repeat across assistant messages. */
export function toolPart(messages: readonly Message[], source?: ToolSource | string) {
  if (!source) return
  const id = typeof source === "string" ? source : source.id
  const scope = typeof source === "string" ? messages : messages.filter((message) => message.id === source.messageID)
  const parts = scope.flatMap(toolParts).filter((part) => part.id === id)
  return parts.length === 1 ? parts[0] : undefined
}

export function findToolInput(messages: readonly Message[], source?: ToolSource | string) {
  const part = toolPart(messages, source)
  return part?.name ? { tool: part.name, input: part.state?.input } : undefined
}

export function priorInputs(messages: readonly Message[], source?: ToolSource): PriorInput[] {
  const current = toolPart(messages, source)
  if (!current) return []
  const calls = messages.flatMap(toolParts)
  return calls.slice(0, calls.indexOf(current))
    .filter((part) => part.state?.status === "completed" && !READ_ONLY_TOOLS.has(part.name ?? ""))
    .slice(-MAX_RECENT_CALLS)
    .map((part) => ({
      tool: part.name ?? "unknown", input: part.state?.input,
      ...(part.state?.metadata?.exit ? { failed: true } : {}),
    }))
}

/** Only clipped, shareable inputs get a reference. The originals never enter the initial prompt. */
export function previewInputs(calls: readonly ToolCall[]) {
  const originals = new Map<number, string>()
  const recentToolCalls = calls.map(({ tool, input }, index): ToolCall => {
    if (input.length <= MAX_CALL_INPUT) return { tool, input }
    const inputRef = index + 1
    originals.set(inputRef, input)
    return { tool, input: clip(input, MAX_CALL_INPUT), inputRef }
  })
  function originalInput(inputRef: number): string {
    const input = originals.get(inputRef)
    if (!input) throw new Error("requested tool input is unavailable")
    return input
  }
  return { recentToolCalls, originalInput }
}

/** Cuts the middle out of a long text and says how much is gone, so padding cannot hide either end. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  return `${text.slice(0, half)}[${text.length - 2 * half} characters omitted]${text.slice(-half)}`
}

/** Keep the match and enough surrounding text to show a condition or restriction. */
export function excerpt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - Math.floor((MAX_EXCERPT - length) / 2))
  const end = start + MAX_EXCERPT
  return `${start ? "[…]" : ""}${text.slice(start, end)}${end < text.length ? "[…]" : ""}`
}

export function withoutCredentials(remote: string): string {
  return remote.replace(/:\/\/[^/@\s]+@/, "://")
}

function toolParts(message: Message) {
  if (message.type !== "assistant") return []
  return (message.content ?? []).filter((part) => part.type === "tool")
}
