// Which sessions a sidecar follows, and how its RPC contract names one.
import type { SessionInfo } from "@opencode/client"

/** Each location has its own copy of a plugin, and a subagent's work is part of its parent's. */
export function isOwnRootSession({ parentID, time, location }: SessionInfo, directory: string) {
  return !parentID && time.archived === undefined && location.directory === directory
}

export const isBusy = ({ time }: Pick<SessionInfo, "time">) => (time.busy ?? 0) > (time.idle ?? 0)

/** The input of an RPC method, and the payload of an RPC event, that concern one session. */
export const SESSION_INPUT = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const
