// What the reviewer sees at first. Only the main reviewer can request more evidence.

export interface ToolCall {
  tool: string
  /** The call's input as JSON. */
  input: string
}

export interface Evidence {
  directory: string
  remotes: string[]
  /** Standing notes from the user's own config folder. */
  userNotes?: string
  instructions: { source: string; text: string }[]
  /** Oldest first, from the root session. */
  userMessages: string[]
  /** The main reviewer can search beyond the messages in its initial prompt. */
  hasEarlierMessages?: boolean
  /** What a parent agent asked of this subagent. */
  delegatedTask?: string
  recentToolCalls: ToolCall[]
  hooks?: string[]
  /** The secret files the call reaches, and the real files an edit changes, if the call does not name them. */
  reaches?: string[]
  action: { action: string; resources: readonly string[]; tool?: string; input?: string }
}

export type EvidenceRequest =
  | { tool: "read_file" | "list_files"; path: string }
  | { tool: "get_evidence"; query: string }

export interface Finding {
  request: EvidenceRequest
  result: string | { userMessages: string[]; results: string[] }
}

export type Inspect = (request: EvidenceRequest) => Promise<Finding["result"]>

export const MAX_REQUESTS = 3

/** The parts of a session message this module reads. */
export interface Message {
  id: string
  type: string
  status?: string
  metadata?: Readonly<Record<string, unknown>>
  text?: string
  content?: readonly {
    type: string
    id?: string
    name?: string
    text?: string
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

const MAX_RECENT_CALLS = 15
const MAX_CALL_INPUT = 400
const READ_ONLY_TOOLS = new Set(["read", "glob", "grep", "skill", "question"])

export function userMessages(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => [...typedText(message), ...questionAnswers([message])])
}

/** In a subagent's session a user message holds the parent agent's text, but only the user answers a question. */
export function questionAnswers(messages: readonly Message[]): string[] {
  return messages.flatMap(toolParts).flatMap((part) => {
    if (part.name !== "question" || part.state?.status !== "completed") return []
    const { input, metadata, content } = part.state
    if (metadata && "answers" in metadata) return selectedAnswers(input, metadata.answers)
    const answer = (content ?? []).flatMap((item) => item.text ?? []).join("\n")
    return answer ? [`[answer to a question] ${answer}`] : []
  })
}

/** OpenCode's text reply leaves out the descriptions the user saw when choosing a label. */
function selectedAnswers(input: unknown, answers: unknown): string[] {
  const questions = (input as { questions?: Question[] } | undefined)?.questions
  if (!Array.isArray(questions) || !Array.isArray(answers)) return []
  return questions.flatMap((item, index) => {
    const choices = answers[index]
    if (typeof item?.question !== "string" || !Array.isArray(item.options) || !Array.isArray(choices)) return []
    if (!choices.length || !choices.every((choice) => typeof choice === "string" && choice.trim())) return []
    const selected = choices.map((answer) => {
      const matches = item.options.filter((option) => option?.label === answer)
      const description = matches.length === 1 ? matches[0].description : undefined
      return { answer, description }
    })
    const exchange = JSON.stringify({ question: item.question, selected })
    return [`[answer to a question] The agent wrote the question and options. The user chose: ${exchange}`]
  })
}

export function typedText(message: Message): string[] {
  if (message.metadata?.source === "tasklist-sidecar") return []
  return message.type === "user" && message.text?.trim() ? [message.text] : []
}

/** Keeps the first message, which usually states the task, and the newest ones. */
export function firstAndNewest(messages: readonly string[], limit: number): string[] {
  return messages.length <= limit ? [...messages] : [...messages.slice(0, 1), ...messages.slice(1 - limit)]
}

export function recentToolCalls(messages: readonly Message[], currentCallID: string | undefined): ToolCall[] {
  return messages
    .flatMap(toolParts)
    .filter((part) => part.id !== currentCallID && !READ_ONLY_TOOLS.has(part.name ?? ""))
    .slice(-MAX_RECENT_CALLS)
    .map((part) => ({
      tool: part.name ?? "unknown",
      input: clip(JSON.stringify(part.state?.input ?? {}), MAX_CALL_INPUT),
    }))
}

export function findToolInput(
  messages: readonly Message[],
  callID: string | undefined,
): { tool: string; input: unknown } | undefined {
  const part = messages.flatMap(toolParts).find((candidate) => candidate.id === callID)
  return part?.name ? { tool: part.name, input: part.state?.input } : undefined
}

/** Cuts the middle out of a long text and says how much is gone, so padding cannot hide either end. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  return `${text.slice(0, half)}[${text.length - 2 * half} characters omitted]${text.slice(-half)}`
}

export function withoutCredentials(remote: string): string {
  return remote.replace(/:\/\/[^/@\s]+@/, "://")
}

function toolParts(message: Message) {
  if (message.type !== "assistant") return []
  return (message.content ?? []).filter((part) => part.type === "tool")
}
