// OpenCode starts the context at the latest completed compaction. Keep the user's words across that
// boundary in memory. Neither the summary nor the transcript rendered as text proves who said what.
import { clip, findToolInput, firstAndNewest, questionAnswers, userMessages, type Message } from "./evidence.ts"
import type { Host, PermissionEvent } from "./host.ts"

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
  const checkpoints = new Map<string, string[]>()

  function earlier(sessionID: string, messages: readonly Message[]): string[] {
    const first = messages[0]
    if (first?.type !== "compaction" || first.status !== "completed") return []
    return checkpoints.get(`${sessionID}:${first.id}`) ?? []
  }

  async function remember(sessionID: string): Promise<void> {
    const messages = await session.context({ sessionID })
    const boundary = messages.findLastIndex((message) => message.type === "compaction" && message.status === "running")
    if (boundary < 0) return
    const { parentID } = await session.get({ sessionID })
    const extract = parentID ? questionAnswers : userMessages
    const words = [...earlier(sessionID, messages), ...extract(messages.slice(0, boundary))]
    const saved = firstAndNewest(words, MAX_SAVED_MESSAGES).map((text) => clip(text, MAX_USER_MESSAGE_CHARS))
    checkpoints.set(`${sessionID}:${messages[boundary].id}`, saved)
    const [oldest] = checkpoints.keys()
    if (checkpoints.size > MAX_CHECKPOINTS) checkpoints.delete(oldest)
  }

  async function rootSession(sessionID: string): Promise<string> {
    const { parentID } = await session.get({ sessionID })
    return parentID ? rootSession(parentID) : sessionID
  }

  async function read({ sessionID, source }: PermissionEvent): Promise<SessionEvidence> {
    const [messages, rootID] = await Promise.all([session.context({ sessionID }), rootSession(sessionID)])
    const root = rootID === sessionID ? messages : await session.context({ sessionID: rootID })
    const fromUser = [...earlier(rootID, root), ...userMessages(root)]
    if (rootID !== sessionID) fromUser.push(...earlier(sessionID, messages), ...questionAnswers(messages))
    return { messages, fromUser, rootID, call: findToolInput(messages, source?.id) }
  }

  return { remember, read }
}
