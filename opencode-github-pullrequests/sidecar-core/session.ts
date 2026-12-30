// canonical source: sidecar-core/session.ts@2a2063d sha256:cd6fd4ac3192349ad35075d6ed35862c3cf637a033c6df7a9b489bed66320959 - @generated vendored copy, do not edit here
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
