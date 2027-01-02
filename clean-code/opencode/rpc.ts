// Only the session ID travels in events. The terminal reads the latest review from its own location.
import type { Finding, ReviewResult } from "./reviewer.ts"

// The terminal gives the server time to compare files before recovering a missed status update.
export const COMPARISON_TIMEOUT_MS = 15_000

export function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�")
}

export type Outcome = ReviewResult["state"] | "baseline" | "no-changes" | "delivery-failed"

export type HistoryEntry = {
  finishedAt: number
  durationMs: number
  state: Outcome
  model: string
  modelCalls: number
  findingCount: number
}

export interface Status {
  state: "idle" | "pending" | "running" | "overdue" | Outcome
  model: string
  durationMs: number
  remainingMs?: number
  files: string[]
  findings: Omit<Finding, "quote">[]
  historyEnabled?: boolean
  history?: HistoryEntry[]
  historyUnavailable?: boolean
}

const text = { type: "string" } as const
const count = { type: "integer", minimum: 0 } as const
const session = { type: "object", properties: { sessionID: text }, additionalProperties: false } as const
const entry = {
  type: "object",
  properties: { finishedAt: count, durationMs: count, state: text, model: text, modelCalls: count, findingCount: count },
  required: ["finishedAt", "durationMs", "state", "model", "modelCalls", "findingCount"],
  additionalProperties: false,
} as const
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
      input: { ...session, properties: { ...session.properties, includeHistory: { type: "boolean" } } },
      output: {
        type: "object",
        properties: {
          state: text, model: text, durationMs: { type: "number" }, remainingMs: { type: "number" },
          files: { type: "array", items: text }, findings: { type: "array", items: finding },
          historyEnabled: { type: "boolean" }, history: { type: "array", items: entry }, historyUnavailable: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: { ...session, required: ["sessionID"] } } },
} as const
