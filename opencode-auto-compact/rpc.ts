// The server owns the idle timer and resolves model limits for the active account.
import { Rpc } from "@opencode/plugin/rpc"
import type { Status } from "./core/sidebar.js"

type StatusClient = {
  status(input: { sessionID: string }, options: { location: { directory: string } }): Promise<unknown>
}

// The shared server's default location can belong to a different project.
export async function sessionStatus(rpc: StatusClient, sessionID: string, directory: string) {
  return await rpc.status({ sessionID }, { location: { directory } }) as Status
}

const session = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const limits = {
  window: { type: "number" },
  limit: { type: "number" },
  lifetime: { type: "number" },
  min: { type: "number" },
} as const

export const Compaction = Rpc.define({
  id: "auto-compact",
  methods: {
    status: {
      input: session,
      output: {
        type: "object",
        properties: {
          ...limits,
          size: { type: "number" },
          idleAt: { type: "number" },
          compacting: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
    models: {
      input: session,
      output: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...limits,
            providerID: { type: "string" },
            id: { type: "string" },
            name: { type: "string" },
            account: { type: "string" },
            waitForSubagents: { type: "boolean" },
          },
          required: ["providerID", "id", "limit", "waitForSubagents"],
          additionalProperties: false,
        },
      },
    },
  },
  events: { updated: { schema: session } },
})
