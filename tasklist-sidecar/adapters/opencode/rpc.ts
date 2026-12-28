import { Rpc } from "@opencode/plugin/rpc"

export interface WireTask {
  id: string
  subject: string
  status: import("../../jobs/tasklist/tasks.js").Status
  source: string
  completionOrder?: number
}

export interface WireList {
  tasks: WireTask[]
  /** The sidecar's model, as `provider/model`. */
  model: string
  /** Absent when the model uses its own default. */
  effort?: string
  /** Why the last look failed. Absent when it worked. */
  problem?: string
}

const SESSION_INPUT = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

/** The contract between the server half and the sidebar. */
export const TasklistSidecar = Rpc.define({
  id: "tasklist-sidecar",
  methods: {
    list: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                subject: { type: "string" },
                status: { type: "string" },
                source: { type: "string" },
                completionOrder: { type: "integer" },
              },
              required: ["id", "subject", "status", "source"],
              additionalProperties: false,
            },
          },
          model: { type: "string" },
          effort: { type: "string" },
          problem: { type: "string" },
        },
        required: ["tasks", "model"],
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
