// Turns OpenCode's messages into the plain ones the sidecar reads.
import type { SessionMessageInfo } from "@opencode/client"
import { formatToolCall } from "../jobs/tasklist/prompt.js"
import { isSidecarPrompt, reminderMetadata } from "../sidecar-core/reminder.ts"
import type { Message } from "../sidecar-core/sidecar.js"
import { MESSAGE_CHARS, shorten } from "../sidecar-core/transcript.js"

export const REMINDER_METADATA = reminderMetadata("tasklist-sidecar")

type AssistantMessage = Extract<SessionMessageInfo, { type: "assistant" }>
type ToolPart = Extract<AssistantMessage["content"][number], { type: "tool" }>

/** Only an explicit review can use a compaction summary as evidence of earlier results. */
export function toMessages(infos: readonly SessionMessageInfo[], mode?: "refresh"): Message[] {
  return infos.flatMap((info): Message[] => {
    switch (info.type) {
      case "user":
        return [message(info.id, promptRole(info), info.text)]
      case "synthetic":
        return [message(info.id, "notice", info.text)]
      case "compaction":
        if (mode !== "refresh" || info.status !== "completed" || !info.summary.trim()) return []
        return [{ ...message(info.id, "notice", info.summary), contextOnly: true }]
      case "assistant":
        return assistantMessages(info)
      default:
        return []
    }
  })
}

/** Only this sidecar's own reminder counts towards its limit. */
function promptRole(info: Extract<SessionMessageInfo, { type: "user" }>): Message["role"] {
  if (info.metadata?.source === REMINDER_METADATA.source) return "reminder"
  return isSidecarPrompt(info) ? "notice" : "user"
}

function message(id: string, role: Message["role"], text: string): Message {
  return { id, role, text: shorten(text, MESSAGE_CHARS), isComplete: true }
}

// One message per part, because the assistant's own words can ask for work and a tool's output cannot.
function assistantMessages(info: AssistantMessage): Message[] {
  const isComplete = info.time.completed !== undefined
  const messages = info.content.flatMap((part, index): Message[] => {
    const id = `${info.id}:${index}`
    if (part.type === "text") return [{ ...message(id, "assistant", part.text), isComplete }]
    return part.type === "tool" ? [{ ...message(id, "tool", toolText(part)), isComplete }] : []
  })
  if (info.error) messages.push(message(`${info.id}:error`, "notice", `Stopped by an error: ${info.error.message}`))
  return messages
}

function toolText({ name, state }: ToolPart): string {
  const { input, status } = state
  if (status === "error") return formatToolCall({ name, input, status, output: state.error.message })
  if (status !== "completed") return formatToolCall({ name, input, status })
  const output = state.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  // A shell command that fails still completes as a tool, so its exit code is the result.
  const exit = typeof state.metadata?.exit === "number" ? ` (exit ${state.metadata.exit})` : ""
  return formatToolCall({ name, input, status: status + exit, output })
}
