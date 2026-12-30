// Reading the cached pitch and asking for a new one are separate operations.
import { Rpc } from "@opencode/plugin/rpc"
import { SESSION_INPUT } from "../../sidecar-core/session.ts"
import { STATUS_PROPERTIES, type SidecarStatus } from "../../sidecar-core/settings.js"
import type { Summary } from "../../jobs/summary/index.ts"

export interface SummaryTimes {
  updatedAt?: number
  checkedAt?: number
}

export interface Status extends SummaryTimes, SidecarStatus {
  summary?: Summary
  busy: boolean
}

const text = { type: "string" } as const
const timestamp = { type: "integer" } as const
const strings = { type: "array", items: text } as const

const summary = {
  type: "object",
  properties: {
    headline: text,
    pitch: text,
    markdown: { type: "boolean" },
    results: {
      type: "object",
      properties: { scope: text, columns: strings, rows: { type: "array", items: strings } },
      required: ["columns", "rows"],
      additionalProperties: false,
    },
  },
  required: ["headline", "pitch"],
  additionalProperties: false,
} as const

export const SummarySidecar = Rpc.define({
  id: "summary-sidecar",
  methods: {
    get: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          summary, updatedAt: timestamp, checkedAt: timestamp,
          busy: { type: "boolean" }, ...STATUS_PROPERTIES,
        },
        additionalProperties: false,
      },
    },
    refresh: { input: SESSION_INPUT, output: { type: "object", additionalProperties: false } },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
