// What the reviewer sees, and how it is taken from a session. Assistant text and tool output are left
// out, so text the agent wrote or fetched cannot argue for a call.

export interface ToolCall {
  tool: string
  /** The call's input as JSON. */
  input: string
}

export interface Script {
  path: string
  content: string
}

export interface Evidence {
  directory: string
  remotes: string[]
  /** Standing notes from the user's own config folder. */
  userNotes?: string
  instructions: { source: string; text: string }[]
  /** Oldest first, from the root session. */
  userMessages: string[]
  /** What a parent agent asked of this subagent. */
  delegatedTask?: string
  recentToolCalls: ToolCall[]
  scripts: Script[]
  /** The secret files the call reaches, and the real files an edit changes, if the call does not name them. */
  reaches?: string[]
  action: { action: string; resources: readonly string[]; tool?: string; input?: string }
}

/** The parts of a session message this module reads. */
export interface Message {
  id: string
  type: string
  text?: string
  content?: readonly {
    type: string
    id?: string
    name?: string
    text?: string
    state?: { status: string; input?: unknown; content?: readonly { type: string; text?: string }[] }
  }[]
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
    const answer = (part.state.content ?? []).flatMap((item) => item.text ?? []).join("\n")
    return answer ? [`[answer to a question] ${answer}`] : []
  })
}

export function typedText(message: Message): string[] {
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
  return (message.content ?? []).filter((part) => part.type === "tool")
}
