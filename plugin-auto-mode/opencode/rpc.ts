// The terminal can request a session's review activity without reading the server's private log.
import type { Effect } from "./rules.ts"

export interface ReviewStatus {
  action: string
  time: number
  ms: number
  passes: string
  detail: string
  /** Absent while the review is running. */
  effect?: Effect
}

export interface Status {
  /** `misconfigured` when the options are wrong, so every call that needs a review asks the user. */
  mode: "log" | "enforce" | "misconfigured"
  quickModel?: string | null
  fullModel?: string
  backupModel?: string
  timeoutMs?: number
  backupTimeoutMs?: number
  attended?: boolean
  logging?: boolean
  reviews?: ReviewStatus[]
}

const text = { type: "string" } as const
const review = {
  type: "object",
  properties: { action: text, time: { type: "number" }, ms: { type: "number" }, passes: text, detail: text, effect: text },
  required: ["action", "time", "ms", "passes", "detail"],
  additionalProperties: false,
} as const

export const AutoMode = {
  id: "auto-mode",
  methods: {
    status: {
      input: { type: "object", properties: { sessionID: text }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          mode: text, quickModel: { anyOf: [text, { type: "null" }] }, fullModel: text, attended: { type: "boolean" },
          backupModel: text, timeoutMs: { type: "number" }, backupTimeoutMs: { type: "number" },
          logging: { type: "boolean" }, reviews: { type: "array", items: review },
        },
        required: ["mode"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} as const
