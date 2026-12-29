// Reading the cached pitch and asking for a new one are separate operations.
import { Rpc } from "@opencode/plugin/rpc"
import type { Summary } from "../../jobs/summary/index.ts"

export interface SummaryTimes {
  updatedAt?: number
  checkedAt?: number
}

export interface Status extends SummaryTimes {
  summary?: Summary
  busy: boolean
  problem?: string
  model: string
  effort?: string
}

const text = { type: "string" } as const
const timestamp = { type: "integer" } as const
const strings = { type: "array", items: text } as const
const session = {
  type: "object",
  properties: { sessionID: text },
  required: ["sessionID"],
  additionalProperties: false,
} as const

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
      input: session,
      output: {
        type: "object",
        properties: {
          summary, updatedAt: timestamp, checkedAt: timestamp,
          busy: { type: "boolean" }, problem: text, model: text, effort: text,
        },
        additionalProperties: false,
      },
    },
    refresh: { input: session, output: { type: "object", additionalProperties: false } },
  },
  events: { updated: { schema: session } },
})
