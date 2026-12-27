// OpenCode starts the context at the latest completed compaction. Keep the user's words across that
// boundary in memory. Neither the summary nor the transcript rendered as text proves who said what.
import { answerEntries, clip, findToolInput, firstAndNewest, userEntries, type Message, type UserEntry } from "./evidence.ts"
import type { Host, PermissionEvent, SessionEvent } from "./host.ts"

const MAX_CHECKPOINTS = 20
const MAX_SAVED_MESSAGES = 50
export const MAX_USER_MESSAGE_CHARS = 4_000

export interface SessionEvidence {
  messages: readonly Message[]
  fromUser: string[]
  rootID: string
  call: ReturnType<typeof findToolInput>
}

export function sessionHistory(session: Host["session"]) {
  const checkpoints = new Map<string, { firstID: string; entries: UserEntry[] }>()

  function earlier(sessionID: string, messages: readonly Message[]): UserEntry[] {
    const first = messages[0]
    if (first?.type !== "compaction" || first.status !== "completed") return []
    return checkpoints.get(`${sessionID}:${first.id}`)?.entries ?? []
  }

  async function remember(sessionID: string, expectedFirstID?: string): Promise<void> {
    const [messages, { parentID }] = await Promise.all([session.context({ sessionID }), session.get({ sessionID })])
    const firstID = messages[0]?.id
    if (!firstID || (expectedFirstID && firstID !== expectedFirstID)) return
    const boundary = messages.findLastIndex((message) => message.type === "compaction" && message.status === "running")
    const extract = parentID ? answerEntries : userEntries
    const words = [...earlier(sessionID, messages), ...extract(boundary < 0 ? messages : messages.slice(0, boundary))]
    const entries = firstAndNewest(words, MAX_SAVED_MESSAGES).map(({ time, text }) => ({
      time, text: clip(text, MAX_USER_MESSAGE_CHARS),
    }))
    // A background summary has no message id until OpenCode applies it.
    checkpoints.set(`${sessionID}:${messages[boundary]?.id ?? ""}`, { firstID, entries })
    const [oldest] = checkpoints.keys()
    if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(oldest)
  }

  async function onEvent(event: SessionEvent): Promise<void> {
    const { sessionID } = event.data
    const pending = `${sessionID}:`
    if (event.type === "session.deleted") {
      for (const key of checkpoints.keys()) if (key.startsWith(pending)) checkpoints.delete(key)
      return
    }
    const saved = checkpoints.get(pending)
    if (!saved || (event.type === "session.tool.success" && !event.data.metadata?.answers)) return
    checkpoints.delete(pending)
    if (event.type === "session.inbox.delivered" || event.type === "session.tool.success") {
      // A later restriction can arrive while the summary waits. Discard the stale copy even if the refresh fails.
      return remember(sessionID, saved.firstID)
    }
    if (event.type !== "session.compaction.started" || event.data.reason !== "auto") return
    // OpenCode's SessionMessage.ID.fromEvent gives automatic compactions the start event's id with a msg_ prefix.
    const id = event.id.replace(/^evt_/, "msg_")
    checkpoints.set(`${pending}${id}`, saved)
  }

  async function rootSession(sessionID: string): Promise<string> {
    const { parentID } = await session.get({ sessionID })
    return parentID ? rootSession(parentID) : sessionID
  }

  async function read({ sessionID, source }: PermissionEvent): Promise<SessionEvidence> {
    const [messages, rootID] = await Promise.all([session.context({ sessionID }), rootSession(sessionID)])
    const root = rootID === sessionID ? messages : await session.context({ sessionID: rootID })
    const entries = [...earlier(rootID, root), ...userEntries(root)]
    if (rootID !== sessionID) {
      entries.push(...earlier(sessionID, messages), ...answerEntries(messages))
      entries.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    }
    const fromUser = entries.map(({ text }) => text)
    return { messages, fromUser, rootID, call: findToolInput(messages, source) }
  }

  return { remember, read, onEvent }
}
