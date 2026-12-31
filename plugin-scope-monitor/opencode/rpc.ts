// Expose counts and health to the footer without sending conversation excerpts to clients.
import { Rpc } from "@opencode/plugin/rpc"
import { SESSION_INPUT } from "../sidecar-core/session.ts"
import { STATUS_PROPERTIES, type SidecarStatus } from "../sidecar-core/settings.js"

export interface Status extends Partial<SidecarStatus> {
  state: "off" | "on" | "checking" | "error"
  checks: number
  nudges: number
}

export const ScopeMonitor = Rpc.define({
  id: "scope-monitor",
  methods: {
    status: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["off", "on", "checking", "error"] },
          checks: { type: "integer" },
          nudges: { type: "integer" },
          ...STATUS_PROPERTIES,
        },
        required: ["state", "checks", "nudges"],
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
