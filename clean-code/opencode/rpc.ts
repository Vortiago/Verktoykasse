// Only the session ID travels in events. The terminal reads the latest review from its own location.
import type { Finding, ReviewResult } from "./reviewer.ts"

// The terminal gives the server time to compare files before recovering a missed status update.
export const COMPARISON_TIMEOUT_MS = 15_000

export interface Status {
  state: "idle" | "pending" | "running" | "overdue" | "baseline" | ReviewResult["state"]
  model: string
  durationMs: number
  remainingMs?: number
  files: string[]
  findings: Omit<Finding, "quote">[]
}

const text = { type: "string" } as const
const session = { type: "object", properties: { sessionID: text }, additionalProperties: false } as const
const finding = {
  type: "object",
  properties: { path: text, line: { type: "integer" }, rule: text, reason: text, fix: text },
  required: ["path", "line", "rule", "reason", "fix"],
  additionalProperties: false,
} as const

export const ReviewRPC = {
  id: "clean-code-review",
  methods: {
    status: {
      input: session,
      output: {
        type: "object",
        properties: {
          state: text, model: text, durationMs: { type: "number" }, remainingMs: { type: "number" },
          files: { type: "array", items: text }, findings: { type: "array", items: finding },
        },
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: { ...session, required: ["sessionID"] } } },
} as const
