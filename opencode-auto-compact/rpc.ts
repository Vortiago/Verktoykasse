// Only the server knows whether an idle timer is actually armed.
import { Rpc } from "@opencode/plugin/rpc"

const session = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const Compaction = Rpc.define({
  id: "auto-compact",
  methods: {
    status: {
      input: session,
      output: {
        type: "object",
        properties: {
          window: { type: "number" },
          size: { type: "number" },
          limit: { type: "number" },
          lifetime: { type: "number" },
          min: { type: "number" },
          idleAt: { type: "number" },
          compacting: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: session } },
})
