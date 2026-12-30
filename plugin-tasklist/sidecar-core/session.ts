// canonical source: sidecar-core/session.ts@4000ae9 sha256:a370b048160448826552c6f213ee2662c87838c09b05c9c743bc2d810a2c6086 - @generated vendored copy, do not edit here
// Which sessions a sidecar follows, and how its RPC contract names one.
import type { SessionInfo } from "@opencode/client"
import type { Context } from "@opencode/plugin/promise/plugin"

/** Each location has its own copy of a plugin, and a subagent's work is part of its parent's. */
export function isOwnRootSession({ parentID, time, location }: SessionInfo, directory: string) {
  return !parentID && time.archived === undefined && location.directory === directory
}

export const isBusy = ({ time }: Pick<SessionInfo, "time">) => (time.busy ?? 0) > (time.idle ?? 0)

type SessionQuery = Omit<NonNullable<Parameters<Context["session"]["list"]>[0]>, "cursor">

/** Every session that the query finds. OpenCode gives them in pages. */
export async function* listSessions({ session }: Pick<Context, "session">, query: SessionQuery, signal: AbortSignal) {
  let cursor: string | undefined
  do {
    const page = await session.list({ ...query, cursor }, { signal })
    for (const info of page.data) {
      if (signal.aborted) return
      yield info
    }
    cursor = page.cursor?.next ?? undefined
  } while (cursor && !signal.aborted)
}

/** The input of an RPC method, and the payload of an RPC event, that concern one session. */
export const SESSION_INPUT = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const
