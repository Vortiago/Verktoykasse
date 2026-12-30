import { Rpc } from "@opencode/plugin/rpc"
import { SESSION_INPUT } from "../sidecar-core/session.ts"
import { STATUS_PROPERTIES, type SidecarStatus } from "../sidecar-core/settings.js"

export interface WireTask {
  id: string
  subject: string
  status: import("../jobs/tasklist/tasks.js").Status
  source: string
  completionOrder?: number
}

export interface WireList extends SidecarStatus {
  tasks: WireTask[]
  refreshing?: boolean
  updating?: boolean
}

/** The contract between the server half and the sidebar. */
export const TasklistSidecar = Rpc.define({
  id: "tasklist-sidecar",
  methods: {
    list: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          refreshing: { type: "boolean" },
          updating: { type: "boolean" },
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
          ...STATUS_PROPERTIES,
        },
        required: ["tasks", "model"],
        additionalProperties: false,
      },
    },
    refresh: { input: SESSION_INPUT, output: { type: "object", additionalProperties: false } },
    sendOpen: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"],
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
