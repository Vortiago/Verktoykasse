// Only the visible conversation and short excerpts of completed commands can supply evidence.
import type { SessionMessageInfo } from "@opencode/client"
import { isSidecarPrompt } from "../../sidecar-core/reminder.ts"
import type { Message } from "../../sidecar-core/sidecar.js"
import { shorten } from "../../sidecar-core/transcript.js"

const MESSAGE_CHARS = 6_000
const RESULT_CHARS = 1_500

function isUserRequest(info: SessionMessageInfo) {
  return info.type === "user" && !isSidecarPrompt(info) && Boolean(info.text.trim())
}

export function atDelivery(infos: readonly SessionMessageInfo[], inboxID: string) {
  const index = infos.findIndex(info => info.id === inboxID && isUserRequest(info))
  if (index !== -1) return toMessages(infos.slice(0, index + 1))
}

export function atTurnEnd(infos: readonly SessionMessageInfo[], endedAt = Infinity) {
  // A queued request can reach the transcript before the previous turn's event reaches us.
  const end = infos.findLastIndex(info => info.type !== "user" && (info.time?.created ?? 0) <= endedAt)
  // A manual compaction also ends an execution. Only a model turn can have new findings.
  let index = end
  if (infos[index]?.type === "idle") index--
  for (; index >= 0 && infos[index].type !== "idle"; index--) {
    const info = infos[index]
    if (info.type === "assistant" && info.time.completed !== undefined && info.time.completed <= endedAt) {
      return toMessages(infos.slice(0, end + 1))
    }
  }
}

export function toMessages(infos: readonly SessionMessageInfo[]): Message[] {
  const messages: Message[] = []
  function add(id: string, role: Message["role"], text: string) {
    if (text.trim()) messages.push({ id, role, text: shorten(text.trim(), role === "tool" ? RESULT_CHARS : MESSAGE_CHARS), isComplete: true })
  }

  for (const info of infos) {
    if (info.type === "user" && isUserRequest(info)) add(info.id, "user", info.text)
    if (info.type === "compaction" && info.status === "completed") add(info.id, "notice", info.summary)
    if (info.type === "shell" && info.status === "exited" && info.exit === 0 && info.output) {
      add(info.id, "tool", info.output.output)
    }
    if (info.type !== "assistant" || info.time.completed === undefined) continue
    for (const [index, part] of info.content.entries()) {
      const id = `${info.id}:${index}`
      if (part.type === "text") add(id, "assistant", part.text)
      if (part.type !== "tool" || part.name !== "shell" || part.state.status !== "completed") continue
      if (part.state.metadata?.exit) continue
      add(id, "tool", part.state.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n"))
    }
  }
  return messages
}
